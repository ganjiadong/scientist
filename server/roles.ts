/**
 * 角色视图（**兼容导出层**，R5 §3.6）
 *
 * R5 起 26 个角色的 prompt / 能力字段住在 `server/roles/prompts/<role_id>.md`
 * （front-matter + 正文），本文件只把它们投影成前端与配置中心用的 `AgentRoleView`。
 * **导出名一个不变**：`AGENT_ROLES` / `ROLE_MAP` / `AGENT_GROUP_VIEWS` / `AGENT_STAGE_VIEWS`。
 */
import type {
  AgentGroupKey,
  AgentGroupView,
  AgentRoleView,
  AgentStageView,
} from '../frontend/src/api/types'
import { orderedRolePrompts } from './roles/registry'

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

/** 由 registry（启动时已校验）派生；顺序 = `ROLE_ORDER` */
export const AGENT_ROLES: AgentRoleView[] = orderedRolePrompts().map((prompt) => {
  const meta = prompt.front_matter
  return {
    role_id: meta.role_id,
    display_name: meta.display_name,
    stage: meta.stage,
    stage_label: STAGE_LABELS[meta.stage],
    group: meta.group,
    group_label: GROUP_LABELS[meta.group],
    workspace_scope: meta.workspace_scope,
    description: meta.description,
    default_system_prompt: prompt.system_prompt,
    default_temperature: meta.temperature,
    default_max_tokens: meta.max_tokens,
  }
})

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