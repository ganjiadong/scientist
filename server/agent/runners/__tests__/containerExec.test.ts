/**
 * Runner 层 · `in_container` 执行与本地模型地址重写（离线，无需真实 Docker）
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  buildContainerShellArgv,
  buildDockerExecArgs,
  rewriteBaseUrlForContainer,
  runCliProcess,
  setContainerExecBackend,
  stepTempDir,
  toContainerWorkspacePath,
  type ContainerExecBackend,
  type ContainerExecRequest,
} from '../containerExec'

interface FakeCall {
  ref: string
  cwd?: string
  env?: Record<string, string>
  argv: string[]
  stdin?: string
}

/** 假容器后端：只记录调用，按预设返回 */
function makeFakeBackend(options: { running: boolean }): {
  backend: ContainerExecBackend
  calls: FakeCall[]
} {
  const calls: FakeCall[] = []
  return {
    calls,
    backend: {
      async isRunning() {
        return options.running
      },
      async exec(request: ContainerExecRequest) {
        calls.push({
          ref: request.ref,
          ...(request.cwd ? { cwd: request.cwd } : {}),
          ...(request.env ? { env: request.env } : {}),
          argv: request.argv,
          ...(request.stdin !== undefined ? { stdin: request.stdin } : {}),
        })
        return {
          ok: true,
          exit_code: 0,
          signal: null,
          stdout: '{"summary":"容器内跑完了"}',
          stderr: '',
          timed_out: false,
          aborted: false,
          duration_ms: 5,
        }
      },
    },
  }
}

test('containerExec: 本地模型地址重写（回环 → host.docker.internal，局域网/公网不改）', () => {
  assert.equal(
    rewriteBaseUrlForContainer('http://localhost:8000/v1'),
    'http://host.docker.internal:8000/v1',
  )
  assert.equal(
    rewriteBaseUrlForContainer('http://127.0.0.1:11434/v1'),
    'http://host.docker.internal:11434/v1',
  )
  assert.equal(
    rewriteBaseUrlForContainer('http://0.0.0.0:1234/v1'),
    'http://host.docker.internal:1234/v1',
  )
  assert.equal(
    rewriteBaseUrlForContainer('http://[::1]:8000/v1'),
    'http://host.docker.internal:8000/v1',
  )
  // 局域网 / 公网 IP 保持原样（容器能直连）
  assert.equal(rewriteBaseUrlForContainer('http://10.0.0.5:8000/v1'), 'http://10.0.0.5:8000/v1')
  assert.equal(rewriteBaseUrlForContainer('https://192.168.1.20/v1'), 'https://192.168.1.20/v1')
  assert.equal(rewriteBaseUrlForContainer('https://api.openai.com/v1'), 'https://api.openai.com/v1')
  assert.equal(rewriteBaseUrlForContainer(''), '')
})

test('containerExec: docker exec 参数拼装（-i -w /workspace -e ... <ref> <argv>）', () => {
  // `tooling_path: false` = 关掉工具链 PATH 包装，直接看裸 argv
  const args = buildDockerExecArgs({
    ref: 'pf_proj_1',
    env: { ANTHROPIC_BASE_URL: 'http://host.docker.internal:1234', CODEX_HOME: '/workspace/.pf/tmp/s1/codex-home' },
    argv: ['codex', 'exec', '--json', '-'],
    tooling_path: false,
  })
  assert.deepEqual(args.slice(0, 4), ['exec', '-i', '-w', '/workspace'])
  assert.ok(args.includes('-e'))
  assert.ok(args.includes('ANTHROPIC_BASE_URL=http://host.docker.internal:1234'))
  assert.ok(args.includes('CODEX_HOME=/workspace/.pf/tmp/s1/codex-home'))
  assert.equal(args[args.indexOf('-w') + 1], '/workspace')
  const refIndex = args.indexOf('pf_proj_1')
  assert.ok(refIndex > 0)
  assert.deepEqual(args.slice(refIndex + 1), ['codex', 'exec', '--json', '-'])
  // 自定义 cwd
  assert.equal(buildDockerExecArgs({ ref: 'c', cwd: '/workspace/sub', argv: ['ls'] })[3], '/workspace/sub')
  // 命令模板进容器时用 sh -lc 包装
  assert.deepEqual(buildContainerShellArgv('echo hi && ls'), ['sh', '-lc', 'echo hi && ls'])
})

