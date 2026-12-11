import type {
  AgentGroupKey,
  AgentGroupView,
  AgentRoleView,
  AgentStageView,
} from '../frontend/src/api/types'

export const AGENT_GROUPS: AgentGroupKey[] = ['ideation', 'coding', 'review', 'writing']

export const GROUP_LABELS: Record<AgentGroupKey, string> = {
  ideation: '调研与构思组',
  coding: '编程与实验组',
  review: '评审组',
  writing: '写作与终审组',
}

export const STAGE_LABELS: Record<number, string> = {
  1: 'Stage 1 · 局限挖掘与种子想法',
  2: 'Stage 2 · 编码与规格审计',
  3: 'Stage 3 · 进化迭代与想法选择',
  4: 'Stage 4 · 消融实验与严格比较',
  5: 'Stage 5 · 论文撰写与同行评审',
  6: 'Stage 6 · 元评审与完整性审计',
}

export const ALL_STAGES = [1, 2, 3, 4, 5, 6] as const

export const DEFAULT_BINDING_KEY = '__default__'

interface RawRole {
  role_id: string
  display_name: string
  stage: number
  group: AgentGroupKey
  workspace_scope: 'research' | 'experiment' | 'both'
  description: string
  default_system_prompt: string
  default_temperature: number
  default_max_tokens: number
}

