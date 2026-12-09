from types import SimpleNamespace

import pytest
import yaml
from fastapi import HTTPException

from baseline_hub.catalog import CatalogModel
from baseline_hub.publication_files import prepare_files
from baseline_hub.publication_yaml import filter_variant_values
from baseline_hub.publishing import PublishingError

SCRIPT = '''# Keep comments, quotes, indentation and literal shell newlines.
id: fast
version: '1.1.0'
commandOverride:
  - bash
  - -c
  - |
    set -euo pipefail
    RANK="${LWS_WORKER_INDEX:-0}"
    if [ "$RANK" = 1 ]; then
      echo "headless"
    fi
'''
METADATA = '''# AutoTune owns defaults and tuning references.
apiVersion: catalog.swiss/v2
name: demo
defaultVariant: fast
tuning:
  - baseline: base@1.4.0
    optimized: fast@1.1.0
    report: report.html
'''


def export():
    return {
        "name": "demo", "valid": True,
        "variants": [
            {"id": "base", "version": "1.4.0", "status": "unchanged"},
            {"id": "fast", "version": "1.1.0", "status": "updated"},
        ],
        "files": [
            {"path": "models/demo/metadata.yaml", "kind": "metadata", "text": METADATA},
            {"path": "models/demo/fast.yaml", "kind": "variant", "text": SCRIPT},
            {"path": "models/demo/fast.validation.json", "kind": "validation", "text": "{}"},
        ],
    }


def test_all_exported_yaml_is_preserved_verbatim_including_tuning_and_versions():
    exported = export()
    github = SimpleNamespace(model=lambda *args: None)
    files, name, _ = prepare_files(github, {"paths": {}}, exported, {}, None)
    assert name == "demo"
    assert [{k: f[k] for k in ("path", "kind", "text")} for f in files] == exported["files"][:2]


@pytest.mark.parametrize(("values", "expected"), [
    (
        "  dnsPolicy: ClusterFirstWithHostNet\n"
        "  hangWatcher:\n    enabled: false\n"
        "  # Preserve this comment.\n"
        "  command: |\n    echo 'hostNetwork: true'\n"
        "  hostNetwork: true\n",
        "  # Preserve this comment.\n  command: |\n    echo 'hostNetwork: true'\n",
    ),
    (
        '  dnsPolicy: ClusterFirst\n  hostNetwork: "true"\n'
        "  hangWatcher: {enabled: false, gracePeriod: 10}\n"
        "  pod: {hostNetwork: true}\n",
        '  dnsPolicy: ClusterFirst\n  hostNetwork: "true"\n'
        "  hangWatcher: {enabled: false, gracePeriod: 10}\n"
        "  pod: {hostNetwork: true}\n",
    ),
    ("  hostNetwork: true\n", "  {}\n"),
    ("  hostNetwork: false\n  hangWatcher: {enabled: true}\n",
     "  hostNetwork: false\n  hangWatcher: {enabled: true}\n"),
])
def test_variant_filter_preserves_nonmatching_values_and_yaml_format(values, expected):
    assert filter_variant_values(SCRIPT + "values:\n" + values) == SCRIPT + "values:\n" + expected


def test_variant_filter_supports_flow_mappings():
    text = "values: {hostNetwork: true, keep: 'value', hangWatcher: {enabled: false}}\n"
    assert filter_variant_values(text) == "values: { keep: 'value', }\n"


@pytest.mark.parametrize("first", ["hangWatcher", "worker"])
def test_variant_filter_preserves_shared_alias_values(first):
    shared = {"enabled": False}
    values = {first: shared} | {"hangWatcher": shared, "worker": shared}
    text = yaml.safe_dump({"values": values}, sort_keys=False)
    assert yaml.safe_load(filter_variant_values(text)) == {"values": {"worker": shared}}


