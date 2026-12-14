/** R6（§5.1）：/share 只读（容器挂载 ro + HF 缓存迁到 /workspace/.cache） */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  SHARE_MODE_ENV,
  WORKSPACE_CACHE_ENV,
  buildDnsArgs,
  buildSecurityFlagsList,
  buildShareMountArg,
  resolveShareMode,
} from '../../dockerRuntime'

const dockerRuntimeSource = fs.readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'dockerRuntime.ts'),
  'utf-8',
)

test('shareRo: PAPER_FACTORY_SHARE_MODE 默认 ro，显式 rw 才放宽', () => {
  assert.equal(resolveShareMode({}), 'ro')
  assert.equal(resolveShareMode({ [SHARE_MODE_ENV]: '' }), 'ro')
  assert.equal(resolveShareMode({ [SHARE_MODE_ENV]: 'RO' }), 'ro')
  assert.equal(resolveShareMode({ [SHARE_MODE_ENV]: 'rw' }), 'rw')
})

test('shareRo: 挂载参数是 <host>:/share:ro（不再出现 /share:rw 硬编码）', () => {
  assert.equal(buildShareMountArg('/data/share', 'ro'), '/data/share:/share:ro')
  assert.equal(buildShareMountArg('/data/share', 'rw'), '/data/share:/share:rw')
  // 容器启动不再写死 rw：只有 buildShareMountArg 一处决定模式
  assert.equal(dockerRuntimeSource.includes(':/share:rw`'), false)
  assert.equal(
    dockerRuntimeSource.includes('buildShareMountArg(absShared, input.shareMode)'),
    true,
    '容器启动参数里仍由 buildShareMountArg 单点决定 ro/rw',
  )
})

test('shareRo: 只读档下 HF 缓存迁到 /workspace/.cache（否则下载会失败）', () => {
  assert.equal(WORKSPACE_CACHE_ENV.HF_HOME, '/workspace/.cache/huggingface')
  assert.equal(WORKSPACE_CACHE_ENV.TORCH_HOME, '/workspace/.cache/torch')
  assert.equal(dockerRuntimeSource.includes('WORKSPACE_CACHE_ENV'), true)
})

test('shareRo: 容器安全 flag 基线未被放松', () => {
  const flags = buildSecurityFlagsList()
  assert.ok(flags.includes('--init'))
  assert.ok(flags.includes('--cap-drop=ALL'))
  assert.ok(flags.includes('--security-opt=no-new-privileges:true'))
  assert.ok(flags.some((flag) => flag.startsWith('--pids-limit=')))
})

test('shareRo: --dns 只说白名单解析器；读不到网关时不动 Docker 默认 DNS', () => {
  assert.deepEqual(buildDnsArgs({ enabled: true, gateway: '172.18.0.1' }), ['--dns', '172.18.0.1'])
  assert.deepEqual(buildDnsArgs({ enabled: true, gateway: null }), [])
  assert.deepEqual(buildDnsArgs({ enabled: false, gateway: '172.18.0.1' }), [])
  assert.deepEqual(buildDnsArgs({ enabled: true, gateway: 'not-an-ip' }), [])
  assert.equal(dockerRuntimeSource.includes('docker network inspect'), true)
})
