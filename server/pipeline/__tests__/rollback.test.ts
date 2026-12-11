/**
 * R4 · 回滚（§3.7 / D10）
 *
 * `result_comparator` 判 `NotBetter` → 工作区 HEAD 回到 `best_git_sha`，
 * 且被丢弃的提交有 `pf_discarded_<attempt_id>` tag（R7 回放要用）。
 */
import assert from 'node:assert/strict'
import { execSync } from 'node:child_process'
import test from 'node:test'
import { makeTempWorkspace } from '../../agent/__tests__/helpers'
import { PipelineEngine, type PipelineRecord } from '../../pipelineEngine'
import { evaluateGate, makeGateContext } from '../gates'

test('rollback: NotBetter → HEAD 回到 best_git_sha，丢弃提交带 pf_discarded tag', () => {
  const temp = makeTempWorkspace({ 'workspace/train.py': 'print("baseline")\n' })
  try {
    const workspace = temp.workspace
    const baselineSha = workspace.getHeadSha()
    if (!baselineSha) {
      // 宿主机没有 git：跳过（不伪造通过）
      console.warn('[rollback.test] 宿主机 git 不可用，跳过')
      return
    }

    // 造一个「被丢弃的尝试」提交
    workspace.applyPatch('workspace/train.py', 'print("baseline")', 'print("candidate")', false)
    const candidateSha = workspace.getHeadSha()
    assert.ok(candidateSha && candidateSha !== baselineSha, '应当产生新的提交')

    const engine = new PipelineEngine({
      resolveRoleExecution: () => ({
        binding: {
          role_id: 'result_comparator',
          display_name: '结果比较器',
          stage: 4,
          group: 'review',
          llm_profile_name: 'fake',
          model: 'fake-model',
          provider: 'openai',
          has_api_key: true,
          source: 'global_default',
          system_prompt: 'x',
          temperature: 0,
          max_tokens: 1024,
          prompt_overridden: false,
        },
        llmConfig: null,
        fallbacks: [],
      }),
      getAgentWorkspace: () => workspace,
    })
    const run = engine.create({
      project_id: 'proj_1',
      title: '回滚验证',
      workspace_path: temp.root,
    })
    run.state.idea_scopes = [
      {
        idea_id: 'idea_1',
        title: 'A',
        status: 'ablation',
        best_git_sha: baselineSha,
        loops: {},
      },
    ]

    const rollback = (
      engine as unknown as {
        rollbackWorkspaceTo: (
          run: PipelineRecord,
          toSha: string,
          reason: string,
          attemptId: string | null,
        ) => { from_sha: string | null; to_sha: string | null } | null
      }
    ).rollbackWorkspaceTo(run, baselineSha, '未超越基线（NotBetter）', 'att_discard')

    assert.ok(rollback, '回滚应当执行')
    assert.equal(rollback!.from_sha, candidateSha)
    assert.equal(workspace.getHeadSha(), baselineSha, 'HEAD 必须回到 best_git_sha')

    // 被丢弃的提交有 tag（可追溯，不是删除）
    const tags = execSync('git tag -l', { cwd: temp.root, encoding: 'utf-8' })
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
    assert.ok(tags.includes('pf_discarded_att_discard'), `缺少丢弃 tag：${tags.join(',')}`)
    const taggedSha = execSync('git rev-parse pf_discarded_att_discard', {
      cwd: temp.root,
      encoding: 'utf-8',
    }).trim()
    assert.equal(taggedSha, candidateSha, 'tag 必须指向被丢弃的提交')

    // 事件可见（§3.11 workspace_rolled_back）
    const event = run.events.find((item) => item.event_type === 'workspace_rolled_back')
    assert.ok(event, '必须记录 workspace_rolled_back 事件')
    assert.equal(event!.payload.from_sha, candidateSha)
    assert.equal(event!.payload.to_sha, baselineSha)
    assert.match(String(event!.payload.reason), /NotBetter/)
    assert.ok(
      run.logEntries.some((entry) => entry.message.includes('工作区回滚')),
      '回滚必须写 warn 日志',
    )
  } finally {
    temp.cleanup()
  }
})

test('rollback: gate 只在三处标记回滚（NotBetter / Invalid 用尽 / eliminate_scope）', () => {
  const notBetter = evaluateGate(
    makeGateContext({ node_id: 'result_comparator', scope_key: 'idea_1', verdict: 'NotBetter' }),
  )
  assert.equal((notBetter as { rollback?: boolean }).rollback, true)

  const invalidExhausted = evaluateGate(
    makeGateContext({
      node_id: 'result_comparator',
      scope_key: 'idea_1',
      verdict: 'Invalid',
      loops: { 'protocol_retry::idea_1': 2 },
    }),
  )
  assert.equal(invalidExhausted.kind, 'eliminate_scope')
  assert.equal((invalidExhausted as { rollback?: boolean }).rollback, true)

  const eliminated = evaluateGate(
    makeGateContext({
      node_id: 'spec_auditor',
      scope_key: 'idea_1',
      verdict: 'Failed',
      loops: { 'eng_spec::idea_1': 2 },
    }),
  )
  assert.equal(eliminated.kind, 'eliminate_scope')
  assert.equal((eliminated as { rollback?: boolean }).rollback, true)

  // 正向转移绝不回滚
  const strictlyBetter = evaluateGate(
    makeGateContext({ node_id: 'result_comparator', scope_key: 'idea_1', verdict: 'StrictlyBetter' }),
  )
  assert.equal((strictlyBetter as { rollback?: boolean }).rollback, undefined)
})