@pytest.mark.parametrize(("previous", "replicas", "reused"), [
    ("1", "1", True), ("1", "2", False), ("1", "true", False), ("1", "1.0", False),
    ("on", "true", False), ("012", "12", True),
])
@pytest.mark.parametrize("network_override", ["", ", hostNetwork: true"])
def test_republication_reuses_published_version_and_tuning_references(
    previous, replicas, reused, network_override,
):
    exported = export()
    metadata, variant, _ = exported["files"]
    metadata["text"] += "source: {hf: Org/Model}\n"
    previous_metadata = metadata["text"].replace("fast@1.1.0", "fast@1.0.0")
    previous_variant = SCRIPT.replace("1.1.0", "1.0.0") + f"values: {{replicas: {previous}}}\n"
    variant["text"] += f"values: {{replicas: {replicas}{network_override}}}\n"
    existing = CatalogModel("demo", yaml.safe_load(previous_metadata))
    blobs = {"metadata": previous_metadata, "variant": previous_variant}
    snapshot = {"paths": {metadata["path"]: "metadata", variant["path"]: "variant"}}
    github = SimpleNamespace(model=lambda *args: existing, blob=blobs.__getitem__)
    http = SimpleNamespace(request=lambda *args, **kwargs: SimpleNamespace(
        status_code=200, json=lambda: exported,
    ))
    files, _, _ = prepare_files(github, snapshot, exported, {}, http)
    if not reused:
        assert {file["path"] for file in files} == set(snapshot["paths"])
        assert exported["variants"][1]["version"] == "1.1.0"
    else:
        assert files == []
        assert exported["variants"][1] == {"id": "fast", "version": "1.0.0", "status": "unchanged"}


def test_publication_merges_only_origins_of_exported_variants_with_valid_references():
    exported = export()
    metadata, variant, _ = exported["files"]
    head = "apiVersion: catalog.swiss/v2\nname: demo\nsource: {hf: Org/Model}\n"
    published = {"variant": "base@1.4.0", "tool": "manual"}
    current = {"variant": "fast@1.1.0", "from": "base@1.4.0", "tool": "autotune"}
    index_only = {"variant": "index-only@1.0.0", "tool": "autotune"}
    unrelated = {"variant": "other@1.0.0", "tool": "autotune"}
    missing_source = {"variant": "invalid@1.0.0", "from": "base@1.9.0", "tool": "autotune"}
    metadata["text"] = head + yaml.safe_dump({
        "origins": [index_only, unrelated, missing_source, current],
    })
    exported["variants"].extend([
        {"id": "invalid", "version": "1.0.0", "status": "new"},
        {"id": "index-only", "version": "1.0.0", "status": "unchanged"},
    ])
    exported["files"].append({
        "path": "models/demo/invalid.yaml", "kind": "variant",
        "text": "id: invalid\nversion: 1.0.0\n",
    })
    previous = head + yaml.safe_dump({"origins": [published]})
    existing = CatalogModel("demo", yaml.safe_load(previous), variants={
        "base": {"version": "1.4.0"}, "other": {"version": "1.0.0"},
    })
    blobs = {
        metadata["path"]: previous,
        variant["path"]: SCRIPT.replace("1.1.0", "1.0.0"),
    }
    github = SimpleNamespace(model=lambda *args: existing, blob=blobs.__getitem__)
    http = SimpleNamespace(request=lambda *args, **kwargs: SimpleNamespace(
        status_code=200, json=lambda: exported,
    ))
    snapshot = {"paths": {path: path for path in blobs}}
    files, _, _ = prepare_files(github, snapshot, exported, {}, http)
    merged = next(file for file in files if file["kind"] == "metadata")
    assert yaml.safe_load(merged["text"])["origins"] == [
        published, current | {"variant": "fast@1.0.0"},
    ]


