/**
 * R1 · 26 角色结构化输出 JSON Schema（§3.6）
 *
 * 字段名必须覆盖 `pipelineEngine.ts` 旧 `roleJsonSchemaHint()` 的全部字段，
 * 同时保留 hint 字符串作为 C 模式（文本提取）的提示文案。
 *
 * 说明：score / metric 一类数值字段声明为 number|string，因为真实模型常把
 * 数字写成 `"8.5"`；structural 错误（散文、缺字段、类型错乱）仍然 fail-closed。
 */
import type { JsonSchema } from '../types'

const str = (description: string): JsonSchema => ({ type: 'string', description })
const num = (description: string): JsonSchema => ({
  type: ['number', 'string'],
  description: `${description}（数字或数字字符串）`,
})
const bool = (description: string): JsonSchema => ({ type: 'boolean', description })
const arr = (items: JsonSchema, description: string): JsonSchema => ({
  type: 'array',
  items,
  description,
})
const strArr = (description: string): JsonSchema => arr({ type: 'string' }, description)
const obj = (
  properties: Record<string, JsonSchema>,
  required: string[] = [],
  description?: string,
): JsonSchema => ({
  type: 'object',
  properties,
  ...(required.length > 0 ? { required } : {}),
  additionalProperties: true,
  ...(description ? { description } : {}),
})
const root = (
  properties: Record<string, JsonSchema>,
  required: string[] = ['summary'],
): JsonSchema => ({
  type: 'object',
  properties: { summary: str('本步骤结论摘要'), ...properties },
  required,
  additionalProperties: true,
})

const idea = (idDescription: string): JsonSchema =>
  obj(
    {
      idea_id: str(idDescription),
      title: str('想法标题'),
      hypothesis: str('核心假设'),
      novelty_score: num('新颖性评分'),
    },
    [],
  )

const patches = arr(
  obj(
    {
      path: str('相对 /workspace 的文件路径'),
      content: str('完整文件内容'),
      create_if_missing: bool('文件不存在时是否创建'),
    },
    [],
  ),
  '需要落盘的文件补丁',
)

const commands = strArr('需要通过 docker exec 在容器内执行的命令')

const sections = obj(
  {
    abstract: str('摘要'),
    methodology: str('方法'),
    experiments: str('实验'),
    conclusion: str('结论'),
  },
  [],
)

export const limitationExtractorSchema: JsonSchema = root(
  {
    limitations: arr(
      obj(
        {
          limitation_id: str('局限 id，例如 lim_1'),
          statement: str('局限描述'),
          severity: str('严重程度，例如 high/medium/low'),
          evidence: str('证据或来源'),
        },
        [],
      ),
      '领域局限列表',
    ),
  },
  ['summary', 'limitations'],
)

export const limitationVerifierSchema: JsonSchema = root({
  verdict: str('Verified 或 NeedsRevision'),
  verified: bool('是否验证通过'),
  accepted_ids: strArr('被接受的局限 id'),
  rejected_ids: strArr('被驳回的局限 id'),
  rationale: str('判定理由'),
})

export const ideaGeneratorSchema: JsonSchema = root(
  {
    ideas: arr(idea('想法 id，例如 idea_1'), '候选想法列表'),
    limitations: arr(obj({}, [], '关联局限'), '关联的局限（可选）'),
  },
  ['summary', 'ideas'],
)

export const noveltyCheckerSchema: JsonSchema = root(
  {
    verdict: str('Passed 或 Rejected'),
    passed: bool('是否通过新颖性检查'),
    ideas: arr(
      obj(
        {
          idea_id: str('想法 id'),
          title: str('想法标题'),
          novelty_score: num('新颖性评分'),
          closest_prior_work: strArr('最接近的已有工作'),
        },
        [],
      ),
      '通过校验的想法列表',
    ),
    rationale: str('判定理由'),
  },
  ['summary', 'ideas'],
)

