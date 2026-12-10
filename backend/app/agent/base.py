"""子 Agent 抽象基类、调用上下文与实现注册表。

* :class:`AgentContext` 是编排器交给子 Agent 的**唯一入口**：本次调用实时解析出的
  ``LLMProfile``（含来源标记）、工作区句柄、预算、事件发射器与脚本化 Stub 指令。
* :class:`BaseSubAgent` 只有一个方法 :meth:`BaseSubAgent.execute`，输入输出都是
  :mod:`backend.app.agent.contracts` 里的强类型模型，便于断点序列化与前端展示。
* :class:`SubAgentRegistry` 默认把**全部角色**绑定到
  :class:`~backend.app.agent.stubs.StubSubAgent`；接真实实现时按 ``role_id`` 替换即可，
  编排器、API 与前端零改动。
"""

from __future__ import annotations

import logging
from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Awaitable, Callable, Iterable

from pydantic import BaseModel

from ..core.config_manager import LLMProfile
from .contracts import PipelineBudgetConfig
from .roles import ROLE_REGISTRY, AgentRole, AgentRoleRegistry

logger = logging.getLogger("app.agent.base")

#: 事件发射器签名：``emit(event_type, payload)``
EventEmitter = Callable[[str, dict[str, Any]], Awaitable[None]]

#: 模型绑定来源标记
MODEL_SOURCE_SESSION = "session_override"
MODEL_SOURCE_GLOBAL = "global_default"
MODEL_SOURCE_FALLBACK = "fallback"
MODEL_SOURCE_NONE = "unbound"


@dataclass(frozen=True)
class AgentWorkspace:
    """子 Agent 的工作区句柄（宿主机调研区 + 本会话实验区）。"""

    run_id: str
    research_root: Path
    experiment_root: Path

    def as_view(self) -> dict[str, str]:
        return {
            "run_id": self.run_id,
            "research_root": str(self.research_root),
            "experiment_root": str(self.experiment_root),
        }


@dataclass
class AgentContext:
    """一次子 Agent 调用的上下文（**每次调用新建**，携带实时解析出的模型）。"""

    run_id: str
    project_id: str
    stage: int
    role: AgentRole
    budget: PipelineBudgetConfig
    workspace: AgentWorkspace
    llm_profile: LLMProfile | None = None
    llm_profile_name: str | None = None
    model: str = ""
    provider: str = ""
    profile_source: str = MODEL_SOURCE_NONE
    call_index: int = 1
    problem_statement: str = ""
    stub_script: dict[str, Any] = field(default_factory=dict)
    extras: dict[str, Any] = field(default_factory=dict)
    emit: EventEmitter | None = None

    # ------------------------------------------------------------- 便捷访问
    @property
    def role_id(self) -> str:
        return self.role.role_id

    @property
    def stage_label(self) -> str:
        return self.role.stage_label

    def script_entries(self) -> list[Any]:
        """取出该角色在 ``stub_script`` 中配置的判决序列（无则空列表）。"""
        raw = self.stub_script.get(self.role_id)
        return list(raw) if isinstance(raw, list) else []

    async def emit_event(self, event_type: str, payload: dict[str, Any]) -> None:
        if self.emit is not None:
            await self.emit(event_type, payload)


class BaseSubAgent(ABC):
    """所有子 Agent 实现的基类（真实实现与 Stub 共用同一签名）。"""

    #: 便于日志/审计展示的实现名
    implementation: str = "base"

    @abstractmethod
    async def execute(self, ctx: AgentContext, payload: BaseModel) -> BaseModel:
        """执行一次子 Agent 调用。

        :param ctx: 调用上下文（含实时解析出的 ``LLMProfile``）
        :param payload: 强类型输入（:mod:`backend.app.agent.contracts` 中的模型）
        :return: 强类型输出（同上）
        """


class SubAgentRegistry:
    """``role_id`` → :class:`BaseSubAgent` 的注册表（默认全部绑定 Stub）。"""

    def __init__(
        self,
        roles: AgentRoleRegistry | None = None,
        *,
        default_factory: Callable[[], BaseSubAgent] | None = None,
        bindings: dict[str, BaseSubAgent] | None = None,
    ) -> None:
        self._roles = roles or ROLE_REGISTRY
        self._default_factory = default_factory
        self._agents: dict[str, BaseSubAgent] = {}
        for role_id, agent in (bindings or {}).items():
            self.register(role_id, agent)

    # ------------------------------------------------------------------ 注册
    def register(self, role_id: str, agent: BaseSubAgent) -> None:
        """按 ``role_id`` 替换真实实现（角色必须已在角色注册表中）。"""
        if not self._roles.has(role_id):
            raise KeyError(f"未注册的子 Agent 角色: {role_id}")
        self._agents[role_id] = agent
        logger.info("子 Agent 角色 %s 已绑定实现 %s", role_id, agent.implementation)

    def unregister(self, role_id: str) -> None:
        self._agents.pop(role_id, None)

    def bind_all(self, agent: BaseSubAgent) -> None:
        for role in self._roles:
            self._agents[role.role_id] = agent

    # ------------------------------------------------------------------ 解析
    def _make_default(self) -> BaseSubAgent:
        if self._default_factory is not None:
            return self._default_factory()
        # 延迟导入：stubs → base → （此处）避免循环导入
        from .stubs import StubSubAgent

        return StubSubAgent()

    def resolve(self, role_id: str) -> BaseSubAgent:
        """取实现；未显式注册时惰性绑定默认 Stub。"""
        agent = self._agents.get(role_id)
        if agent is None:
            agent = self._make_default()
            self._agents[role_id] = agent
        return agent

    def snapshot(self) -> dict[str, str]:
        """``role_id`` → 实现名（用于健康检查/调试）。"""
        return {role.role_id: self.resolve(role.role_id).implementation for role in self._roles}

    def registered_roles(self) -> Iterable[str]:
        return tuple(self._agents)

    def __len__(self) -> int:
        return len(self._agents)


__all__ = [
    "MODEL_SOURCE_FALLBACK",
    "MODEL_SOURCE_GLOBAL",
    "MODEL_SOURCE_NONE",
    "MODEL_SOURCE_SESSION",
    "AgentContext",
    "AgentWorkspace",
    "BaseSubAgent",
    "EventEmitter",
    "SubAgentRegistry",
]