@pytest.mark.parametrize("flow", [False, True])
def test_remeasurement_updates_evidence_and_remaps_origins(flow):
    from baseline_hub.publication_metadata import merge_metadata

    head = "apiVersion: catalog.swiss/v2\nname: demo\nsource: {hf: Org/Model}\n"
    published = {"baseline": "base@1.0.0", "optimized": "fast@1.0.0", "report": "old.html"}
    unrelated = {"baseline": "base@1.0.0", "optimized": "other@1.0.0", "uplift": 4}
    previous = yaml.safe_dump({"tuning": [published, unrelated]}, default_flow_style=False)
    if flow:
        previous = "tuning: " + yaml.safe_dump([published, unrelated], default_flow_style=True)
    else:
        previous = previous.replace("- baseline:", "# Keep this comment.\n- baseline:")
    current = published | {
        "baseline": "base@1.1.0", "optimized": "fast@1.1.0", "report": "new.html", "uplift": 12,
    }
    origins = [{"variant": "fast@1.1.0", "from": "base@1.1.0", "tool": "autotune"}]
    new = head + yaml.safe_dump({"tuning": [published, unrelated, current], "origins": origins})
    versions = {"base@1.1.0": "base@1.0.0", "fast@1.1.0": "fast@1.0.0"}
    origin_refs = {
        "exported_references": set(versions),
        "available_references": set(versions.values()),
    }
    result = merge_metadata(head + previous, new, {}, {"base", "fast"},
                            reused_versions=versions, **origin_refs)
    document = yaml.safe_load(result)
    assert document["tuning"] == [published | {"report": "new.html", "uplift": 12}, unrelated]
    assert document["origins"] == [
        {"variant": "fast@1.0.0", "from": "base@1.0.0", "tool": "autotune"},
    ]
    assert merge_metadata(result, new, {}, {"base", "fast"},
                          reused_versions=versions, **origin_refs) == result
    if not flow:
        assert result.count("# Keep this comment.") == 2


def test_report_hash_preserves_other_measurements_and_is_idempotent():
    exported = export()
    exported["variants"][0].update(role="baseline")
    exported["variants"][1].update(role="optimized")
    metadata, variant, _ = exported["files"]
    previous = yaml.safe_load(metadata["text"] + "source: {hf: Org/Model}\n")
    previous["tuning"].append(previous["tuning"][0] | {"optimized": "other@1.0.0"})
    latest = previous["tuning"][0] | {"uplift": 12}
    metadata["text"] = yaml.safe_dump(previous | {"tuning": [*previous["tuning"], latest]})
    exported["files"].append({
        "path": "models/demo/report.html", "kind": "report", "text": "<html>new report</html>",
    })
    blobs = {
        metadata["path"]: yaml.safe_dump(previous), variant["path"]: SCRIPT,
        "models/demo/report.html": "<html>old report shared by both measurements</html>",
    }
    snapshot = {"paths": {path: path for path in blobs}}
    github = SimpleNamespace(model=lambda *args: CatalogModel("demo", previous),
                             blob=blobs.__getitem__)
    http = SimpleNamespace(request=lambda *args, **kwargs: SimpleNamespace(
        status_code=200, json=lambda: exported,
    ))
    files, _, _ = prepare_files(github, snapshot, exported, {}, http)
    report = next(file for file in files if file["kind"] == "report")
    report_name = report["path"].rsplit("/", 1)[-1]
    assert report_name.startswith("report-") and report_name != "report.html"
    assert not any(file["path"] == "models/demo/report.html" for file in files)
    merged = next(file for file in files if file["kind"] == "metadata")
    assert yaml.safe_load(merged["text"])["tuning"] == [
        latest | {"report": report_name}, previous["tuning"][1],
    ]
    for file in files:
        blobs[file["path"]] = file["text"]
        snapshot["paths"][file["path"]] = file["path"]
    assert prepare_files(github, snapshot, exported, {}, http)[0] == []


def test_metadata_refresh_preserves_tuning_alias_and_merges_origins():
    from baseline_hub.publication_metadata import merge_metadata

    head = "apiVersion: catalog.swiss/v2\nname: demo\nsource: {hf: Org/Model}\n"
    old = head + (
        "origins: [{variant: base@1.0.0, tool: manual},]\n"
        "tuning:\n"
        "  - &measurement {baseline: base@1.0.0, optimized: fast@1.0.0, report: old.html}\n"
        "  - *measurement\n"
    )
    new = head + (
        "origins: [{variant: fresh@1.0.0, from: base@1.1.0, tool: autotune}]\n"
        "tuning: [{baseline: base@1.1.0, optimized: fast@1.0.0, report: new.html}]\n"
    )
    result = merge_metadata(old, new, {}, {"base", "fast", "fresh"},
                            reused_versions={"base@1.1.0": "base@1.0.0"},
                            exported_references={"fresh@1.0.0"},
                            available_references={"base@1.0.0", "fresh@1.0.0"})
    assert "&measurement" in result and "*measurement" in result
    merged = yaml.safe_load(result)
    assert [entry["report"] for entry in merged["tuning"]] == ["new.html", "new.html"]
    assert merged["origins"] == [
        {"variant": "base@1.0.0", "tool": "manual"},
        {"variant": "fresh@1.0.0", "from": "base@1.0.0", "tool": "autotune"},
    ]


