"""配置中心路由：LLM Profile 与容器模板的读取/整体替换/删除。

所有响应都是脱敏视图；``PUT`` 回传脱敏占位符时后端保留原密钥（防覆盖）。
"""

from __future__ import annotations

import logging
from typing import Any, Iterable, Sequence

from fastapi import APIRouter, HTTPException, Query, status
from pydantic import ValidationError

from ..core.config_manager import (
    ConfigError,
    ConfigManager,
    ContainerTemplate,
    LLMProfile,
    MountRuleViolation,
    redact_llm_profile,
    redact_template,
    validate_mount_rule,
)

from .deps import ConfigDep, PrincipalDep
from .schemas import (
    ContainerTemplateView,
    LLMProfileListResponse,
    LLMProfilePutRequest,
    LLMProfileUpsertRequest,
    LLMProfileView,
    SimpleMessage,
    TemplateListResponse,
    TemplatePutRequest,
    TemplateUpsertRequest,
)

logger = logging.getLogger("app.api.config")

router = APIRouter(prefix="/api/v1/config", tags=["config"])


def _bad_request(exc: Exception) -> HTTPException:
    return HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc))


def _unprocessable(exc: Exception) -> HTTPException:
    """结构非法（缺字段/格式错误）→ 422，便于前端定位到具体字段。"""
    return HTTPException(
        status_code=getattr(status, "HTTP_422_UNPROCESSABLE_CONTENT", 422), detail=str(exc)
    )


def _mount_violations(
    templates: Iterable[ContainerTemplate], whitelist: Sequence[str]
) -> list[dict[str, str]]:
    """收集所有越界的宿主机挂载（``mount_whitelist`` 非空时才调用）。"""
    violations: list[dict[str, str]] = []
    for template in templates:
        for rule in template.mounts:
            try:
                validate_mount_rule(rule, whitelist)
            except MountRuleViolation as exc:
                violations.append(
                    {
                        "template": template.name,
                        "host_path": str(rule.host_path),
                        "container_path": rule.container_path,
                        "reason": str(exc),
                    }
                )
    return violations


def _mount_violation_error(
    violations: Sequence[dict[str, str]], whitelist: Sequence[str]
) -> HTTPException:
    return HTTPException(
        status_code=getattr(status, "HTTP_422_UNPROCESSABLE_CONTENT", 422),
        detail={
            "message": "挂载宿主机路径不在 mount_whitelist 允许范围内",
            "allowed_roots": list(whitelist),
            "violations": list(violations),
        },
    )


# ---------------------------------------------------------------------------
# LLM Profiles
# ---------------------------------------------------------------------------
@router.get(
    "/llm-profiles",
    response_model=LLMProfileListResponse,
    summary="列出 LLM Profile（api_key 已脱敏）",
)
async def list_llm_profiles(manager: ConfigDep, principal: PrincipalDep) -> LLMProfileListResponse:
    items = manager.list_llm_profiles_view()
    return LLMProfileListResponse(items=items, count=len(items))


@router.put(
    "/llm-profiles",
    response_model=LLMProfileListResponse,
    summary="整体替换 LLM Profile 集合（脱敏占位符保留原 api_key）",
)
async def put_llm_profiles(
    payload: LLMProfilePutRequest, manager: ConfigDep, principal: PrincipalDep
) -> LLMProfileListResponse:
    try:
        manager.upsert_llm_profiles(payload.items)
    except (ValueError, ValidationError, ConfigError) as exc:
        raise _bad_request(exc) from exc
    items = manager.list_llm_profiles_view()
    logger.info("已更新 %d 条 LLM Profile（操作者 %s）", len(items), principal.subject)
    return LLMProfileListResponse(items=items, count=len(items))


@router.delete(
    "/llm-profiles",
    response_model=SimpleMessage,
    summary="删除指定 LLM Profile（?name=）",
)
async def delete_llm_profile(
    manager: ConfigDep,
    principal: PrincipalDep,
    name: str = Query(min_length=1, max_length=128),
) -> SimpleMessage:
    if not manager.delete_llm_profile(name):
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail=f"LLM Profile 不存在: {name}"
        )
    logger.info("已删除 LLM Profile %s（操作者 %s）", name, principal.subject)
    return SimpleMessage(detail=f"deleted {name}")


# ---------------------------------------------------------------------------
# Container Templates
# ---------------------------------------------------------------------------
@router.get(
    "/templates",
    response_model=TemplateListResponse,
    summary="列出容器模板（secret_env 已脱敏）",
)
async def list_templates(manager: ConfigDep, principal: PrincipalDep) -> TemplateListResponse:
    items = manager.list_templates_view()
    return TemplateListResponse(items=items, count=len(items))


@router.put(
    "/templates",
    response_model=TemplateListResponse,
    summary="整体替换容器模板集合（secret_env 占位符保留原值；挂载越界直接 422）",
)
async def put_templates(
    payload: TemplatePutRequest, manager: ConfigDep, principal: PrincipalDep
) -> TemplateListResponse:
    # 挂载白名单前置硬拦截：mount_whitelist 非空时，任一 host_path 越界即整体拒绝
    whitelist = manager.current_config().mount_whitelist
    if whitelist:
        violations = _mount_violations(payload.items, whitelist)
        if violations:
            logger.warning(
                "拒绝保存模板：%d 条挂载越界（操作者 %s）",
                len(violations),
                principal.subject,
            )
            raise _mount_violation_error(violations, whitelist)

    try:
        manager.upsert_templates(payload.items)
    except (ValueError, ValidationError, MountRuleViolation, ConfigError) as exc:
        raise _bad_request(exc) from exc

    if not whitelist:
        # 白名单为空时不拦截，只告警（阶段2 起容器会被拒绝）
        for template in manager.load_templates():
            offenders = manager.check_template_mounts(template)
            if offenders:
                logger.warning(
                    "模板 %s 的宿主机挂载未配置 mount_whitelist 校验: %s",
                    template.name,
                    offenders,
                )
    items = manager.list_templates_view()
    logger.info("已更新 %d 个容器模板（操作者 %s）", len(items), principal.subject)
    return TemplateListResponse(items=items, count=len(items))


