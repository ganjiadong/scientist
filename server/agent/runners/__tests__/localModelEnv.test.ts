/**
 * Runner 层 · 本地模型环境注入
 *
 * 覆盖：
 * - Codex 临时 `CODEX_HOME/config.toml` 的生成与清理（跑完即删，绝不动宿主 `~/.codex`）；
 * - 本地 OpenAI 兼容端点（vLLM / Ollama / LM Studio）自动 `wire_api = "chat"`；
 * - Claude Code 的 `ANTHROPIC_*` 注入；
 * - Custom CLI 的 `PF_LLM_* / OPENAI_* / ANTHROPIC_*` 注入；
 * - 空 key 兜底（占位 token）+ api_key 永不明文外泄。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  buildClaudeLocalModelEnv,
  buildCodexLocalModelEnv,
  buildCustomCliLocalModelEnv,
  codexConfigToml,
  composeRunnerEnv,
  createRunnerLocalModelEnv,
  describeRunnerEnv,
  isLocalEndpoint,
  LOCAL_PLACEHOLDER_API_KEY,
  redactSecret,
  scrubSecrets,
} from '../localModelEnv'

const LOCAL_CFG = {
  provider: 'openai',
  base_url: 'http://127.0.0.1:8000/v1',
  api_key: '',
  model: 'qwen2.5-coder-32b-instruct',
}

const SECRET = 'sk-live-super-secret-value'

function tmpRoot(): { dir: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-runner-env-'))
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) }
}

function readHostCodexConfig(): string | null {
  const file = path.join(os.homedir(), '.codex', 'config.toml')
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null
}

test('localModelEnv: 本地端点识别（vLLM / Ollama / LM Studio）', () => {
  assert.equal(isLocalEndpoint('http://127.0.0.1:8000/v1'), true)
  assert.equal(isLocalEndpoint('http://localhost:11434/v1'), true)
  assert.equal(isLocalEndpoint('http://host.docker.internal:1234/v1'), true)
  assert.equal(isLocalEndpoint('https://api.openai.com/v1'), false)
  assert.equal(isLocalEndpoint(''), false)
})

test('localModelEnv: Codex config.toml 生成本地 provider（wire_api=chat），官方端点走 responses', () => {
  const local = codexConfigToml({ cfg: LOCAL_CFG })
  assert.match(local, /model = "qwen2\.5-coder-32b-instruct"/)
  assert.match(local, /model_provider = "pf_endpoint"/)
  assert.match(local, /\[model_providers\.pf_endpoint\]/)
  assert.match(local, /base_url = "http:\/\/127\.0\.0\.1:8000\/v1"/)
  assert.match(local, /wire_api = "chat"/)
  assert.match(local, /env_key = "OPENAI_API_KEY"/)
  assert.match(local, /不会写入宿主 ~\/\.codex/)

  const official = codexConfigToml({
    cfg: { provider: 'openai', base_url: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  })
  assert.match(official, /wire_api = "responses"/)
})

test('localModelEnv: Codex 生成临时 CODEX_HOME + config.toml，cleanup 后目录消失且宿主 ~/.codex 不变', async () => {
  const root = tmpRoot()
  const hostBefore = readHostCodexConfig()
  try {
    const env = await createRunnerLocalModelEnv({ kind: 'codex', cfg: LOCAL_CFG, tempRoot: root.dir })
    const codexHome = env.env.CODEX_HOME
    assert.ok(codexHome.startsWith(root.dir), 'CODEX_HOME 必须是本次步骤的临时目录')
    const configPath = path.join(codexHome, 'config.toml')
    assert.ok(fs.existsSync(configPath), 'config.toml 必须落在临时 CODEX_HOME 里')
    assert.match(fs.readFileSync(configPath, 'utf8'), /qwen2\.5-coder-32b-instruct/)

    // 空 key → 占位值（否则 CLI 拒绝启动），且摘要里标明来源
    assert.equal(env.env.OPENAI_API_KEY, LOCAL_PLACEHOLDER_API_KEY)
    assert.equal(env.summary.key_source, 'placeholder')
    assert.equal(env.summary.local_endpoint, true)
    assert.ok(env.summary.injected.includes('CODEX_HOME'))

    await env.cleanup()
    assert.equal(fs.existsSync(codexHome), false, 'cleanup 必须删掉临时 CODEX_HOME')
    assert.equal(readHostCodexConfig(), hostBefore, '宿主 ~/.codex/config.toml 必须一个字节都没变')
  } finally {
    root.cleanup()
  }
})

test('localModelEnv: 有 api_key 时注入真实值，但摘要/日志永不明文', () => {
  const built = buildCodexLocalModelEnv({ cfg: { ...LOCAL_CFG, api_key: SECRET } })
  try {
    assert.equal(built.env.OPENAI_API_KEY, SECRET)
    assert.equal(built.keySource, 'endpoint')

    const described = describeRunnerEnv(built.env)
    const keyEntry = described.find((item) => item.key === 'OPENAI_API_KEY')
    assert.ok(keyEntry)
    assert.equal(keyEntry!.value.includes(SECRET), false, '日志摘要不能出现明文 key')
    assert.match(keyEntry!.value, /^\*\*\*/)

    assert.equal(redactSecret(SECRET).includes(SECRET), false)
    assert.equal(redactSecret(''), '(empty)')
    assert.equal(scrubSecrets(`failed with ${SECRET} oops`, [SECRET]).includes(SECRET), false)
  } finally {
    fs.rmSync(built.tempDir, { recursive: true, force: true })
  }
})