const coderSchema: JsonSchema = root({
  primary_metric: str('主指标名称，例如 val_score'),
  primary_metric_value: num('主指标数值'),
  patches,
  commands,
  baseline_metric_value: num('基线指标数值（可选）'),
  notes: str('实现要点'),
})

export const baselineCoderSchema: JsonSchema = coderSchema
export const subsetCoderSchema: JsonSchema = coderSchema
export const subsetEngineerSchema: JsonSchema = coderSchema
export const fullsetCoderSchema: JsonSchema = coderSchema
export const fullsetEngineerSchema: JsonSchema = coderSchema
export const ablationCoderSchema: JsonSchema = coderSchema

export const subsetCriticSchema: JsonSchema = root({
  verdict: str('Good / Engineer / Bad'),
  score: num('评分'),
  rationale: str('评审理由'),
  weaknesses: strArr('待改进点'),
})

export const fullsetCriticSchema: JsonSchema = root({
  verdict: str('Good / Engineer / Bad'),
  score: num('评分'),
  rationale: str('评审理由'),
  weaknesses: strArr('待改进点'),
})

export const specAuditorSchema: JsonSchema = root({
  verdict: str('Passed 或 Failed'),
  passed: bool('是否通过规格审计'),
  mismatches: arr(
    obj(
      {
        component: str('组件'),
        expected: str('期望'),
        actual: str('实际'),
      },
      [],
    ),
    '不一致项',
  ),
})

export const ideaEvolverSchema: JsonSchema = root(
  {
    ideas: arr(idea('进化后想法 id，例如 idea_evolved_1'), '进化后的想法列表'),
  },
  ['summary', 'ideas'],
)

export const ideaSelectorSchema: JsonSchema = root({
  verdict: str('选择结论'),
  selected: obj(
    {
      idea_id: str('被选中的想法 id'),
      title: str('被选中的想法标题'),
      novelty_score: num('新颖性评分'),
      rationale: str('选择理由'),
    },
    [],
  ),
})

export const ablationPlannerSchema: JsonSchema = root(
  {
    components: strArr('待消融组件'),
    experiments: arr(
      obj(
        {
          name: str('实验名'),
          config: str('实验配置说明'),
          expect: str('预期结果'),
        },
        [],
      ),
      '消融实验列表',
    ),
  },
  ['summary', 'components'],
)

export const ablationCriticSchema: JsonSchema = root({
  verdict: str('Good 或 Refine'),
  score: num('评分'),
  rationale: str('评审理由'),
})

export const resultComparatorSchema: JsonSchema = root({
  verdict: str('StrictlyBetter 或 NotBetter'),
  strictly_better: bool('是否严格更优'),
  baseline_metric_value: num('基线指标数值'),
  candidate_metric_value: num('候选指标数值'),
  delta: num('差值'),
  rationale: str('比较说明'),
})

const draftSchema: JsonSchema = root({
  draft_title: str('论文标题'),
  sections,
  patches,
  commands,
  citations: strArr('引用'),
})

export const initialDrafterSchema: JsonSchema = draftSchema
export const rebuttalCoderSchema: JsonSchema = draftSchema
export const paperEnhancerSchema: JsonSchema = draftSchema

export const rebuttalPlannerSchema: JsonSchema = root({
  verdict: str('Rebuttal 计划结论'),
  weaknesses: strArr('待回应弱点'),
  plan: strArr(' rebuttal 行动项'),
})

export const peerReviewerSchema: JsonSchema = root({
  verdict: str('Accept 或 Rebuttal'),
  score: num('评分'),
  decision: str('Accept / WeakAccept / Reject'),
  weaknesses: strArr('主要弱点'),
  strengths: strArr('主要优点'),
  rationale: str('评审理由'),
})

export const metaReviewerSchema: JsonSchema = root({
  verdict: str('Accept 或 Refine'),
  decision: str('终审决定'),
  score: num('评分'),
  rationale: str('终审理由'),
})

