/**
 * Runner 层 · 宿主机统一工具链（`server/agent/runners/tooling.ts`）
 *
 * 锁死的语义：
 * 1. 工具链根目录：`PAPER_FACTORY_TOOLING_DIR` 优先，缺省 `<APP_ROOT>/.tooling`；
 * 2. 容器内固定挂载点 `/opt/pf-tools`，wrapper 目录 `/opt/pf-tools/bin`，
 *    便携版 Node 在 `/opt/pf-tools/node/bin`；
 * 3. 容器 PATH **追加**这两个目录（保留镜像自带 conda / venv 的优先级，
 *    绝不写成「覆盖」的固定 PATH 列表）；
 * 4. 项目 1:1 容器启动参数里出现 `-v <toolingDir>:/opt/pf-tools:ro`，
 *    且 `PAPER_FACTORY_TOOLING_DIR=/opt/pf-tools` 注入到容器默认环境。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  CONTAINER_TOOLING_BIN,
  CONTAINER_TOOLING_MOUNT,
  CONTAINER_TOOLING_NODE_BIN,
  CONTAINER_TOOLING_PATH_APPEND,
  MANAGED_TOOLING_BINARIES,
  REQUIRED_TOOLING_BINARIES,
  SETUP_TOOLING_COMMAND,
  buildContainerPathAppend,
  buildToolingMountArg,
  containerToolingEnv,
  defaultToolingDir,
  inspectHostTooling,
  resolveHostToolingDir,
} from '../tooling'
import { buildContainerRunArgs, resolveToolingMountArg } from '../../../dockerRuntime'

function makeTempDir(prefix = 'pf-tooling-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

/** 造一个「已就绪」的工具链目录（node 运行时 + 三个 wrapper） */
function seedTooling(dir: string, binaries: string[] = ['claude', 'codex', 'dsh']): void {
  fs.mkdirSync(path.join(dir, 'bin'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'node', 'bin'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'node', 'bin', 'node'), '#!/bin/sh\n', 'utf8')
  for (const binary of binaries) {
    const wrapper = path.join(dir, 'bin', binary)
    fs.writeFileSync(wrapper, '#!/bin/sh\nexit 0\n', 'utf8')
    fs.chmodSync(wrapper, 0o755)
  }
}

test('tooling: 容器内固定挂载点常量（写死，wrapper 里也用同一串）', () => {
  assert.equal(CONTAINER_TOOLING_MOUNT, '/opt/pf-tools')
  assert.equal(CONTAINER_TOOLING_BIN, '/opt/pf-tools/bin')
  assert.equal(CONTAINER_TOOLING_NODE_BIN, '/opt/pf-tools/node/bin')
  assert.equal(CONTAINER_TOOLING_PATH_APPEND, '/opt/pf-tools/bin:/opt/pf-tools/node/bin')
  assert.equal(SETUP_TOOLING_COMMAND, './scripts/setup-tooling.sh')
})

test('tooling: 宿主机工具链目录解析（PAPER_FACTORY_TOOLING_DIR 优先，缺省 <APP_ROOT>/.tooling）', () => {
  const appRoot = makeTempDir('pf-app-root-')
  try {
    assert.equal(resolveHostToolingDir({ PAPER_FACTORY_APP_ROOT: appRoot }), path.join(appRoot, '.tooling'))
    assert.equal(defaultToolingDir({ PAPER_FACTORY_APP_ROOT: appRoot }), path.join(appRoot, '.tooling'))
    // 相对路径按应用根解析
    assert.equal(
      resolveHostToolingDir({ PAPER_FACTORY_APP_ROOT: appRoot, PAPER_FACTORY_TOOLING_DIR: 'vendor/tools' }),
      path.join(appRoot, 'vendor', 'tools'),
    )
    // 绝对路径原样用
    const abs = path.join(os.tmpdir(), 'pf-abs-tooling')
    assert.equal(
      resolveHostToolingDir({ PAPER_FACTORY_APP_ROOT: appRoot, PAPER_FACTORY_TOOLING_DIR: abs }),
      path.resolve(abs),
    )
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true })
  }
})