test('localModelEnv: Claude Code 注入 ANTHROPIC_BASE_URL / AUTH_TOKEN / MODEL（空 key 兜底）', async () => {
  const env = await createRunnerLocalModelEnv({
    kind: 'claude_code',
    cfg: { provider: 'anthropic', base_url: 'http://127.0.0.1:4000', api_key: '', model: 'local-claude' },
  })
  assert.equal(env.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:4000')
  assert.equal(env.env.ANTHROPIC_AUTH_TOKEN, LOCAL_PLACEHOLDER_API_KEY)
  assert.equal(env.env.ANTHROPIC_MODEL, 'local-claude')
  assert.equal(env.env.IS_SANDBOX, '1', 'root 容器需要显式沙箱标记才能用 bypassPermissions')
  assert.equal(env.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, '1', '内网 GPU 主机应关闭遥测/更新检查')
  assert.equal(env.summary.key_source, 'placeholder')
  assert.equal(env.tempDir, null, 'Claude Code 不需要临时配置目录')

  const direct = buildClaudeLocalModelEnv({ ...LOCAL_CFG, api_key: SECRET })
  assert.equal(direct.env.ANTHROPIC_AUTH_TOKEN, SECRET)
  assert.equal(direct.env.ANTHROPIC_BASE_URL, LOCAL_CFG.base_url)
  assert.equal(direct.env.IS_SANDBOX, '1')
  assert.equal(direct.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, '1')
  assert.equal(direct.keySource, 'endpoint')
})

test('localModelEnv: Custom CLI 注入 PF_LLM_* 与 OpenAI/Anthropic 兼容变量', async () => {
  const env = await createRunnerLocalModelEnv({
    kind: 'custom_cli',
    cfg: { provider: 'openai', base_url: 'http://127.0.0.1:1234/v1', api_key: '', model: 'lmstudio-model' },
  })
  assert.equal(env.env.PF_LLM_BASE_URL, 'http://127.0.0.1:1234/v1')
  assert.equal(env.env.PF_LLM_API_KEY, LOCAL_PLACEHOLDER_API_KEY)
  assert.equal(env.env.PF_LLM_MODEL, 'lmstudio-model')
  assert.equal(env.env.PF_LLM_PROVIDER, 'openai')
  assert.equal(env.env.OPENAI_BASE_URL, 'http://127.0.0.1:1234/v1')
  assert.equal(env.env.OPENAI_API_KEY, LOCAL_PLACEHOLDER_API_KEY)
  assert.equal(env.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:1234/v1')
  assert.equal(env.env.ANTHROPIC_AUTH_TOKEN, LOCAL_PLACEHOLDER_API_KEY)

  const direct = buildCustomCliLocalModelEnv({ ...LOCAL_CFG, api_key: SECRET })
  assert.equal(direct.env.PF_LLM_API_KEY, SECRET)
  assert.equal(describeRunnerEnv(direct.env).every((item) => !item.value.includes(SECRET)), true)
})

test('localModelEnv: dsh 注入 DEEPSEEK_* + OPENAI_* + PF_LLM_*；composeRunnerEnv 优先级 = overrides 最高', async () => {
  const env = await createRunnerLocalModelEnv({ kind: 'dsh', cfg: LOCAL_CFG })
  assert.equal(env.env.DEEPSEEK_BASE_URL, LOCAL_CFG.base_url)
  assert.equal(env.env.OPENAI_API_KEY, env.env.DEEPSEEK_API_KEY)
  assert.equal(env.env.PF_LLM_MODEL, LOCAL_CFG.model)
  assert.deepEqual(env.summary.injected, Object.keys(env.env).sort())
  assert.equal(env.tempDir, null, 'dsh 不需要临时 CODEX_HOME')
  await env.cleanup()

  const composed = composeRunnerEnv(
    { PATH: '/bin', PF_LLM_MODEL: 'host-model' },
    { PF_LLM_MODEL: 'step-model' },
    { PF_LLM_MODEL: 'override-model' },
  )
  assert.equal(composed.PF_LLM_MODEL, 'override-model')
  assert.equal(composed.PATH, '/bin')
  const noOverride = composeRunnerEnv({ PF_LLM_MODEL: 'host-model' }, { PF_LLM_MODEL: 'step-model' })
  assert.equal(noOverride.PF_LLM_MODEL, 'step-model')
})