test('containerExec: 默认把宿主机工具链**追加**到容器 PATH（保留 conda / venv 优先级）', () => {
  const args = buildDockerExecArgs({ ref: 'pf_proj_1', argv: ['codex', 'exec', '-'] })
  const refIndex = args.indexOf('pf_proj_1')
  const tail = args.slice(refIndex + 1)
  // 普通 argv → 包一层 `sh -c '<export PATH>; exec "$0" "$@"'`
  assert.equal(tail[0], 'sh')
  assert.equal(tail[1], '-c')
  assert.match(tail[2]!, /export PATH="\$PATH:\/opt\/pf-tools\/bin:\/opt\/pf-tools\/node\/bin"/)
  assert.match(tail[2]!, /exec "\$0" "\$@"/)
  assert.deepEqual(tail.slice(3), ['codex', 'exec', '-'])
  // 追加而不是覆盖：字符串里必须是 `$PATH:` 前缀（不是写死的 PATH 列表）
  assert.equal(tail[2]!.includes('PATH="/opt/pf-tools'), false)

  // sh -lc 的脚本（custom_cli / 探测）→ export 直接前置进同一个脚本，不套第二层 shell
  const shellArgs = buildDockerExecArgs({ ref: 'pf_proj_1', argv: buildContainerShellArgv('echo hi') })
  const shellTail = shellArgs.slice(shellArgs.indexOf('pf_proj_1') + 1)
  assert.deepEqual(shellTail.slice(0, 2), ['sh', '-lc'])
  assert.match(shellTail[2]!, /^export PATH="\$PATH:\/opt\/pf-tools\/bin:\/opt\/pf-tools\/node\/bin"; echo hi$/)
})

test('containerExec: 宿主工作区路径 → 容器 /workspace 路径', () => {
  assert.equal(
    toContainerWorkspacePath('/data/tasks/proj_1', '/data/tasks/proj_1/.pf/runs/r1/prompt.md'),
    '/workspace/.pf/runs/r1/prompt.md',
  )
  // Windows 宿主路径（反斜杠）也要正确映射
  assert.equal(
    toContainerWorkspacePath('C:\\workspace\\task', 'C:\\workspace\\task\\.pf\\runs\\r1\\result.json'),
    '/workspace/.pf/runs/r1/result.json',
  )
  // 不在工作区内的路径原样返回
  assert.equal(toContainerWorkspacePath('/data/tasks/p1', '/etc/hosts'), '/etc/hosts')
})

test('containerExec: runCliProcess 宿主模式直接 spawn（不经过 docker）', async () => {
  const result = await runCliProcess({
    target: 'host_workspace',
    hostArgv: [process.execPath, '-e', 'process.stdout.write("host-ok")'],
    containerArgv: ['whatever'],
    hostCwd: process.cwd(),
  })
  assert.equal(result.ok, true)
  assert.equal(result.stdout, 'host-ok')
})

test('containerExec: 无关联容器时显式失败（绝不静默降级到宿主机）', async () => {
  const fake = makeFakeBackend({ running: true })
  setContainerExecBackend(fake.backend)
  try {
    const result = await runCliProcess({
      target: 'in_container',
      container: null,
      hostArgv: ['codex', 'exec'],
      containerArgv: ['codex', 'exec'],
      hostCwd: process.cwd(),
    })
    assert.equal(result.ok, false)
    assert.match(String(result.error), /容器/)
    assert.equal(fake.calls.length, 0, '没有容器时不允许执行任何东西')
  } finally {
    setContainerExecBackend(null)
  }
})

test('containerExec: 容器未运行 → 明确报错；运行中 → 走 docker exec 并透传 stdin/env', async () => {
  const stopped = makeFakeBackend({ running: false })
  setContainerExecBackend(stopped.backend)
  try {
    const failed = await runCliProcess({
      target: 'in_container',
      container: { ref: 'pf_proj_1' },
      hostArgv: ['codex', 'exec'],
      containerArgv: ['codex', 'exec', '-'],
      hostCwd: process.cwd(),
    })
    assert.equal(failed.ok, false)
    assert.match(String(failed.error), /未在运行/)
    assert.equal(stopped.calls.length, 0)
  } finally {
    setContainerExecBackend(null)
  }

  const running = makeFakeBackend({ running: true })
  setContainerExecBackend(running.backend)
  try {
    const ok = await runCliProcess({
      target: 'in_container',
      container: { ref: 'pf_proj_1', container_name: 'pf_proj_1' },
      hostArgv: ['/usr/local/bin/codex', 'exec'],
      containerArgv: ['codex', 'exec', '-'],
      hostCwd: process.cwd(),
      injectedEnv: { CODEX_HOME: '/workspace/.pf/tmp/s1/codex-home', OPENAI_API_KEY: 'local-no-key' },
      stdin: '# prompt',
    })
    assert.equal(ok.ok, true)
    assert.equal(running.calls.length, 1)
    const call = running.calls[0]
    assert.equal(call.ref, 'pf_proj_1')
    assert.equal(call.cwd, '/workspace')
    assert.deepEqual(call.argv, ['codex', 'exec', '-'])
    assert.equal(call.stdin, '# prompt')
    assert.equal(call.env?.CODEX_HOME, '/workspace/.pf/tmp/s1/codex-home')
  } finally {
    setContainerExecBackend(null)
  }
})

test('containerExec: 步骤临时目录落在工作区内（容器可见）', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-container-tmp-'))
  try {
    const dir = stepTempDir(root, 'subset_coder__s2__a1__run', 'codex-home')
    assert.ok(dir.hostDir.startsWith(root))
    assert.ok(fs.existsSync(dir.hostDir))
    assert.equal(dir.containerDir, '/workspace/.pf/tmp/subset_coder__s2__a1__run/codex-home')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