export const refVerifierSchema: JsonSchema = root({
  verdict: str('Passed 或 Failed'),
  passed: bool('引用是否全部可核验'),
  citation_checks: arr(
    obj({
      ref_id: str('引用 id'),
      title: str('引用标题'),
      venue: str('发表venue'),
      verified: bool('是否核验通过'),
      note: str('备注'),
    }),
    '逐条引用核验结果',
  ),
})

export const methodCodeAuditorSchema: JsonSchema = root({
  verdict: str('Passed 或 Failed'),
  integrity_passed: bool('完整性审计是否通过'),
  issues: strArr('发现的问题'),
  ablation_metrics: obj({
    baseline: num('基线指标'),
    full_method: num('完整方法指标'),
  }),
  method_code_alignments: arr(
    obj({
      component: str('组件'),
      paper_claim: str('论文主张'),
      code_symbol: str('对应代码符号'),
      aligned: bool('是否一致'),
      note: str('备注'),
    }),
    '方法-代码对齐检查',
  ),
})

/** 旧 `roleJsonSchemaHint()` 的原样提示文案（C 模式使用） */
export const ROLE_OUTPUT_HINTS: Record<string, string> = {
  limitation_extractor:
    '{"summary":"...", "limitations":[{"limitation_id":"lim_1","statement":"...","severity":"high"}]}',
  limitation_verifier:
    '{"summary":"...", "verdict":"Verified" | "NeedsRevision", "verified":true, "accepted_ids":["lim_1"], "rejected_ids":[]}',
  idea_generator:
    '{"summary":"...", "ideas":[{"idea_id":"idea_1","title":"...","hypothesis":"...","novelty_score":8.5}]}',
  novelty_checker:
    '{"summary":"...", "verdict":"Passed", "passed":true, "ideas":[{"idea_id":"idea_1","title":"...","novelty_score":8.7}]}',
  baseline_coder:
    '{"summary":"...", "primary_metric":"val_score", "primary_metric_value":0.0, "patches":[{"path":"relative/file.py","content":"完整文件内容","create_if_missing":true}], "commands":["python train.py --epochs 3"]}',
  subset_coder:
    '{"summary":"...", "primary_metric":"val_score", "primary_metric_value":0.0, "patches":[{"path":"relative/file.py","content":"完整文件内容","create_if_missing":true}], "commands":["python train.py --epochs 3"]}',
  subset_engineer:
    '{"summary":"...", "primary_metric":"val_score", "primary_metric_value":0.0, "patches":[{"path":"relative/file.py","content":"完整文件内容","create_if_missing":true}], "commands":["python train.py --epochs 3"]}',
  fullset_coder:
    '{"summary":"...", "primary_metric":"val_score", "primary_metric_value":0.0, "patches":[{"path":"relative/file.py","content":"完整文件内容","create_if_missing":true}], "commands":["python train.py --epochs 3"]}',
  fullset_engineer:
    '{"summary":"...", "primary_metric":"val_score", "primary_metric_value":0.0, "patches":[{"path":"relative/file.py","content":"完整文件内容","create_if_missing":true}], "commands":["python train.py --epochs 3"]}',
  ablation_coder:
    '{"summary":"...", "primary_metric":"val_score", "primary_metric_value":0.0, "patches":[{"path":"relative/file.py","content":"完整文件内容","create_if_missing":true}], "commands":["python train.py --epochs 3"]}',
  subset_critic:
    '{"summary":"...", "verdict":"Good" | "Engineer" | "Bad", "score":8.5, "rationale":"..."}',
  fullset_critic:
    '{"summary":"...", "verdict":"Good" | "Engineer" | "Bad", "score":8.5, "rationale":"..."}',
  spec_auditor: '{"summary":"...", "verdict":"Passed" | "Failed", "passed":true, "mismatches":[]}',
  idea_evolver: '{"summary":"...", "ideas":[{"idea_id":"idea_evolved_1","title":"...","novelty_score":9.0}]}',
  idea_selector:
    '{"summary":"...", "verdict":"Good", "selected":{"idea_id":"...","title":"...","novelty_score":9.0}}',
  ablation_planner: '{"summary":"...", "components":["..."], "experiments":[{"name":"...","config":"..."}]}',
  ablation_critic: '{"summary":"...", "verdict":"Good" | "Refine", "score":8.8}',
  result_comparator:
    '{"summary":"...", "verdict":"StrictlyBetter" | "NotBetter", "strictly_better":true, "baseline_metric_value":0.0, "candidate_metric_value":0.0}',
  initial_drafter:
    '{"summary":"...", "draft_title":"...", "sections":{"abstract":"...","methodology":"...","experiments":"...","conclusion":"..."}}',
  peer_reviewer:
    '{"summary":"...", "verdict":"Accept" | "Rebuttal", "score":8.2, "decision":"Accept"|"WeakAccept", "weaknesses":["..."]}',
  rebuttal_planner: '{"summary":"...", "verdict":"..."}',
  rebuttal_coder:
    '{"summary":"...", "draft_title":"...", "sections":{"abstract":"...","methodology":"...","experiments":"...","conclusion":"..."}}',
  paper_enhancer:
    '{"summary":"...", "draft_title":"...", "sections":{"abstract":"...","methodology":"...","experiments":"...","conclusion":"..."}}',
  meta_reviewer:
    '{"summary":"...", "verdict":"Accept" | "Refine", "decision":"Accept", "score":8.5, "rationale":"..."}',
  ref_verifier:
    '{"summary":"...", "verdict":"Passed", "passed":true, "citation_checks":[{"ref_id":"...","title":"...","venue":"...","verified":true,"note":"..."}]}',
  method_code_auditor:
    '{"summary":"...", "verdict":"Passed" | "Failed", "integrity_passed":true, "issues":[], "ablation_metrics":{"baseline":0.0,"full_method":0.0}, "method_code_alignments":[{"component":"...","paper_claim":"...","code_symbol":"...","aligned":true,"note":"..."}]}',
}