@pytest.mark.parametrize("name", [
    "glm-5.3-flash-w8a8", "glm_5.3-flash_w8a8", "glm-5-3-flash-w8a8",
])
def test_catalog_model_names_are_published_verbatim(name):
    exported = export() | {"name": name}
    for file in exported["files"]:
        file["path"] = file["path"].replace("/demo/", f"/{name}/")
        file["text"] = file["text"].replace("name: demo", f"name: {name}")

    files, published_name, _ = prepare_files(
        SimpleNamespace(model=lambda *args: None), {"paths": {}}, exported, {}, None,
    )

    assert published_name == name
    assert [{k: f[k] for k in ("path", "kind", "text")} for f in files] == exported["files"][:2]


@pytest.mark.parametrize("name", [
    "", ".glm", "_glm", "-glm", "GLM-5.3", "glm 5.3", "../glm", "org/glm", "glm\\model",
])
def test_invalid_model_names_are_refused_before_catalog_lookup(name):
    with pytest.raises(PublishingError, match="Invalid exported model name"):
        prepare_files(SimpleNamespace(), {"paths": {}}, export() | {"name": name}, {}, None)


def test_updated_variant_and_metadata_are_reviewed_against_actual_target():
    existing = CatalogModel("canonical", {
        "apiVersion": "catalog.swiss/v2", "source": {"hf": "Org/Model"},
    })
    exported = export()
    for file in exported["files"]:
        file["path"] = file["path"].replace("/demo/", "/canonical/")
    exported["name"] = "canonical"
    seen = []

    def request(*args, **kwargs):
        seen.append(kwargs["json"])
        return SimpleNamespace(status_code=200, json=lambda: exported)

    old_metadata = "apiVersion: catalog.swiss/v2\nname: canonical\nsource: {hf: Org/Model}\n"
    exported["files"][0]["text"] = (
        METADATA.replace("name: demo", "name: canonical") + "source: {hf: Org/Model}\n"
    )
    github = SimpleNamespace(
        model=lambda *args: existing,
        blob=lambda sha: old_metadata if sha == "meta" else "# previous version\n",
    )
    files, name, _ = prepare_files(
        github, {"paths": {"models/canonical/fast.yaml": "old",
                           "models/canonical/metadata.yaml": "meta"}}, export(),
        {"default_variant": "fast"}, SimpleNamespace(request=request),
    )
    assert name == "canonical"
    assert seen[0]["default_variant"] == "fast"
    assert seen[0]["name"] == "canonical"
    assert seen[0]["hf"] == "Org/Model"
    assert files[1]["text"] == SCRIPT
    assert "defaultVariant: fast" in files[0]["text"]
    assert "tuning:" in files[0]["text"]
    assert "previous version" in files[1]["diff"]


@pytest.mark.parametrize("has_metadata", [False, True])
def test_baseline_only_counts_unchanged_variant_and_does_not_set_default(has_metadata):
    exported = export() | {"variants": [export()["variants"][0]]}
    metadata = "# preserve the published default\ndefaultVariant: fast\n"
    exported["files"] = ([{
        "path": "models/demo/metadata.yaml", "kind": "metadata", "text": metadata,
    }] if has_metadata else [])
    files, _, _ = prepare_files(SimpleNamespace(model=lambda *args: None), {"paths": {}},
                                exported, {"baseline_only": True}, None)
    assert [file["text"] for file in files] == ([metadata] if has_metadata else [])


def test_baseline_only_rejects_multiple_variants_even_when_one_has_no_file():
    with pytest.raises(PublishingError, match="exactly one"):
        prepare_files(SimpleNamespace(model=lambda *args: None), {"paths": {}},
                      export(), {"baseline_only": True}, None)


def test_invalid_export_keeps_api_error_and_cannot_be_published():
    with pytest.raises(HTTPException) as error:
        prepare_files(SimpleNamespace(model=lambda *args: None), {"paths": {}},
                      export() | {"valid": False, "errors": ["default needs a tuning report"]},
                      {}, None)
    assert error.value.status_code == 422
    assert error.value.detail == "default needs a tuning report"