const RAW_ROLES: RawRole[] = [
  // Stage 1
  {
    role_id: 'limitation_extractor',
    display_name: '局限提取器',
    stage: 1,
    group: 'ideation',
    workspace_scope: 'research',
    description: '从问题陈述与文献笔记中抽取待解决的局限性条目（LimitationSet）。',
    default_system_prompt:
      '你是 Paper Factory 的局限提取器（Limitation Extractor）。请严格分析给定研究问题与基线背景，识别 2-4 条可验证、可量化的核心理论或工程瓶颈，避免泛泛而谈。',
    default_temperature: 0.3,
    default_max_tokens: 2048,
  },
  {
    role_id: 'limitation_verifier',
    display_name: '局限校验器',
    stage: 1,
    group: 'review',
    workspace_scope: 'research',
    description: '逐条核验局限是否有实证支撑；未通过则驱动提取器重跑（≤max_limitation_rounds）。',
    default_system_prompt:
      '你是 Paper Factory 的局限校验器（Limitation Verifier）。请审视提取出的每条局限，核验其是否存在清晰可证伪的因果依据与实验定位。',
    default_temperature: 0.1,
    default_max_tokens: 1536,
  },
  {
    role_id: 'idea_generator',
    display_name: '想法生成器',
    stage: 1,
    group: 'ideation',
    workspace_scope: 'research',
    description: '基于已确认局限生成候选研究想法（IdeaCandidate）。',
    default_system_prompt:
      '你是 Paper Factory 的想法生成器（Idea Generator）。针对已验证的研究局限，提出结构清晰、算法可实现、消融可拆解的候选研究假设。',
    default_temperature: 0.6,
    default_max_tokens: 2560,
  },
  {
    role_id: 'novelty_checker',
    display_name: '新颖性检查器',
    stage: 1,
    group: 'review',
    workspace_scope: 'research',
    description: '给候选想法打分（novelty_score），Stage 1 按分数降序保留 n_seed 个种子。',
    default_system_prompt:
      '你是 Paper Factory 的新颖性检查器（Novelty Checker）。请结合已有 SOTA 方法对候选想法进行新颖性与可行性客观评分（0-10）。',
    default_temperature: 0.1,
    default_max_tokens: 1536,
  },
  // Stage 2
  {
    role_id: 'baseline_coder',
    display_name: '基线编码器',
    stage: 2,
    group: 'coding',
    workspace_scope: 'both',
    description: '实现可复现的实验基线代码；每个流水线会话（run）只复用一次。',
    default_system_prompt:
      '你是 Paper Factory 的基线编码器（Baseline Coder）。请构建干净、可复现、指标定义明确的基线实验脚本与评测入口。',
    default_temperature: 0.2,
    default_max_tokens: 4096,
  },
  {
    role_id: 'subset_coder',
    display_name: '子集编码器',
    stage: 2,
    group: 'coding',
    workspace_scope: 'experiment',
    description: '在基线上实现想法的最小可运行子集（subset）代码。',
    default_system_prompt:
      '你是 Paper Factory 的子集编码器（Subset Coder）。在保持基线评测口径不变的前提下，实现目标假设的最小可运行原型。',
    default_temperature: 0.2,
    default_max_tokens: 4096,
  },
  {
    role_id: 'subset_critic',
    display_name: '子集评审器',
    stage: 2,
    group: 'review',
    workspace_scope: 'experiment',
    description: '对子集实现给出 Good / Bad / Engineer 判决；Bad 淘汰、Good 晋级。',
    default_system_prompt:
      '你是 Paper Factory 的子集评审器（Subset Critic）。检查子集实验日志与指标变化，给出严格判决：Good（晋级）、Engineer（可修复）或 Bad（淘汰）。',
    default_temperature: 0.1,
    default_max_tokens: 1536,
  },
  {
    role_id: 'subset_engineer',
    display_name: '子集精修工程师',
    stage: 2,
    group: 'coding',
    workspace_scope: 'experiment',
    description: '按评审意见修复子集实现（≤n_eng 轮），再交回子集评审器。',
    default_system_prompt:
      '你是 Paper Factory 的子集精修工程师（Subset Engineer）。根据评审意见定位数值稳定、超参或实现缺陷并交付修复补丁。',
    default_temperature: 0.2,
    default_max_tokens: 3072,
  },
  {
    role_id: 'fullset_coder',
    display_name: '全量编码器',
    stage: 2,
    group: 'coding',
    workspace_scope: 'both',
    description: '把晋级想法扩展为全量实验代码（完整数据集/指标）。',
    default_system_prompt:
      '你是 Paper Factory 的全量编码器（Fullset Coder）。将验证通过的原型扩展到全量基准数据集与完整评测协议。',
    default_temperature: 0.2,
    default_max_tokens: 4096,
  },
  {
    role_id: 'fullset_critic',
    display_name: '全量评审器',
    stage: 2,
    group: 'review',
    workspace_scope: 'both',
    description: '对全量实现给出 Good / Bad / Engineer 判决。',
    default_system_prompt:
      '你是 Paper Factory 的全量评审器（Fullset Critic）。全面评估全量实验收敛性、对比基线增益与计算开销，给出 Good / Engineer / Bad 判决。',
    default_temperature: 0.1,
    default_max_tokens: 1536,
  },
  {
    role_id: 'fullset_engineer',
    display_name: '全量精修工程师',
    stage: 2,
    group: 'coding',
    workspace_scope: 'both',
    description: '全量级工程修复（≤n_eng 轮）；Stage 4 / Stage 6 的 Refine 分支同样调用本角色。',
    default_system_prompt:
      '你是 Paper Factory 的全量精修工程师（Fullset Engineer）。针对评审或元评审提出的工程缺陷执行定向优化与回归验证。',
    default_temperature: 0.2,
    default_max_tokens: 3072,
  },
  {
    role_id: 'spec_auditor',
    display_name: '规格审计器',
    stage: 2,
    group: 'review',
    workspace_scope: 'both',
    description: '核对代码是否忠实实现想法规格（SpecAuditReport），是 Stage 2 的收尾门禁。',
    default_system_prompt:
      '你是 Paper Factory 的规格审计器（Spec Auditor）。核查实验代码是否忠实实现方法规格，严查数据泄露、捷径作弊或评测不一致。',
    default_temperature: 0.1,
    default_max_tokens: 2048,
  },
  // Stage 3
  {
    role_id: 'idea_evolver',
    display_name: '想法进化器',
    stage: 3,
    group: 'ideation',
    workspace_scope: 'research',
    description: '依据已测结果进化出 n_k 个新想法，与 n_e 个未测种子合并后再入 Stage 2。',
    default_system_prompt:
      '你是 Paper Factory 的想法进化器（Idea Evolver）。基于 Stage 2 的实证结果，组合成功组件并针对失败原因生成新一代改进假设。',
    default_temperature: 0.5,
    default_max_tokens: 2560,
  },
  {
    role_id: 'idea_selector',
    display_name: '想法选择器',
    stage: 3,
    group: 'review',
    workspace_scope: 'research',
    description: '从累计 Good 候选中选出 h_best 个进入下游阶段。',
    default_system_prompt:
      '你是 Paper Factory 的想法选择器（Idea Selector）。综合实测指标增益、复杂度与理论新颖性，选出最优候选 h_best。',
    default_temperature: 0.1,
    default_max_tokens: 1536,
  },
  // Stage 4
  {
    role_id: 'ablation_planner',
    display_name: '消融规划器',
    stage: 4,
    group: 'coding',
    workspace_scope: 'both',
    description: '为最优想法设计消融实验计划（AblationPlan）。',
    default_system_prompt:
      '你是 Paper Factory 的消融规划器（Ablation Planner）。为 h_best 设计正交、控制变量的组件消融实验矩阵，验证每个模块的因果贡献。',
    default_temperature: 0.2,
    default_max_tokens: 2048,
  },
  {
    role_id: 'ablation_coder',
    display_name: '消融编码器',
    stage: 4,
    group: 'coding',
    workspace_scope: 'experiment',
    description: '实现消融实验代码并产出对比指标。',
    default_system_prompt:
      '你是 Paper Factory 的消融编码器（Ablation Coder）。依据消融计划编写可控开关并执行对照实验，汇总完整定量指标。',
    default_temperature: 0.2,
    default_max_tokens: 3072,
  },
  {
    role_id: 'ablation_critic',
    display_name: '消融评审器',
    stage: 4,
    group: 'review',
    workspace_scope: 'experiment',
    description: '判决消融结果 Good / Refine；Refine 进入「精修 + 严格比较」分支。',
    default_system_prompt:
      '你是 Paper Factory 的消融评审器（Ablation Critic）。检验每个消融变体是否支持方法核心主张，判决 Good 或 Refine。',
    default_temperature: 0.1,
    default_max_tokens: 1536,
  },
  {
    role_id: 'result_comparator',
    display_name: '结果严格比较器',
    stage: 4,
    group: 'review',
    workspace_scope: 'both',
    description: '判定精修结果是否 strictly_better；否则丢弃回滚，保留原 h_best。',
    default_system_prompt:
      '你是 Paper Factory 的结果严格比较器（Result Comparator）。在相同评测协议下校验候选结果是否严格优于当前最优记录。',
    default_temperature: 0.1,
    default_max_tokens: 1536,
  },
  // Stage 5
  {
    role_id: 'initial_drafter',
    display_name: '初稿撰写器',
    stage: 5,
    group: 'writing',
    workspace_scope: 'research',
    description: '根据 h_best 与实验结论撰写论文初稿。',
    default_system_prompt:
      '你是 Paper Factory 的论文初稿撰写器（Initial Drafter）。按照顶会（NeurIPS/ICML/ICLR）规范撰写严谨的论文手稿，所有数字必须源自已验证实验结果。',
    default_temperature: 0.35,
    default_max_tokens: 4096,
  },
  {
    role_id: 'peer_reviewer',
    display_name: '同行评审器',
    stage: 5,
    group: 'review',
    workspace_scope: 'research',
    description: '给初稿打分（≥review_accept_threshold 早停），否则驱动 Rebuttal 循环。',
    default_system_prompt:
      '你是 Paper Factory 的同行评审器（Peer Reviewer）。以资深领域审稿人视角审阅手稿的方法严谨性、实验充分性与写作清晰度，给出量化评分与具体修改意见。',
    default_temperature: 0.2,
    default_max_tokens: 2560,
  },
  {
    role_id: 'rebuttal_planner',
    display_name: '反驳规划器',
    stage: 5,
    group: 'writing',
    workspace_scope: 'research',
    description: '把评审意见拆成可执行的修改计划（RebuttalPlan）。',
    default_system_prompt:
      '你是 Paper Factory 的反驳规划器（Rebuttal Planner）。将审稿人的逐条质疑拆解为可直接落地的补充论证与文本修改计划。',
    default_temperature: 0.25,
    default_max_tokens: 2048,
  },
  {
    role_id: 'rebuttal_coder',
    display_name: '反驳执行器',
    stage: 5,
    group: 'writing',
    workspace_scope: 'research',
    description: '按修改计划重写论文相关段落并产出 rebuttal 说明。',
    default_system_prompt:
      '你是 Paper Factory 的反驳执行器（Rebuttal Coder）。依据修改计划逐条回应审稿意见并同步修订论文对应章节。',
    default_temperature: 0.3,
    default_max_tokens: 3072,
  },
  {
    role_id: 'paper_enhancer',
    display_name: '论文打磨器',
    stage: 5,
    group: 'writing',
    workspace_scope: 'research',
    description: '对 rebuttal 后的稿件做表达与结构打磨，然后重新送审。',
    default_system_prompt:
      '你是 Paper Factory 的论文打磨器（Paper Enhancer）。在不篡改实验数据的前提下，提升论文符号统一性、逻辑流畅度与学术表达精确度。',
    default_temperature: 0.3,
    default_max_tokens: 3072,
  },
  // Stage 6
  {
    role_id: 'meta_reviewer',
    display_name: '元评审器',
    stage: 6,
    group: 'review',
    workspace_scope: 'research',
    description: '综合同行评审与实验结论给出 Accept / Refine 终审判决。',
    default_system_prompt:
      '你是 Paper Factory 的元评审器（Meta Reviewer）。综合论文质量、审稿意见与实验证据链，给出最终 Accept 或 Refine 裁决。',
    default_temperature: 0.1,
    default_max_tokens: 2048,
  },
  {
    role_id: 'ref_verifier',
    display_name: '引用核验器',
    stage: 6,
    group: 'review',
    workspace_scope: 'research',
    description: 'Accept 分支：核验参考文献真实性与引用一致性。',
    default_system_prompt:
      '你是 Paper Factory 的引用核验器（Reference Verifier）。逐条审查文献标题、作者与发表出处，排查虚构引用或错配。',
    default_temperature: 0.0,
    default_max_tokens: 2048,
  },
  {
    role_id: 'method_code_auditor',
    display_name: '方法-代码一致性审计器',
    stage: 6,
    group: 'review',
    workspace_scope: 'both',
    description: 'Accept 分支：核对论文描述的方法与实验代码是否一致。',
    default_system_prompt:
      '你是 Paper Factory 的方法-代码一致性审计器（Method-Code Auditor）。构建 Chain-of-Evidence（CoE）对齐表，确保论文公式、超参数与仓库代码逐项一致。',
    default_temperature: 0.0,
    default_max_tokens: 2560,
  },
]

export const AGENT_ROLES: AgentRoleView[] = RAW_ROLES.map((role) => ({
  ...role,
  stage_label: STAGE_LABELS[role.stage],
  group_label: GROUP_LABELS[role.group],
}))

export const ROLE_MAP = new Map<string, AgentRoleView>(
  AGENT_ROLES.map((role) => [role.role_id, role]),
)

export const AGENT_GROUP_VIEWS: AgentGroupView[] = AGENT_GROUPS.map((key) => ({
  key,
  label: GROUP_LABELS[key],
  role_ids: AGENT_ROLES.filter((r) => r.group === key).map((r) => r.role_id),
}))

export const AGENT_STAGE_VIEWS: AgentStageView[] = ALL_STAGES.map((stage) => ({
  stage,
  label: STAGE_LABELS[stage],
  role_ids: AGENT_ROLES.filter((r) => r.stage === stage).map((r) => r.role_id),
}))
