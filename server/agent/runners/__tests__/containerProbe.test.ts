/**
 * Runner 层 · **项目容器内** CLI 探测（`probeContainerBinary` / `probeRunnersInContainer`）。
 *
 * 用假 `ContainerExecBackend` 覆盖，不依赖真实 Docker：
 * - `command -v` 有输出 → 可用，并解析出路径与 `--version` 首行；
 * - 无输出/非零退出 → 不可用（可读 message）；
 * - 超时 → 不可用（不抛异常）；
 * - 5 种外部 Runner 并行探测（CLI-Only，没有内置循环可探）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  probeContainerBinary,
  setContainerExecBackend,
  type ContainerExecBackend,
  type ContainerExecRequest,
} from '../containerExec'
import { containerBinaryFor, probeRunnersInContainer } from '../registry'
import { ScientistStore } from '../../../store'

/** 假后端：按命令里的二进制名返回预设输出 */
function makeBackend(
  responses: Record<string, { stdout?: string; exit?: number; timedOut?: boolean }>,
): { backend: ContainerExecBackend; calls: string[] } {
  const calls: string[] = []
  const backend: ContainerExecBackend = {
    async isRunning() {
      return true
    },
    async exec(request: ContainerExecRequest) {
      const command = request.argv[request.argv.length - 1] ?? ''
      calls.push(command)
      const hit = Object.keys(responses).find((binary) => command.includes(`'${binary}'`))
      const preset = hit ? responses[hit]! : { exit: 1 }
      return {
        ok: (preset.exit ?? 0) === 0,
        exit_code: preset.exit ?? 0,
        signal: null,
        stdout: preset.stdout ?? '',
        stderr: '',
        timed_out: preset.timedOut ?? false,
        aborted: false,
        duration_ms: 12,
      }
    },
  }
  return { backend, calls }
}

test('probeContainerBinary：容器内有输出 → 可用 + 路径 + 版本首行', async () => {
  const { backend, calls } = makeBackend({
    codex: { stdout: '/usr/local/bin/codex\ncodex-cli 0.9.1\n' },
  })
  setContainerExecBackend(backend)
  try {
    const probe = await probeContainerBinary('pf_proj_1', 'codex')
    assert.equal(probe.available, true)
    assert.equal(probe.path, '/usr/local/bin/codex')
    assert.equal(probe.version, 'codex-cli 0.9.1')
    assert.match(probe.message, /容器内可用/)
    // 走的是 `sh -lc 'command -v ... && (... --version | head -n 1)'`
    assert.equal(calls.length, 1)
    assert.match(calls[0]!, /command -v 'codex'/)
    assert.match(calls[0]!, /--version/)
  } finally {
    setContainerExecBackend(null)
  }
})

test('probeContainerBinary：容器内没装 → 不可用（可读 message，不抛）', async () => {
  const { backend } = makeBackend({})
  setContainerExecBackend(backend)
  try {
    const probe = await probeContainerBinary('pf_proj_1', 'claude')
    assert.equal(probe.available, false)
    assert.equal(probe.path, null)
    assert.equal(probe.version, null)
    assert.match(probe.message, /容器内未找到 claude/)
  } finally {
    setContainerExecBackend(null)
  }
})

test('probeContainerBinary：超时 / 异常后端 → 不可用（永不抛）', async () => {
  const { backend } = makeBackend({ codex: { timedOut: true, exit: 124 } })
  setContainerExecBackend(backend)
  try {
    const timedOut = await probeContainerBinary('pf_proj_1', 'codex')
    assert.equal(timedOut.available, false)
    assert.match(timedOut.message, /探测超时/)
  } finally {
    setContainerExecBackend(null)
  }

  setContainerExecBackend({
    async isRunning() {
      return true
    },
    async exec() {
      throw new Error('docker daemon 不可用')
    },
  })
  try {
    const failed = await probeContainerBinary('pf_proj_1', 'codex')
    assert.equal(failed.available, false)
    assert.match(failed.message, /探测失败：docker daemon 不可用/)
  } finally {
    setContainerExecBackend(null)
  }

  // 空容器引用 / 空二进制名：直接给出可读原因
  const noRef = await probeContainerBinary('', 'codex')
  assert.equal(noRef.available, false)
  assert.match(noRef.message, /请先启动项目容器/)
})

test('probeRunnersInContainer：并行探测 5 种外部 Runner（CLI-Only）', async () => {
  const { backend } = makeBackend({
    codex: { stdout: '/opt/pf-tools/bin/codex\n0.9.1\n' },
    claude: { stdout: '/opt/pf-tools/bin/claude\n1.2.3 (Claude Code)\n' },
  })
  setContainerExecBackend(backend)
  try {
    const items = await probeRunnersInContainer('pf_proj_1')
    assert.deepEqual(
      items.map((item) => item.kind),
      ['codex', 'claude_code', 'dsh', 'antigravity', 'custom_cli'],
    )
    const byKind = new Map(items.map((item) => [item.kind, item]))
    assert.equal(byKind.get('codex')?.available, true)
    assert.equal(byKind.get('codex')?.version, '0.9.1')
    assert.equal(byKind.get('claude_code')?.available, true)
    assert.equal(byKind.get('dsh')?.available, false)
    assert.equal(byKind.get('antigravity')?.available, false)
    // custom_cli 没配命令模板 → 不可用 + 明确提示（不需要真的探测）
    assert.equal(byKind.get('custom_cli')?.available, false)
    assert.match(String(byKind.get('custom_cli')?.message), /command_template/)
    // 每个条目都带能力矩阵（供前端显示特性）
    assert.equal(byKind.get('codex')?.features.in_container, true)
    assert.equal(byKind.get('custom_cli')?.features.sandbox_control, false)
  } finally {
    setContainerExecBackend(null)
  }
})

