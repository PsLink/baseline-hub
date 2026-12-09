"""Export operations keep comparison checks and artifact filtering together."""

import gzip
import json
from io import BytesIO
from zipfile import ZipFile

import httpx
import pytest
from fastapi import HTTPException

from baseline_hub.catalog_exports import archive_export, preview_export


VARIANT = "id: base\nvalues:\n  dnsPolicy: ClusterFirstWithHostNet\n  hostNetwork: true\n"


@pytest.fixture
def exports():
    source = {
        "track_slug": "demo", "report_id": 4,
        "variants": [{"run_id": 1, "role": "baseline"}, {"run_id": 2, "role": "optimized"}],
    }
    files = {
        "models/demo/base.yaml": VARIANT,
        "models/demo/base.validation.json": "{}",
        "models/demo/report.html": "<html>report</html>",
    }
    state = {"requests": [], "report_opt": 2, "invalid_json": False}

    def upstream(request):
        state["requests"].append(request)
        if request.url.path.endswith("/tracks/demo"):
            return httpx.Response(200, json={"board": [
                {"run_id": 1, "is_reference": True}, {"run_id": 2},
            ]})
        if request.url.path.endswith("/reports/4"):
            return httpx.Response(200, json={
                "baseline_run_id": 1, "attempt_run_ids": [state["report_opt"]],
            })
        if request.url.path.endswith("/preview"):
            if state["invalid_json"]:
                return httpx.Response(200, content=b"not-json")
            return httpx.Response(200, json={"valid": True, "files": [
                {"path": path, "text": text, "kind": "variant"} for path, text in files.items()
            ]})
        archive = BytesIO()
        with ZipFile(archive, "w") as output:
            for path, text in files.items():
                output.writestr(path, text)
        return httpx.Response(200, content=archive.getvalue(), headers={
            "content-type": "application/zip",
            "content-disposition": 'attachment; filename="demo.zip"',
        })

    with httpx.Client(
        base_url="http://autotune/api/", transport=httpx.MockTransport(upstream)
    ) as http:
        yield http, source, state


@pytest.mark.parametrize("operation", [preview_export, archive_export])
def test_export_validates_the_pair_and_report_before_contacting_the_exporter(exports, operation):
    http, source, state = exports
    state["report_opt"] = 3
    with pytest.raises(HTTPException) as error:
        operation(http, source)
    assert error.value.status_code == 422
    assert all(request.method == "GET" for request in state["requests"])


def test_preview_filters_files_and_keeps_source_and_query_parameters(exports):
    http, source, state = exports
    result = preview_export(http, source, params=[("lang", "zh"), ("lang", "en")])
    assert [file["path"] for file in result.json()["files"]] == [
        "models/demo/base.yaml", "models/demo/report.html",
    ]
    sent = state["requests"][-1]
    assert "track_slug" not in json.loads(sent.content)
    assert source["track_slug"] == "demo"
    assert sent.url.params.get_list("lang") == ["zh", "en"]


@pytest.mark.parametrize("matched_hf", ["Wrong/Model", "correct/model"])
def test_preview_respects_hf_when_catalog_lookup_falls_back_to_name(matched_hf):
    requests = []

    def upstream(request):
        body = json.loads(request.content)
        requests.append(body)
        existing = body.get("use_catalog", True)
        return httpx.Response(200, json={
            "existing": existing, "hf": matched_hf if existing else body["hf"],
            "valid": True, "files": [],
        })

    source = {"name": "demo", "hf": "Correct/Model", "use_catalog": True}
    with httpx.Client(
        base_url="http://autotune/api/", transport=httpx.MockTransport(upstream),
    ) as http:
        result = preview_export(http, source).json()

    if matched_hf == "Wrong/Model":
        assert requests == [source, source | {"use_catalog": False}]
        assert result["hf"] == "Correct/Model" and not result["existing"]
    else:
        assert requests == [source]
        assert result["existing"]