export const ROLE_OUTPUT_SCHEMAS: Record<string, JsonSchema> = {
  limitation_extractor: limitationExtractorSchema,
  limitation_verifier: limitationVerifierSchema,
  idea_generator: ideaGeneratorSchema,
  novelty_checker: noveltyCheckerSchema,
  baseline_coder: baselineCoderSchema,
  subset_coder: subsetCoderSchema,
  subset_critic: subsetCriticSchema,
  subset_engineer: subsetEngineerSchema,
  fullset_coder: fullsetCoderSchema,
  fullset_critic: fullsetCriticSchema,
  fullset_engineer: fullsetEngineerSchema,
  spec_auditor: specAuditorSchema,
  idea_evolver: ideaEvolverSchema,
  idea_selector: ideaSelectorSchema,
  ablation_planner: ablationPlannerSchema,
  ablation_coder: ablationCoderSchema,
  ablation_critic: ablationCriticSchema,
  result_comparator: resultComparatorSchema,
  initial_drafter: initialDrafterSchema,
  peer_reviewer: peerReviewerSchema,
  rebuttal_planner: rebuttalPlannerSchema,
  rebuttal_coder: rebuttalCoderSchema,
  paper_enhancer: paperEnhancerSchema,
  meta_reviewer: metaReviewerSchema,
  ref_verifier: refVerifierSchema,
  method_code_auditor: methodCodeAuditorSchema,
}

export const ROLE_OUTPUT_ROLE_IDS: string[] = Object.keys(ROLE_OUTPUT_SCHEMAS)

const FALLBACK_SCHEMA: JsonSchema = root({ verdict: str('结论') })

export function getRoleOutputSchema(roleId: string): JsonSchema {
  return ROLE_OUTPUT_SCHEMAS[roleId] ?? FALLBACK_SCHEMA
}

export function getRoleOutputHint(roleId: string): string {
  return ROLE_OUTPUT_HINTS[roleId] ?? '{"summary":"...", "verdict":"..."}'
}

export function getRoleOutputSchemaName(roleId: string): string {
  return `${roleId.replace(/[^a-zA-Z0-9_]/g, '_')}_output`
}