@pytest.mark.parametrize("paths", [
    [".github/workflows/run.yml"], ["models/demo/../../run.yml"],
    ["models/demo/fast.yaml", "models/demo/fast.yaml"],
])
def test_invalid_or_duplicate_export_paths_are_refused(paths):
    exported = export() | {"files": [
        {"path": path, "kind": "variant", "text": SCRIPT} for path in paths
    ]}
    with pytest.raises(PublishingError):
        prepare_files(SimpleNamespace(model=lambda *args: None), {"paths": {}}, exported, {}, None)


def test_repeated_identical_export_has_no_changes():
    exported = export()
    blobs = {file["path"]: file["text"] for file in exported["files"]}
    github = SimpleNamespace(model=lambda *args: None, blob=blobs.__getitem__)
    files, _, _ = prepare_files(
        github, {"paths": {path: path for path in blobs}}, exported, {}, None,
    )
    assert files == []


@pytest.mark.parametrize("cards,expected", [
    ([{"gpu_type": "ASCEND-910B4-1", "gpu_product": ["custom-label"]}],
     "baseline_hub: demo on ASCEND-910B4-1 measured variants"),
    ([{"gpu_type": "NVIDIA-H100"}, {"gpu_type": "NVIDIA-H100"}, {"gpu_type": "ASCEND-910B4-1"}],
     "baseline_hub: demo on NVIDIA-H100, ASCEND-910B4-1 measured variants"),
    ([], "baseline_hub: demo measured variants"),
])
def test_pr_title_uses_measured_card_types_including_unchanged_variants(cards, expected):
    from baseline_hub.publications import publication_title

    assert publication_title("demo", cards) == expected


def test_existing_metadata_merges_tags_and_tuning_without_losing_comments():
    import yaml

    from baseline_hub.publication_metadata import merge_metadata

    old = '''# published model
apiVersion: catalog.swiss/v2
name: demo
description: H100 description
tags:
  - chat # existing tag
  - reasoning
defaultVariant: h100
tuning:
  - version: 1.0.0
    baseline: base@1.0
    optimized: h100@1.0
    report: old.html
source: {hf: Org/Model}
custom: keep
'''
    new = '''apiVersion: catalog.swiss/v2
name: demo
description: Ascend description
tags: [chat, moe]
tuning:
  - version: 2.0.0
    baseline: ascend-base@1.0
    optimized: ascend-fast@1.0
    report: new.html
source: {hf: Org/Model}
'''
    result = merge_metadata(old, new, {}, {"h100", "ascend-fast"})
    doc = yaml.safe_load(result)
    assert doc["description"] == "H100 description"
    assert doc["tags"] == ["chat", "reasoning", "moe"]
    assert [item["version"] for item in doc["tuning"]] == ["1.0.0", "2.0.0"]
    assert doc["defaultVariant"] == "h100" and doc["custom"] == "keep"
    assert "# published model" in result and "# existing tag" in result
    assert merge_metadata(result, new, {}, {"h100", "ascend-fast"}) == result
    changed = merge_metadata(result, new, {"default_variant": "ascend-fast"}, {"ascend-fast"})
    assert yaml.safe_load(changed)["defaultVariant"] == "ascend-fast"
    with pytest.raises(PublishingError, match="does not exist"):
        merge_metadata(old, new, {"default_variant": "missing"}, {"h100"})
    with pytest.raises(PublishingError, match="Conflicting tuning"):
        merge_metadata(old, new.replace("2.0.0", "1.0.0"), {}, {"h100"})


def test_merge_flow_style_tags_preserves_existing_yaml():
    import yaml

    from baseline_hub.publication_metadata import merge_metadata

    old = 'apiVersion: catalog.swiss/v2\nname: demo\ntags: [chat] # keep\nsource: {hf: x}\n'
    new = 'apiVersion: catalog.swiss/v2\nname: demo\ntags: [chat, moe]\nsource: {hf: x}\n'
    result = merge_metadata(old, new, {}, set())
    assert yaml.safe_load(result)["tags"] == ["chat", "moe"]
    assert "# keep" in result