def test_archive_requires_a_report_and_retains_headers_and_binary_content(exports):
    http, source, state = exports
    without_report = source | {"report_id": None}
    preview_export(http, without_report)
    before = sum(request.method == "POST" for request in state["requests"])
    with pytest.raises(HTTPException) as error:
        archive_export(http, without_report)
    assert error.value.status_code == 409
    assert sum(request.method == "POST" for request in state["requests"]) == before
    result = archive_export(http, source)
    assert result.headers["content-type"] == "application/zip"
    assert result.headers["content-disposition"] == 'attachment; filename="demo.zip"'
    with ZipFile(BytesIO(result.content)) as archive:
        assert archive.namelist() == ["models/demo/base.yaml", "models/demo/report.html"]
        assert archive.read("models/demo/base.yaml") == VARIANT.encode()


def test_invalid_preview_response_is_a_controlled_upstream_error(exports):
    http, source, state = exports
    state["invalid_json"] = True
    with pytest.raises(HTTPException) as error:
        preview_export(http, source)
    assert error.value.status_code == 502


@pytest.mark.parametrize("operation", [preview_export, archive_export])
def test_transformed_exports_do_not_reuse_upstream_compression_or_length_headers(operation):
    if operation is preview_export:
        payload = b'{"files": []}'
        mime = "application/json"
    else:
        archive = BytesIO()
        with ZipFile(archive, "w"):
            pass
        payload = archive.getvalue()
        mime = "application/zip"
    compressed = gzip.compress(payload)
    with httpx.Client(base_url="http://autotune/api/", transport=httpx.MockTransport(
        lambda request: httpx.Response(200, content=compressed, headers={
            "content-type": mime, "content-encoding": "gzip",
            "content-length": str(len(compressed)),
        })
    )) as http:
        response = operation(http, {})
    assert "content-encoding" not in response.headers
    assert int(response.headers["content-length"]) == len(response.content)
    if operation is preview_export:
        assert response.json() == {"files": []}
    else:
        assert response.content == payload


@pytest.mark.parametrize("operation", [preview_export, archive_export])
def test_baseline_only_preserves_user_default_without_forwarding_hub_fields(operation):
    requests = []
    source = {
        "baseline_only": True, "track_slug": "demo", "report_id": None,
        "variants": [{"run_id": 1, "role": "baseline"}],
    }

    def upstream(request):
        requests.append(request)
        if request.method == "GET":
            assert request.url.path.endswith("/tracks/demo")
            return httpx.Response(200, json={"board": [{"run_id": 1, "is_reference": True}]})
        body = json.loads(request.content)
        assert "baseline_only" not in body and "track_slug" not in body
        assert body["report_id"] is None and len(body["variants"]) == 1
        default = body.get("default_variant", "")
        if request.url.path.endswith("/preview"):
            return httpx.Response(200, json={
                "valid": True, "variants": [{"id": "base"}],
                "metadata": {"defaultVariant": default},
                "files": [{"path": "models/demo/metadata.yaml", "kind": "metadata",
                           "text": f"defaultVariant: {default}\n"}],
            })
        assert default == ""
        archive = BytesIO()
        with ZipFile(archive, "w") as output:
            output.writestr("models/demo/metadata.yaml", "defaultVariant: \n")
        return httpx.Response(200, content=archive.getvalue())

    with httpx.Client(
        base_url="http://autotune/api/", transport=httpx.MockTransport(upstream)
    ) as http:
        result = operation(http, source)
    if operation is preview_export:
        assert result.json()["metadata"]["defaultVariant"] == ""
    else:
        with ZipFile(BytesIO(result.content)) as archive:
            assert archive.read("models/demo/metadata.yaml") == b"defaultVariant: \n"
    assert not any("/reports/" in str(request.url) for request in requests)


def test_invalid_baseline_default_is_returned_for_review_without_retry_or_replacement():
    requests = []
    exported = {"valid": False, "files": [], "variants": [],
                "errors": ["A new default needs a tuning entry and report"],
                "warnings": ["no tuning result names it"]}

    def upstream(request):
        requests.append(json.loads(request.content))
        return httpx.Response(422, json=exported)

    with httpx.Client(
        base_url="http://autotune/api/", transport=httpx.MockTransport(upstream),
    ) as http:
        response = preview_export(http, {
            "baseline_only": True, "variants": [{"run_id": 1, "role": "baseline"}],
            "default_variant": "base",
        })
    assert response.status_code == 422
    assert response.json() == exported
    assert len(requests) == 1 and requests[0]["default_variant"] == "base"
