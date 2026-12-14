/**
 * Runner 层 · 步骤 CLI 任务包读取（`pipeline/cliArtifacts.ts`）+ 只读 API 语义。
 *
 * 锁死：
 * - 路径穿越 / 绝对路径 / 不存在 → `null`（路由返回 null 而不是 500）；
 * - 200KB 上限截断；
 * - `runner_meta` 里的复现命令严格脱敏；builtin 步骤没有 `runner_meta`；
 * - `store.getStepCliArtifacts()` 的 404 与"文件缺失返回 null"语义。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  CLI_ARTIFACT_MAX_BYTES,
  buildRunnerStepMeta,
  readCliArtifactFile,
  resolveArtifactPath,
} from '../cliArtifacts'
import { ScientistStore } from '../../store'
import type { PipelineStepArtifact } from '../../../frontend/src/api/types'

function tmpWorkspace(): { root: string; cleanup: () => void } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-cli-artifacts-'))
  return { root, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) }
}

test('resolveArtifactPath：只接受工作区内的相对路径（穿越 / 绝对路径一律 null）', () => {
  const root = path.resolve('/workspace/task')
  assert.equal(resolveArtifactPath(root, '.pf/runs/r1/prompt.md'), path.join(root, '.pf/runs/r1/prompt.md'))
  assert.equal(resolveArtifactPath(root, '../secrets.txt'), null)
  assert.equal(resolveArtifactPath(root, '.pf/../../etc/passwd'), null)
  assert.equal(resolveArtifactPath(root, '/etc/passwd'), null)
  assert.equal(resolveArtifactPath(root, ''), null)
  assert.equal(resolveArtifactPath(root, 'a\0b'), null)
})

test('readCliArtifactFile：读得到内容；不存在 / 是目录 / 越界 → null', () => {
  const ws = tmpWorkspace()
  try {
    const rel = '.pf/runs/run_1/steps/step_a/prompt.md'
    fs.mkdirSync(path.dirname(path.join(ws.root, rel)), { recursive: true })
    fs.writeFileSync(path.join(ws.root, rel), '# 任务包\nhello', 'utf8')

    const file = readCliArtifactFile(ws.root, rel)
    assert.ok(file)
    assert.equal(file?.content, '# 任务包\nhello')
    assert.equal(file?.truncated, false)
    assert.equal(file?.path, rel)

    assert.equal(readCliArtifactFile(ws.root, '.pf/runs/run_1/steps/step_a/result.json'), null)
    assert.equal(readCliArtifactFile(ws.root, '.pf/runs/run_1/steps/step_a'), null, '目录不算文件')
    assert.equal(readCliArtifactFile(ws.root, '../../outside.txt'), null)
  } finally {
    ws.cleanup()
  }
})

test('readCliArtifactFile：超过 200KB 截断并标记 truncated', () => {
  const ws = tmpWorkspace()
  try {
    const rel = 'big.md'
    fs.writeFileSync(path.join(ws.root, rel), 'x'.repeat(CLI_ARTIFACT_MAX_BYTES + 512), 'utf8')
    const file = readCliArtifactFile(ws.root, rel)
    assert.ok(file)
    assert.equal(file?.truncated, true)
    assert.equal(file?.size, CLI_ARTIFACT_MAX_BYTES + 512)
    assert.equal(file?.content.length, CLI_ARTIFACT_MAX_BYTES)
  } finally {
    ws.cleanup()
  }
})

test('readCliArtifactFile：工作区根目录通过 symlink 访问时可读；指向工作区外的 symlink 仍返回 null', () => {
  const real = tmpWorkspace()
  const linkParent = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-cli-artifacts-link-'))
  try {
    const rel = '.pf/runs/run_1/steps/step_a/prompt.md'
    fs.mkdirSync(path.dirname(path.join(real.root, rel)), { recursive: true })
    fs.writeFileSync(path.join(real.root, rel), 'VIA SYMLINK ROOT', 'utf8')

    // 工作区根本身是个符号链接（Windows 用 junction，无需管理员权限）
    const linkRoot = path.join(linkParent, 'workspace-link')
    fs.symlinkSync(real.root, linkRoot, process.platform === 'win32' ? 'junction' : 'dir')

    // 修复前：realpath(file) 落在真实根下、词法 root 是 link 路径 → 被误判为越界
    const viaLink = readCliArtifactFile(linkRoot, rel)
    assert.ok(viaLink, '符号链接工作区下的合法文件应能正常读取')
    assert.equal(viaLink?.content, 'VIA SYMLINK ROOT')

    // 工作区**内部**的 symlink 指向工作区外的文件 → 必须拒绝
    const outside = path.join(linkParent, 'outside-secret.txt')
    fs.writeFileSync(outside, 'TOP SECRET', 'utf8')
    let canSymlinkFile = true
    try {
      fs.symlinkSync(outside, path.join(real.root, 'evil.md'), 'file')
    } catch {
      // Windows 无 Developer Mode 时普通文件 symlink 可能 EPERM：跳过该子断言
      canSymlinkFile = false
    }
    if (canSymlinkFile) {
      assert.equal(
        readCliArtifactFile(linkRoot, 'evil.md'),
        null,
        '指向工作区外的 symlink 必须拒绝',
      )
    }
  } finally {
    fs.rmSync(linkParent, { recursive: true, force: true })
    real.cleanup()
  }
})

test('buildRunnerStepMeta：记录任务包路径 + 脱敏复现命令（不含 api_key）', () => {
  const artifacts = {
    step_key: 'subset_coder__s2__a1__run',
    prompt_path: '.pf/runs/run_1/steps/subset_coder__s2__a1__run/prompt.md',
    result_path: '.pf/runs/run_1/steps/subset_coder__s2__a1__run/result.json',
  }
  const host = buildRunnerStepMeta({
    config: { kind: 'codex', execution_target: 'host_workspace', binary: 'codex' },
    source: 'role',
    model: 'qwen2.5-coder-32b',
    artifacts,
    apiKey: 'sk-live-SECRET-1234567890',
    roleId: 'subset_coder',
    runId: 'run_1',
  })
  assert.equal(host.kind, 'codex')
  assert.equal(host.execution_target, 'host_workspace')
  assert.equal(host.step_key, artifacts.step_key)
  assert.equal(host.result_path, artifacts.result_path)
  assert.match(String(host.repro_command), /^codex exec --json /)
  assert.ok(!String(host.repro_command).includes('sk-live-SECRET'))

  const container = buildRunnerStepMeta({
    config: { kind: 'custom_cli', execution_target: 'in_container', command_template: 'agent {{prompt_file}}' },
    source: 'group',
    containerRef: 'pf_proj_1',
    artifacts,
    apiKey: 'sk-live-SECRET-1234567890',
  })
  assert.equal(container.execution_target, 'in_container')
  assert.equal(container.container_ref, 'pf_proj_1')
  assert.match(String(container.repro_command), /^docker exec -i -w \/workspace pf_proj_1 sh -lc /)
  assert.ok(!String(container.repro_command).includes('sk-live-SECRET'))
})

test('store.getStepCliArtifacts：读到 prompt.md；result.json 缺失返回 null；未知 run/step → 404', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-step-cli-artifacts-'))
  const previous = process.env.PAPER_FACTORY_ROOT_DIR
  process.env.PAPER_FACTORY_ROOT_DIR = dir
  let store: ScientistStore | null = null
  try {
    store = new ScientistStore(dir)
    const project = await store.createProject({ name: '任务包回归', auto_start: false } as never)
    const workspaceRoot = path.join(dir, 'task-ws')
    const run = store.pipelines.create({
      project_id: project.id,
      title: '任务包读取',
      problem_statement: '验证步骤 CLI 任务包 API',
      execution_mode: 'auto',
      workspace_path: workspaceRoot,
    } as never)

    const relativePrompt = `.pf/runs/${run.id}/steps/step_a/prompt.md`
    const relativeResult = `.pf/runs/${run.id}/steps/step_a/result.json`
    const runnerMeta = buildRunnerStepMeta({
      config: { kind: 'codex', execution_target: 'host_workspace' },
      source: 'default',
      model: 'm1',
      artifacts: {
        step_key: 'step_a',
        prompt_path: relativePrompt,
        result_path: relativeResult,
      },
      apiKey: 'sk-test-abcdefgh',
    })
    run.steps.push({
      step_id: 'step_a',
      runner_meta: runnerMeta,
    } as unknown as PipelineStepArtifact)

    fs.mkdirSync(path.dirname(path.join(workspaceRoot, relativePrompt)), { recursive: true })
    fs.writeFileSync(path.join(workspaceRoot, relativePrompt), 'PROMPT BODY', 'utf8')

    const payload = store.getStepCliArtifacts(run.id, 'step_a')
    assert.equal(payload.run_id, run.id)
    assert.equal(payload.step_id, 'step_a')
    assert.equal(payload.runner_meta?.kind, 'codex')
    assert.equal(payload.prompt?.content, 'PROMPT BODY')
    assert.equal(payload.result, null, 'result.json 不存在 → null（不 500）')

    // builtin 步骤（没有 runner_meta）→ 两个文件都为 null
    run.steps.push({ step_id: 'step_builtin' } as unknown as PipelineStepArtifact)
    const builtin = store.getStepCliArtifacts(run.id, 'step_builtin')
    assert.equal(builtin.runner_meta, null)
    assert.equal(builtin.prompt, null)
    assert.equal(builtin.result, null)

    // 未知 step / run → 404
    assert.throws(
      () => store!.getStepCliArtifacts(run.id, 'step_missing'),
      (err: unknown) => (err as { status?: number }).status === 404,
    )
    assert.throws(
      () => store!.getStepCliArtifacts('run_missing', 'step_a'),
      (err: unknown) => (err as { status?: number }).status === 404,
    )
  } finally {
    try {
      store?.close()
    } catch {
      /* ignore */
    }
    if (previous === undefined) delete process.env.PAPER_FACTORY_ROOT_DIR
    else process.env.PAPER_FACTORY_ROOT_DIR = previous
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