@router.delete(
    "/templates",
    response_model=SimpleMessage,
    summary="删除指定容器模板（?name=）",
)
async def delete_template(
    manager: ConfigDep,
    principal: PrincipalDep,
    name: str = Query(min_length=1, max_length=128),
) -> SimpleMessage:
    if not manager.delete_template(name):
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail=f"容器模板不存在: {name}"
        )
    logger.info("已删除容器模板 %s（操作者 %s）", name, principal.subject)
    return SimpleMessage(detail=f"deleted {name}")


# ---------------------------------------------------------------------------
# 单条 Upsert（阶段3：前端"局部保存"，只替换同名条目，不影响其他条目）
# ---------------------------------------------------------------------------
def _merge_llm_profile(
    manager: ConfigManager, name: str, payload: LLMProfileUpsertRequest
) -> LLMProfile:
    """把局部请求合并到现有条目（字段为 ``None`` 表示沿用现状）。"""
    target = (name or "").strip()
    if not target:
        raise HTTPException(
            status_code=getattr(status, "HTTP_422_UNPROCESSABLE_CONTENT", 422),
            detail="LLM Profile 名称不能为空",
        )
    body_name = (payload.name or "").strip()
    if body_name and body_name != target:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"路径与请求体中的名称不一致: path={target!r} body={body_name!r}",
        )
    existing = manager.get_llm_profile(target)
    data: dict[str, Any] = existing.model_dump() if existing is not None else {"name": target}
    data.update(
        {key: value for key, value in payload.model_dump(exclude_none=True).items() if key != "name"}
    )
    data["name"] = target
    return LLMProfile.model_validate(data)


def _merge_template(
    manager: ConfigManager, name: str, payload: TemplateUpsertRequest
) -> ContainerTemplate:
    """把局部请求合并到现有模板（字段为 ``None`` 表示沿用现状）。"""
    target = (name or "").strip()
    if not target:
        raise HTTPException(
            status_code=getattr(status, "HTTP_422_UNPROCESSABLE_CONTENT", 422),
            detail="容器模板名称不能为空",
        )
    updates: dict[str, Any] = payload.model_dump(exclude_none=True)
    body_name = str(updates.pop("name", None) or "").strip()
    if body_name and body_name != target:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"路径与请求体中的名称不一致: path={target!r} body={body_name!r}",
        )
    if "mem_limit" in updates and not str(updates["mem_limit"]).strip():
        updates["mem_limit"] = None  # 空串表示清除该限制
    existing = manager.get_template(target)
    data: dict[str, Any] = (
        existing.model_dump(mode="json") if existing is not None else {"name": target}
    )
    data.update(updates)
    data["name"] = target
    return ContainerTemplate.model_validate(data)


@router.put(
    "/llm-profiles/{name}",
    response_model=LLMProfileView,
    summary="按名称新增或更新单个 LLM Profile（api_key 占位符保留原值）",
)
async def put_llm_profile(
    name: str,
    payload: LLMProfileUpsertRequest,
    manager: ConfigDep,
    principal: PrincipalDep,
) -> LLMProfileView:
    try:
        profile = _merge_llm_profile(manager, name, payload)
    except ValidationError as exc:
        raise _unprocessable(exc) from exc
    try:
        manager.upsert_llm_profile(profile.name, profile)
    except (ValueError, ValidationError, ConfigError) as exc:
        raise _bad_request(exc) from exc
    saved = manager.get_llm_profile(profile.name)
    if saved is None:  # pragma: no cover - 刚写入即丢失属于存储故障
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"LLM Profile 写入后无法读回: {profile.name}",
        )
    logger.info("已保存 LLM Profile %s（操作者 %s）", saved.name, principal.subject)
    return LLMProfileView(**redact_llm_profile(saved))


@router.put(
    "/templates/{name}",
    response_model=ContainerTemplateView,
    summary="按名称新增或更新单个容器模板（secret_env 占位符保留原值；挂载越界 422）",
)
async def put_template(
    name: str,
    payload: TemplateUpsertRequest,
    manager: ConfigDep,
    principal: PrincipalDep,
) -> ContainerTemplateView:
    try:
        template = _merge_template(manager, name, payload)
    except ValidationError as exc:
        raise _unprocessable(exc) from exc

    # 与整体替换保持同一套硬拦截：mount_whitelist 非空时越界直接 422 并列出 violations
    whitelist = manager.current_config().mount_whitelist
    if whitelist:
        violations = _mount_violations([template], whitelist)
        if violations:
            logger.warning(
                "拒绝保存模板 %s：%d 条挂载越界（操作者 %s）",
                template.name,
                len(violations),
                principal.subject,
            )
            raise _mount_violation_error(violations, whitelist)

    try:
        manager.upsert_template(template.name, template)
    except (ValueError, ValidationError, MountRuleViolation, ConfigError) as exc:
        raise _bad_request(exc) from exc
    saved = manager.get_template(template.name)
    if saved is None:  # pragma: no cover - 刚写入即丢失属于存储故障
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"容器模板写入后无法读回: {template.name}",
        )
    logger.info("已保存容器模板 %s（操作者 %s）", saved.name, principal.subject)
    return ContainerTemplateView(**redact_template(saved))
