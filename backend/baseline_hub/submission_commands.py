"""Submission validation and user-owned operations shared by HTTP route adapters."""

from typing import Annotated, Any, Literal
from urllib.parse import quote

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, ValidationError, model_validator

from baseline_hub.upstream import call, request_operation, request_response

RECIPE_MAX_BYTES = 256 * 1024


Concurrency = Annotated[int, Field(strict=True, ge=1, le=128)]


class BFCLSweepPlan(BaseModel):
    """Public AutoTune scan input; frozen protocol fields belong to upstream."""

    model_config = ConfigDict(extra="forbid")
    mode: Literal["linear"] = "linear"
    min: Concurrency
    max: Concurrency
    points: int = Field(default=5, strict=True, ge=2, le=16)

    @model_validator(mode="after")
    def validate_range(self):
        if self.max - self.min + 1 < self.points:
            raise ValueError("the range must contain at least points distinct integers")
        return self


class LaunchEntry(BaseModel):
    model_config = ConfigDict(extra="forbid")
    bfcl_sweep: BFCLSweepPlan | None = None
    name: str = Field(min_length=1, max_length=128)
    image: str = Field(default="", max_length=255)
    command: str = Field(default="", max_length=32768)
    engine_args: dict[str, Any] = Field(default_factory=dict)
    recipe_text: str = Field(default="", max_length=RECIPE_MAX_BYTES)
    notes: str = Field(default="", max_length=10000)
    machine_count: int = Field(default=1, ge=1)
    service_port: int = Field(default=28200, ge=1024, le=65535)
    extra_env: dict[str, str] = Field(default_factory=dict)
    extra_volumes: dict[str, str] = Field(default_factory=dict)
    share_machine: bool = False
    is_baseline: bool = False
    contributor: str = Field(default="", max_length=255)
    remember_contributor: bool = False
    contest_api_token: str = Field(default="", max_length=512)
    remember_contest_token: bool = False

    @model_validator(mode="after")
    def config_present(self):
        if not self.name.strip():
            raise ValueError("请填写名称")
        if len(self.recipe_text.encode("utf-8")) > RECIPE_MAX_BYTES:
            raise ValueError("Recipe YAML 超过 256 KiB")
        if self.recipe_text.strip():
            if (self.command.strip() or self.engine_args or self.extra_env or self.extra_volumes
                    or "machine_count" in self.model_fields_set):
                raise ValueError("Recipe YAML 不可混用启动字段")
        elif not self.image.strip():
            raise ValueError("请选择镜像")
        return self


class Entry(LaunchEntry):
    recipe_source: str = Field(default="", max_length=255)


class ResubmitEntry(LaunchEntry):
    """The upstream evolution endpoint does not accept recipe_source."""


def validate_entry(body, *, resubmit=False):
    try:
        return (ResubmitEntry if resubmit else Entry).model_validate(body)
    except ValidationError:
        # Never echo contest tokens or environment values in validation errors.
        raise HTTPException(422, (
            "提交字段无效，请检查名称、镜像及配置；"
            "Recipe 不可混用启动字段，且不能超过 256 KiB；BFCL 扫描需满足并发及点数限制"
        )) from None


def _check_track(http, slug, entry):
    path = f"baseline-hub/tracks/{quote(slug, safe='')}"
    rules = call(http, "GET", path)
    if rules.get("status") != "open":
        raise HTTPException(409, "赛道尚未开放或已关闭")
    if entry.image and entry.image not in {item.get("image") for item in rules.get("images", [])}:
        raise HTTPException(422, "请选择该赛道已验证的镜像")
    return path


def create_submission(http, slug, entry):
    path = _check_track(http, slug, entry)
    try:
        return call(http, "POST", path + "/submissions", body=entry.model_dump(exclude_unset=True))
    except HTTPException as exc:
        if exc.status_code in {502, 504}:
            raise HTTPException(exc.status_code, {
                "code": "submission_uncertain",
                "message": (
                    "提交响应未确认，后端可能已接收。"
                    "请先刷新赛道提交列表核查，再决定是否重新提交。"
                ),
            }) from None
        raise


def _owned_submission(http, ident, linked):
    submission = call(http, "GET", f"baseline-hub/submissions/{ident}")
    if submission.get("campaign_id"):
        campaign = call(http, "GET", f"campaigns/{submission['campaign_id']}")
        owns = campaign.get("owner_id") == linked.upstream_user_id
    else:
        # Queued jobs have no campaign; historical names must fail closed after rename.
        owns = submission.get("created_by_name") == linked.username
    if not owns:
        raise HTTPException(403, "只能操作自己提交的记录")
    return submission


def submission_action(http, ident, action, body, linked, *, params=None):
    if action not in {"abort", "resubmit", "preflight"}:
        raise HTTPException(404, "不支持的提交操作")
    submission = _owned_submission(http, ident, linked)
    path = f"baseline-hub/submissions/{ident}/{action}"
    if action == "resubmit":
        if not submission.get("track_slug"):
            raise HTTPException(403, "普通用户只能在赛道中重投")
        entry = validate_entry(body, resubmit=True)
        if submission.get("recipe") and (
            entry.command.strip() or entry.engine_args or entry.extra_env or entry.extra_volumes
            or "machine_count" in entry.model_fields_set
        ):
            raise HTTPException(422, "Recipe 提交只能通过 Recipe YAML 迭代")
        _check_track(http, submission["track_slug"], entry)
        body = entry.model_dump(exclude_unset=True, exclude={
            "contributor", "remember_contributor", "contest_api_token", "remember_contest_token",
        })
        return request_operation(http, path, body=body, params=params)
    return request_response(http, "POST", path, body=body, params=params)


def stop_run(http, ident, linked, *, body=None, params=None):
    run = call(http, "GET", f"runs/{ident}")
    campaign = call(http, "GET", f"campaigns/{run['campaign_id']}")
    if campaign.get("owner_id") != linked.upstream_user_id:
        raise HTTPException(403, "只能停止自己提交的运行")
    return request_response(http, "POST", f"runs/{ident}/stop", body=body, params=params)
