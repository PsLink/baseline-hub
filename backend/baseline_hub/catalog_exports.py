"""Export validated comparisons and filter artifacts for both HTTP and publication callers."""

import re

import httpx
from fastapi import HTTPException

from baseline_hub.catalog_reports import check_comparison, check_export_mode, upstream_source
from baseline_hub.export_files import export_archive, export_files
from baseline_hub.upstream import call, request_response


def check_sources(http, source, linked):
    """Require owned results, allowing the track's permitted comparison baseline."""
    if linked is None:
        raise HTTPException(409, "请连接 AutoTune 账号")
    variants = source.get("variants")
    if not isinstance(variants, list) or not 1 <= len(variants) <= 50 or any(
        not isinstance(item, dict)
        or type(item.get("run_id")) is not int or item["run_id"] <= 0
        for item in variants
    ):
        raise HTTPException(422, "请选择有效的导出运行")
    baseline_only = check_export_mode(source)
    track_slug = source.get("track_slug")
    if track_slug and (
        not isinstance(track_slug, str)
        or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}", track_slug)
    ):
        raise HTTPException(422, "赛道标识无效")
    owns = False
    campaigns = []
    track = None
    for item in variants:
        run = call(http, "GET", f"runs/{item['run_id']}")
        campaign = call(http, "GET", f"campaigns/{run['campaign_id']}")
        campaigns.append(campaign)
        if campaign.get("owner_id") == linked.upstream_user_id:
            owns = True
            continue
        if track_slug and item.get("role") == "baseline":
            if track is None:
                track = call(http, "GET", f"baseline-hub/tracks/{track_slug}")
            reference = next((row for row in track.get("board", [])
                              if row.get("is_reference")), None)
            if reference and reference.get("run_id") == item["run_id"]:
                continue
            if reference is None and not track.get("reference") and any(
                row.get("run_id") == item["run_id"] for row in track.get("board", [])
            ):
                continue
        raise HTTPException(403, "只能导出本人结果或当前赛道允许的 baseline")
    if not owns and not baseline_only:
        raise HTTPException(403, "请至少选择一项自己的测量结果")
    return campaigns


def _preview_export(http, source, params):
    response = request_response(
        http, "POST", "catalog-export/preview", body=upstream_source(source), params=params,
        allowed_statuses=(422,),
    )
    try:
        exported = response.json()
    except ValueError:
        raise HTTPException(502, "AutoTune 返回了无效响应") from None
    if not isinstance(exported, dict):
        raise HTTPException(502, "AutoTune 返回了无效响应")
    if response.status_code == 422 and not (
        exported.get("valid") is False and isinstance(exported.get("errors"), list)
    ):
        raise HTTPException(422, exported.get("detail", "AutoTune 请求失败"))
    return response.status_code, exported


def _validated_preview(http, source, params):
    check_comparison(http, source)
    status, exported = _preview_export(http, source, params)
    hf = source.get("hf", "").strip()
    if hf and exported.get("existing") and (exported.get("hf") or "").lower() != hf.lower():
        # AutoTune falls back to the name when it cannot find the supplied HF ID.
        # Generate from the supplied identity so publication can check it against GitHub.
        source = source | {"use_catalog": False}
        status, exported = _preview_export(http, source, params)
    if source.get("baseline_only") and exported.get("valid"):
        variants = exported.get("variants") or []
        if len(variants) != 1 or not variants[0].get("id"):
            raise HTTPException(502, "AutoTune 未返回唯一的 baseline variant")
        if exported.get("report_source") or any(
            f.get("kind") == "report" or f["path"].endswith(".html")
            for f in exported.get("files", [])
        ):
            raise HTTPException(502, "AutoTune 为仅 baseline 导出返回了对比报告")
    exported["files"] = export_files(exported.get("files", []))
    return httpx.Response(status, json=exported), source


def preview_export(http, source, *, params=None):
    response, _ = _validated_preview(http, source, params)
    return response


def archive_export(http, source, *, params=None):
    check_comparison(http, source, require_report=True)
    if source.get("baseline_only"):
        response, source = _validated_preview(http, source, params)
        exported = response.json()
        if not exported.get("valid"):
            raise HTTPException(
                422, "; ".join(exported.get("errors") or ["Catalog export is invalid"])
            )
    response = request_response(
        http, "POST", "catalog-export/archive", body=upstream_source(source), params=params
    )
    # HTTPX already decoded transport compression. Only artifact headers survive
    # rewriting; byte length must describe the newly filtered ZIP.
    headers = {
        name: response.headers[name]
        for name in ("content-type", "content-disposition") if name in response.headers
    }
    return httpx.Response(
        response.status_code, headers=headers, content=export_archive(response.content)
    )
