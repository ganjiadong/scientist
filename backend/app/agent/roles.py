"""ScientistTwo 子 Agent 角色注册表（对应 arXiv:2609.19644v1 §3.1–§3.6）。

每个角色是一条**纯元数据**记录：它描述该子 Agent 在六阶段流程里的位置、能力分组
与工作区归属，不含任何实现。模型选配（全局默认 / 会话覆盖）按 ``role_id`` 维度
解析，因此新增角色无需改动编排器。

### 角色总数说明

任务书正文写「23 个子 Agent」，但 §3.1–§3.6 的状态机描述里被**逐一点名**的子
Agent 实际为 26 个（Stage 1: 4、Stage 2: 8、Stage 3: 2、Stage 4: 4、Stage 5: 5、
Stage 6: 3）。本模块按「逐一点名」全部注册，因此 ``len(AGENT_ROLES) == 26``
（同时满足 §1.1 的「20+ 子 Agent」表述）。若某天确实要收敛到 23，只需把
``spec_auditor`` / ``subset_engineer`` / ``paper_enhancer`` 从本表删除，并在
:mod:`backend.app.agent.orchestrator` 里把对应调用点换成同级角色的一次内部
phase——三处调用点已用 ``# fold-candidate`` 注释标出。
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Iterable, Sequence

#: 能力分组（配置中心按组批量设定模型）
AGENT_GROUPS: tuple[str, ...] = ("ideation", "coding", "review", "writing")

GROUP_LABELS: dict[str, str] = {
    "ideation": "调研与构思组",
    "coding": "编程与实验组",
    "review": "评审组",
    "writing": "写作与终审组",
}

#: 6 个阶段的展示标题
STAGE_LABELS: dict[int, str] = {
    1: "Stage 1 · 局限挖掘与种子想法",
    2: "Stage 2 · 编码与规格审计",
    3: "Stage 3 · 进化迭代与想法选择",
    4: "Stage 4 · 消融实验与严格比较",
    5: "Stage 5 · 论文撰写与同行评审",
    6: "Stage 6 · 元评审与完整性审计",
}

#: 工作区归属：``research`` 宿主机调研区 / ``experiment`` 容器实验区 / ``both``
WORKSPACE_SCOPES: tuple[str, ...] = ("research", "experiment", "both")


@dataclass(frozen=True)
class AgentRole:
    """一个子 Agent 角色的元数据。"""

    role_id: str
    display_name: str
    stage: int
    group: str
    workspace_scope: str
    description: str

    def __post_init__(self) -> None:
        if self.stage not in STAGE_LABELS:
            raise ValueError(f"非法的 stage: {self.stage!r} (role={self.role_id})")
        if self.group not in AGENT_GROUPS:
            raise ValueError(f"非法的 group: {self.group!r} (role={self.role_id})")
        if self.workspace_scope not in WORKSPACE_SCOPES:
            raise ValueError(f"非法的 workspace_scope: {self.workspace_scope!r} (role={self.role_id})")

    @property
    def stage_label(self) -> str:
        return STAGE_LABELS[self.stage]

    @property
    def group_label(self) -> str:
        return GROUP_LABELS[self.group]

    def as_view(self) -> dict[str, object]:
        """API 视图（``GET /api/v1/agent/roles`` 的单条）。"""
        return {
            "role_id": self.role_id,
            "display_name": self.display_name,
            "stage": self.stage,
            "stage_label": self.stage_label,
            "group": self.group,
            "group_label": self.group_label,
            "workspace_scope": self.workspace_scope,
            "description": self.description,
        }


class AgentRoleRegistry:
    """``role_id`` → :class:`AgentRole` 的只读注册表。"""

    def __init__(self, roles: Iterable[AgentRole] = ()) -> None:
        self._roles: dict[str, AgentRole] = {}
        for role in roles:
            if role.role_id in self._roles:
                raise ValueError(f"角色 id 重复: {role.role_id}")
            self._roles[role.role_id] = role

    # ------------------------------------------------------------------ 查询
    def all(self) -> list[AgentRole]:
        """按 (stage, 组内声明顺序) 返回全部角色。"""
        return list(self._roles.values())

    def role_ids(self) -> list[str]:
        return list(self._roles.keys())

    def get(self, role_id: str) -> AgentRole:
        try:
            return self._roles[role_id]
        except KeyError as exc:
            raise KeyError(f"未注册的子 Agent 角色: {role_id}") from exc

    def has(self, role_id: str) -> bool:
        return role_id in self._roles

    def by_stage(self, stage: int) -> list[AgentRole]:
        return [role for role in self._roles.values() if role.stage == stage]

    def by_group(self, group: str) -> list[AgentRole]:
        return [role for role in self._roles.values() if role.group == group]

    def role_ids_in_group(self, group: str) -> list[str]:
        return [role.role_id for role in self.by_group(group)]

    def unknown(self, role_ids: Sequence[str]) -> list[str]:
        """返回入参里未注册的 role_id（用于 API 422 校验）。"""
        return [role_id for role_id in role_ids if role_id not in self._roles]

    def __len__(self) -> int:
        return len(self._roles)

    def __contains__(self, role_id: object) -> bool:
        return role_id in self._roles

    def __iter__(self):
        return iter(self._roles.values())


# ---------------------------------------------------------------------------
# 26 个子 Agent（§3.1 Stage 1 → §3.6 Stage 6）
# ---------------------------------------------------------------------------
AGENT_ROLES: tuple[AgentRole, ...] = (
    # ---------------- Stage 1：局限与想法 ----------------
    AgentRole(
        role_id="limitation_extractor",
        display_name="局限提取器",
        stage=1,
        group="ideation",
        workspace_scope="research",
        description="从问题陈述与文献笔记中抽取待解决的局限性条目（LimitationSet）。",
    ),
    AgentRole(
        role_id="limitation_verifier",
        display_name="局限校验器",
        stage=1,
        group="review",
        workspace_scope="research",
        description="逐条核验局限是否有实证支撑；未通过则驱动提取器重跑（≤max_limitation_rounds）。",
    ),
    AgentRole(
        role_id="idea_generator",
        display_name="想法生成器",
        stage=1,
        group="ideation",
        workspace_scope="research",
        description="基于已确认局限生成候选研究想法（IdeaCandidate）。",
    ),
    AgentRole(
        role_id="novelty_checker",
        display_name="新颖性检查器",
        stage=1,
        group="review",
        workspace_scope="research",
        description="给候选想法打分（novelty_score），Stage 1 按分数降序保留 n_seed 个种子。",
    ),
    # ---------------- Stage 2：编码 ----------------
    AgentRole(
        role_id="baseline_coder",
        display_name="基线编码器",
        stage=2,
        group="coding",
        workspace_scope="both",
        description="实现可复现的实验基线代码；每个流水线会话（run）只复用一次。",
    ),
    AgentRole(
        role_id="subset_coder",
        display_name="子集编码器",
        stage=2,
        group="coding",
        workspace_scope="experiment",
        description="在基线上实现想法的最小可运行子集（subset）代码。",
    ),
    AgentRole(
        role_id="subset_critic",
        display_name="子集评审器",
        stage=2,
        group="review",
        workspace_scope="experiment",
        description="对子集实现给出 Good / Bad / Engineer 判决；Bad 淘汰、Good 晋级。",
    ),
    AgentRole(
        role_id="subset_engineer",
        display_name="子集精修工程师",
        stage=2,
        group="coding",
        workspace_scope="experiment",
        description="按评审意见修复子集实现（≤n_eng 轮），再交回子集评审器。",
    ),
    AgentRole(
        role_id="fullset_coder",
        display_name="全量编码器",
        stage=2,
        group="coding",
        workspace_scope="both",
        description="把晋级想法扩展为全量实验代码（完整数据集/指标）。",
    ),
    AgentRole(
        role_id="fullset_critic",
        display_name="全量评审器",
        stage=2,
        group="review",
        workspace_scope="both",
        description="对全量实现给出 Good / Bad / Engineer 判决。",
    ),
    AgentRole(
        role_id="fullset_engineer",
        display_name="全量精修工程师",
        stage=2,
        group="coding",
        workspace_scope="both",
        description="全量级工程修复（≤n_eng 轮）；Stage 4 / Stage 6 的 Refine 分支同样调用本角色。",
    ),
    AgentRole(
        role_id="spec_auditor",
        display_name="规格审计器",
        stage=2,
        group="review",
        workspace_scope="both",
        description="核对代码是否忠实实现想法规格（SpecAuditReport），是 Stage 2 的收尾门禁。",
    ),
    # ---------------- Stage 3：进化与选择 ----------------
    AgentRole(
        role_id="idea_evolver",
        display_name="想法进化器",
        stage=3,
        group="ideation",
        workspace_scope="research",
        description="依据已测结果进化出 n_k 个新想法，与 n_e 个未测种子合并后再入 Stage 2。",
    ),
    AgentRole(
        role_id="idea_selector",
        display_name="想法选择器",
        stage=3,
        group="review",
        workspace_scope="research",
        description="从累计 Good 候选中选出 h_best 个进入下游阶段。",
    ),
    # ---------------- Stage 4：消融 ----------------
    AgentRole(
        role_id="ablation_planner",
        display_name="消融规划器",
        stage=4,
        group="coding",
        workspace_scope="both",
        description="为最优想法设计消融实验计划（AblationPlan）。",
    ),
    AgentRole(
        role_id="ablation_coder",
        display_name="消融编码器",
        stage=4,
        group="coding",
        workspace_scope="experiment",
        description="实现消融实验代码并产出对比指标。",
    ),
    AgentRole(
        role_id="ablation_critic",
        display_name="消融评审器",
        stage=4,
        group="review",
        workspace_scope="experiment",
        description="判决消融结果 Good / Refine；Refine 进入「精修 + 严格比较」分支。",
    ),
    AgentRole(
        role_id="result_comparator",
        display_name="结果严格比较器",
        stage=4,
        group="review",
        workspace_scope="both",
        description="判定精修结果是否 strictly_better；否则丢弃回滚，保留原 h_best。",
    ),
    # ---------------- Stage 5：写作与同行评审 ----------------
    AgentRole(
        role_id="initial_drafter",
        display_name="初稿撰写器",
        stage=5,
        group="writing",
        workspace_scope="research",
        description="根据 h_best 与实验结论撰写论文初稿。",
    ),
    AgentRole(
        role_id="peer_reviewer",
        display_name="同行评审器",
        stage=5,
        group="review",
        workspace_scope="research",
        description="给初稿打分（≥review_accept_threshold 早停），否则驱动 Rebuttal 循环。",
    ),
    AgentRole(
        role_id="rebuttal_planner",
        display_name="反驳规划器",
        stage=5,
        group="writing",
        workspace_scope="research",
        description="把评审意见拆成可执行的修改计划（RebuttalPlan）。",
    ),
    AgentRole(
        role_id="rebuttal_coder",
        display_name="反驳执行器",
        stage=5,
        group="writing",
        workspace_scope="research",
        description="按修改计划重写论文相关段落并产出 rebuttal 说明。",
    ),
    AgentRole(
        role_id="paper_enhancer",
        display_name="论文打磨器",
        stage=5,
        group="writing",
        workspace_scope="research",
        description="对 rebuttal 后的稿件做表达与结构打磨，然后重新送审。",
    ),
    # ---------------- Stage 6：元评审与完整性 ----------------
    AgentRole(
        role_id="meta_reviewer",
        display_name="元评审器",
        stage=6,
        group="review",
        workspace_scope="research",
        description="综合同行评审与实验结论给出 Accept / Refine 终审判决。",
    ),
    AgentRole(
        role_id="ref_verifier",
        display_name="引用核验器",
        stage=6,
        group="review",
        workspace_scope="research",
        description="Accept 分支：核验参考文献真实性与引用一致性。",
    ),
    AgentRole(
        role_id="method_code_auditor",
        display_name="方法-代码一致性审计器",
        stage=6,
        group="review",
        workspace_scope="both",
        description="Accept 分支：核对论文描述的方法与实验代码是否一致。",
    ),
)

#: 全局只读注册表
ROLE_REGISTRY = AgentRoleRegistry(AGENT_ROLES)

__all__ = [
    "AGENT_GROUPS",
    "AGENT_ROLES",
    "GROUP_LABELS",
    "ROLE_REGISTRY",
    "STAGE_LABELS",
    "WORKSPACE_SCOPES",
    "AgentRole",
    "AgentRoleRegistry",
]