test('containerBinaryFor：默认二进制 / 显式 binary / custom_cli 命令模板首词', () => {
  assert.equal(containerBinaryFor('codex'), 'codex')
  assert.equal(containerBinaryFor('claude_code'), 'claude')
  assert.equal(containerBinaryFor('dsh'), 'dsh')
  assert.equal(containerBinaryFor('antigravity'), 'antigravity')
  assert.equal(containerBinaryFor('codex', { binary: '/opt/bin/codex' }), '/opt/bin/codex')
  assert.equal(
    containerBinaryFor('custom_cli', { command_template: '"my-agent" --prompt {{prompt_file}}' }),
    'my-agent',
  )
  assert.equal(containerBinaryFor('custom_cli'), null)
})

test('项目容器探测目标：容器未启动 → container_running=false 且没有可探测引用', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-container-probe-'))
  const previous = process.env.PAPER_FACTORY_ROOT_DIR
  process.env.PAPER_FACTORY_ROOT_DIR = dir
  let store: ScientistStore | null = null
  try {
    store = new ScientistStore(dir)
    const project = await store.createProject({ name: '容器探测回归', auto_start: false } as never)
    const target = await store.projectContainerProbeTarget(project.id)
    assert.equal(target.container_running, false)
    assert.equal(target.container_ref, null)
    assert.match(target.detail, /未启动|没有关联容器|缺少可用/)

    // 不存在的项目 → 404（路由原样透出）
    await assert.rejects(
      () => store!.projectContainerProbeTarget('proj_missing'),
      (err: unknown) => {
        assert.equal((err as { status?: number }).status, 404)
        return true
      },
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

// ---------------------------------------------------------------------------
// 宿主机工具链（`/opt/pf-tools` 只读挂载）诊断
// ---------------------------------------------------------------------------

test('probeContainerBinary：/opt/pf-tools 未挂载 → 引导跑 setup-tooling.sh 并重启容器', async () => {
  const { backend } = makeBackend({
    codex: { stdout: 'PF_TOOLING:missing\nPF_PATH:\n' },
  })
  setContainerExecBackend(backend)
  try {
    const probe = await probeContainerBinary('pf_proj_1', 'codex')
    assert.equal(probe.available, false)
    assert.equal(probe.tooling_mounted, false)
    assert.match(probe.message, /容器内未找到 codex/)
    assert.match(probe.message, /setup-tooling\.sh/)
    assert.match(probe.message, /重启项目容器/)
  } finally {
    setContainerExecBackend(null)
  }
})

test('probeContainerBinary：/opt/pf-tools 已挂载但缺 wrapper → 提示重新补工具链', async () => {
  const { backend } = makeBackend({
    claude: { stdout: 'PF_TOOLING:mounted\nPF_PATH:\n' },
  })
  setContainerExecBackend(backend)
  try {
    const probe = await probeContainerBinary('pf_proj_1', 'claude')
    assert.equal(probe.available, false)
    assert.equal(probe.tooling_mounted, true)
    assert.match(probe.message, /已挂载但没有 claude wrapper/)
    assert.match(probe.message, /setup-tooling\.sh/)
  } finally {
    setContainerExecBackend(null)
  }
})

test('probeContainerBinary：二进制存在但跑不起来（musl / glibc 不兼容）→ 建议 host_workspace 或换镜像', async () => {
  const { backend } = makeBackend({
    codex: {
      stdout:
        'PF_TOOLING:mounted\nPF_PATH:/opt/pf-tools/bin/codex\n' +
        'PF_VERSION:codex: error while loading shared libraries: libstdc++.so.6: cannot open shared object file\n',
    },
  })
  setContainerExecBackend(backend)
  try {
    const probe = await probeContainerBinary('pf_proj_1', 'codex')
    assert.equal(probe.available, false, '存在但跑不起来必须判不可用')
    assert.equal(probe.path, '/opt/pf-tools/bin/codex')
    assert.match(probe.message, /ABI/)
    assert.match(probe.message, /host_workspace/)
    assert.match(probe.message, /Debian\/Ubuntu/)
  } finally {
    setContainerExecBackend(null)
  }
})

test('probeContainerBinary：解析宿主机工具链里的 CLI（标记优先，来自 /opt/pf-tools）', async () => {
  const { backend } = makeBackend({
    codex: {
      stdout: 'PF_TOOLING:mounted\nPF_PATH:/opt/pf-tools/bin/codex\nPF_VERSION:codex-cli 0.9.1\n',
    },
  })
  setContainerExecBackend(backend)
  try {
    const probe = await probeContainerBinary('pf_proj_1', 'codex')
    assert.equal(probe.available, true)
    assert.equal(probe.tooling_mounted, true)
    assert.equal(probe.path, '/opt/pf-tools/bin/codex')
    assert.equal(probe.version, 'codex-cli 0.9.1')
    assert.match(probe.message, /来自宿主机工具链/)
  } finally {
    setContainerExecBackend(null)
  }
})