test('tooling: 受管工具顺序与必需项（claude 必需，codex / dsh 可选）', () => {
  assert.deepEqual([...MANAGED_TOOLING_BINARIES], ['claude', 'codex', 'dsh'])
  assert.deepEqual([...REQUIRED_TOOLING_BINARIES], ['claude'])
})

test('tooling: inspectHostTooling —— 未初始化时 ready:false 并给出 setup-tooling.sh 指引', () => {
  const tooling = makeTempDir()
  try {
    const status = inspectHostTooling({ PAPER_FACTORY_TOOLING_DIR: tooling })
    assert.equal(status.tooling_dir, tooling)
    assert.equal(status.bin_dir, path.join(tooling, 'bin'))
    assert.equal(status.mounted, false)
    assert.equal(status.node_available, false)
    assert.equal(status.ready, false)
    assert.deepEqual(status.missing, ['claude', 'codex', 'dsh'])
    assert.equal(status.container_mount, CONTAINER_TOOLING_MOUNT)
    assert.match(status.message, /setup-tooling\.sh/)
    assert.match(status.message, /重建\/重启项目容器/)
    for (const item of status.binaries) {
      assert.equal(item.available, false)
      assert.equal(item.path, null)
    }
    assert.equal(status.binaries.find((item) => item.name === 'claude')?.required, true)
    assert.equal(status.binaries.find((item) => item.name === 'codex')?.required, false)
    assert.equal(status.binaries.find((item) => item.name === 'dsh')?.required, false)
  } finally {
    fs.rmSync(tooling, { recursive: true, force: true })
  }
})

test('tooling: inspectHostTooling —— 仅 node + claude 即 ready（codex / dsh 可选，缺失不告警）', () => {
  const tooling = makeTempDir()
  try {
    seedTooling(tooling, ['claude'])
    const status = inspectHostTooling({ PAPER_FACTORY_TOOLING_DIR: tooling })
    assert.equal(status.mounted, true)
    assert.equal(status.node_available, true)
    assert.equal(status.ready, true, 'claude + node 就绪即可用；不能因未装 codex / dsh 而 false')
    assert.deepEqual(status.missing, ['codex', 'dsh'])
    assert.equal(status.binaries.find((item) => item.name === 'claude')?.required, true)
    assert.equal(status.binaries.find((item) => item.name === 'codex')?.required, false)
    assert.equal(status.binaries.find((item) => item.name === 'dsh')?.required, false)
    assert.match(status.message, /宿主机工具链就绪/)
    assert.match(status.message, /默认引擎 claude 可用/)
    assert.match(status.message, /可选工具 codex \/ dsh/)
    assert.match(status.message, /setup-tooling\.sh all/)
  } finally {
    fs.rmSync(tooling, { recursive: true, force: true })
  }
})

test('tooling: inspectHostTooling —— 已初始化时逐项报告 claude / codex / dsh 与 node 状态', () => {
  const tooling = makeTempDir()
  try {
    seedTooling(tooling, ['claude', 'codex'])
    const partial = inspectHostTooling({ PAPER_FACTORY_TOOLING_DIR: tooling })
    assert.equal(partial.mounted, true)
    assert.equal(partial.node_available, true)
    assert.equal(partial.ready, true, 'claude 已就绪；dsh 属可选，不应让 ready 变 false')
    assert.deepEqual(partial.missing, ['dsh'])
    assert.equal(partial.binaries.find((item) => item.name === 'codex')?.available, true)
    assert.equal(
      partial.binaries.find((item) => item.name === 'codex')?.path,
      path.join(tooling, 'bin', 'codex'),
    )
    assert.match(partial.message, /可选工具 dsh/)

    seedTooling(tooling)
    const ready = inspectHostTooling({ PAPER_FACTORY_TOOLING_DIR: tooling })
    assert.equal(ready.ready, true)
    assert.deepEqual(ready.missing, [])
    assert.match(ready.message, /宿主机工具链就绪/)
    assert.match(ready.message, /\/opt\/pf-tools:ro/)
  } finally {
    fs.rmSync(tooling, { recursive: true, force: true })
  }
})

test('tooling: 只读挂载参数 + 容器环境变量（`-v <dir>:/opt/pf-tools:ro`）', () => {
  const tooling = makeTempDir()
  try {
    seedTooling(tooling)
    assert.equal(buildToolingMountArg(tooling), `${tooling}:${CONTAINER_TOOLING_MOUNT}:ro`)
    assert.deepEqual(containerToolingEnv(), { PAPER_FACTORY_TOOLING_DIR: '/opt/pf-tools' })

    const present = resolveToolingMountArg({ PAPER_FACTORY_TOOLING_DIR: tooling })
    assert.equal(present.exists, true)
    assert.equal(present.binReady, true)
    assert.equal(present.mountArg, `${tooling}:${CONTAINER_TOOLING_MOUNT}:ro`)

    const missing = resolveToolingMountArg({
      PAPER_FACTORY_TOOLING_DIR: path.join(tooling, 'does-not-exist'),
    })
    assert.equal(missing.exists, false)
    assert.equal(missing.mountArg, null, '目录不存在就不挂载（保持旧行为）')
  } finally {
    fs.rmSync(tooling, { recursive: true, force: true })
  }
})

test('tooling: 容器 PATH 追加（不覆盖，已包含时不重复追加）', () => {
  assert.equal(buildContainerPathAppend(null), CONTAINER_TOOLING_PATH_APPEND)
  assert.equal(
    buildContainerPathAppend('/opt/conda/bin:/usr/local/bin'),
    `/opt/conda/bin:/usr/local/bin:${CONTAINER_TOOLING_PATH_APPEND}`,
    'conda / venv 必须留在前面（优先级更高）',
  )
  assert.equal(
    buildContainerPathAppend(`/opt/conda/bin:${CONTAINER_TOOLING_PATH_APPEND}:`),
    `/opt/conda/bin:${CONTAINER_TOOLING_PATH_APPEND}`,
    '已包含则不重复追加',
  )
})

test('dockerRuntime: docker run 参数带工具链只读挂载，且不破坏既有 workspace / share 挂载', () => {
  const workspace = makeTempDir('pf-ws-')
  const shared = makeTempDir('pf-share-')
  const tooling = makeTempDir('pf-tooling-run-')
  try {
    seedTooling(tooling)
    const mountArg = resolveToolingMountArg({ PAPER_FACTORY_TOOLING_DIR: tooling }).mountArg
    assert.ok(mountArg)

    const args = buildContainerRunArgs({
      containerName: 'pf_proj_1',
      image: 'pytorch/pytorch:2.4.0-cuda12.1-cudnn9-runtime',
      defaultCwd: '/workspace',
      workspaceHostPath: workspace,
      sharedHostPath: shared,
      shareMode: 'ro',
      securityFlags: ['--init'],
      dnsArgs: [],
      shmSize: '8g',
      memLimit: null,
      gpuIds: ['0'],
      env: { ...containerToolingEnv(), PAPER_FACTORY_SHARE_MODE: 'ro' },
      toolingMountArg: mountArg,
      sessionId: 'sess_1',
      projectId: 'proj_1',
    })

    // 工具链：只读挂载到固定挂载点
    const vIndexes = args.map((token, index) => (token === '-v' ? index : -1)).filter((i) => i >= 0)
    const volumes = vIndexes.map((index) => args[index + 1])
    assert.ok(
      volumes.includes(`${path.resolve(tooling)}:${CONTAINER_TOOLING_MOUNT}:ro`),
      `缺少工具链只读挂载，实际 volumes=${JSON.stringify(volumes)}`,
    )
    assert.ok(volumes.some((item) => String(item).endsWith(':/workspace:rw')), '工作区挂载不能丢')
    assert.ok(volumes.some((item) => String(item).endsWith(':/share:ro')), '共享目录挂载不能丢')

    // 容器环境变量：工具链指向固定挂载点
    assert.ok(args.includes('PAPER_FACTORY_TOOLING_DIR=/opt/pf-tools'))
    // 镜像最后启动（参数顺序不变）
    assert.equal(args[args.length - 4], 'pytorch/pytorch:2.4.0-cuda12.1-cudnn9-runtime')

    // 工具链不存在 → 不挂载（不产生空的 /opt/pf-tools）
    const noTooling = buildContainerRunArgs({
      containerName: 'pf_proj_2',
      image: 'python:3.11-slim',
      defaultCwd: '/workspace',
      workspaceHostPath: workspace,
      sharedHostPath: shared,
      shareMode: 'ro',
      env: containerToolingEnv(),
      toolingMountArg: null,
      sessionId: 'sess_2',
      projectId: 'proj_2',
    })
    assert.equal(
      noTooling.some((token) => String(token).includes(`:${CONTAINER_TOOLING_MOUNT}:ro`)),
      false,
    )
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true })
    fs.rmSync(shared, { recursive: true, force: true })
    fs.rmSync(tooling, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Phase 1 审查修复（setup-tooling.sh 脚本契约）
// ---------------------------------------------------------------------------

/** 读脚本源码（相对仓库根；测试从 server/agent/runners/__tests__ 出发） */
function setupToolingScript(): string {
  const repoRoot = path.resolve(import.meta.dirname, '..', '..', '..', '..')
  return fs.readFileSync(path.join(repoRoot, 'scripts', 'setup-tooling.sh'), 'utf8')
}

test('setup-tooling.sh: --use-host-node 拷贝真实二进制（不再用宿主机绝对路径软链）', () => {
  const script = setupToolingScript()
  // 软链在容器里会断链：必须是实打实的拷贝，且用 -L 解引用
  assert.match(script, /cp -fL "\$\{HOST_NODE\}" "\$\{NODE_DIR\}\/bin\/node"/)
  assert.match(script, /readlink -f/)
  assert.equal(/ln -sf "\$\{HOST_NODE\}"/.test(script), false, '不得再用软链指向宿主机 node')
  // 宿主机 / 容器 glibc 差异要给出提示（别让用户默默踩坑）
  assert.match(script, /glibc/)
})

test('setup-tooling.sh: npm wrapper 先判 shebang，ELF 入口直接 exec（不硬塞 node）', () => {
  const script = setupToolingScript()
  assert.match(script, /FIRST_TWO=/)
  assert.match(script, /head -c 2/)
  assert.match(script, /" = "#!"/, 'shebang 判定：只有 #! 文本脚本才用 node 执行')
  assert.match(script, /exec .*NODE.*ENTRY/, 'shebang 脚本：node 执行入口')
  assert.match(script, /exec .*ENTRY.*@/, 'ELF 入口：直接 exec 二进制')
})

test('setup-tooling.sh: 无参数默认只装 claude，codex / dsh / all 仍可显式增量安装', () => {
  const script = setupToolingScript()
  assert.match(script, /TARGETS=\(claude\)/, '无参数默认 TARGETS 必须是 (claude)')
  assert.match(script, /all\) TARGETS=\(codex claude dsh\)/, 'all 仍应准备三个 CLI')
  assert.match(script, /codex\|claude\|dsh\) TARGETS\+=/, '显式 codex / claude / dsh 参数要保留')
  assert.match(script, /默认只装 claude/, 'usage / 顶部注释需说明默认只装 claude')
})
