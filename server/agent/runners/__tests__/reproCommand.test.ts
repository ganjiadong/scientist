/**
 * Runner 层 · 等效复现命令（`reproCommand.ts`）
 *
 * 锁死两件事：
 * 1. **绝不泄漏密钥**：`api_key` / `sk-...` / `Bearer ...` 一律抹掉（即使来自自定义命令模板）；
 * 2. **两种执行位置格式正确**：`host_workspace` 直接给命令，`in_container` 包一层
 *    `docker exec -i -w /workspace <ref> ...`，且 Prompt 路径切成 `/workspace/...`。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { buildCliReproCommand, redactSecretPatterns } from '../reproCommand'

const PROMPT = '.pf/runs/run_1/steps/subset_coder__s2__a1__run/prompt.md'
const RESULT = '.pf/runs/run_1/steps/subset_coder__s2__a1__run/result.json'

test('host_workspace · codex：形状与真实 argv 一致，stdin 重定向到 prompt.md', () => {
  const command = buildCliReproCommand({
    kind: 'codex',
    executionTarget: 'host_workspace',
    promptPath: PROMPT,
    resultPath: RESULT,
    model: 'qwen2.5-coder-32b',
    sandbox: 'workspace_write',
  })
  assert.match(command, /^codex exec --json /)
  assert.match(command, /--sandbox workspace-write/)
  assert.match(command, /--model qwen2\.5-coder-32b/)
  assert.ok(command.endsWith(`- < ${PROMPT}`), `stdin 重定向应以 prompt 结尾：${command}`)
  assert.doesNotMatch(command, /docker exec/)
})

test('in_container · codex：包一层 docker exec，Prompt 用 /workspace 视图路径', () => {
  const command = buildCliReproCommand({
    kind: 'codex',
    executionTarget: 'in_container',
    containerRef: 'pf_proj_1',
    promptPath: PROMPT,
    resultPath: RESULT,
    model: 'qwen2.5-coder-32b',
    sandbox: 'workspace_write',
  })
  assert.match(command, /^docker exec -i -w \/workspace pf_proj_1 codex exec --json /)
  // CLI 在容器内的工作目录仍是 `/workspace`（`--cd` 由容器内进程解析）
  assert.match(command, /--cd \/workspace/)
  // `< ...` 由**宿主机** shell 解析（docker exec 透传 stdin）→ 必须是宿主工作区相对路径
  assert.ok(command.endsWith(`- < ${PROMPT}`), `stdin 重定向应为宿主相对路径：${command}`)
  assert.ok(
    !command.includes(`< /workspace/${PROMPT}`),
    `容器内路径不能出现在宿主机重定向里：${command}`,
  )
})

test('只读角色：claude_code 用 --allowedTools 而不是 bypassPermissions', () => {
  const readOnly = buildCliReproCommand({
    kind: 'claude_code',
    executionTarget: 'host_workspace',
    promptPath: PROMPT,
    sandbox: 'read_only',
  })
  assert.match(readOnly, /^claude -p --output-format stream-json --verbose/)
  assert.match(readOnly, /--allowedTools/)
  assert.doesNotMatch(readOnly, /bypassPermissions/)

  const writable = buildCliReproCommand({
    kind: 'claude_code',
    executionTarget: 'host_workspace',
    promptPath: PROMPT,
    sandbox: 'workspace_write',
  })
  assert.match(writable, /--permission-mode bypassPermissions/)
})

test('custom_cli：命令模板占位符按执行位置渲染（含 output_file）', () => {
  const host = buildCliReproCommand({
    kind: 'custom_cli',
    executionTarget: 'host_workspace',
    promptPath: PROMPT,
    resultPath: RESULT,
    commandTemplate: 'my-agent --prompt {{prompt_file}} --out {{output_file}}',
    model: 'local-model',
  })
  assert.equal(host, `my-agent --prompt ${PROMPT} --out ${RESULT}`)

  const container = buildCliReproCommand({
    kind: 'custom_cli',
    executionTarget: 'in_container',
    containerRef: 'pf_proj_1',
    promptPath: PROMPT,
    resultPath: RESULT,
    commandTemplate: 'my-agent --prompt {{prompt_file}} --out {{output_file}}',
  })
  assert.match(container, /^docker exec -i -w \/workspace pf_proj_1 sh -lc /)
  assert.ok(container.includes(`/workspace/${PROMPT}`))
  assert.ok(container.includes(`/workspace/${RESULT}`))

  // 没配模板：不编造命令，只给出明确提示
  const missing = buildCliReproCommand({
    kind: 'custom_cli',
    executionTarget: 'host_workspace',
    promptPath: PROMPT,
  })
  assert.match(missing, /command_template/)
})

test('vendor（deepseek / antigravity）：in_container 仍用容器内 /workspace 路径作为 argv', () => {
  for (const kind of ['deepseek_harness', 'antigravity'] as const) {
    const command = buildCliReproCommand({
      kind,
      executionTarget: 'in_container',
      containerRef: 'pf_proj_1',
      promptPath: PROMPT,
      resultPath: RESULT,
      model: 'deepseek-chat',
    })
    assert.match(command, /^docker exec -i -w \/workspace pf_proj_1 /, command)
    // 这些路径是**交给容器内进程**的 argv，必须是 /workspace 视图
    assert.ok(command.includes(`/workspace/${PROMPT}`), command)
    assert.ok(command.includes(`/workspace/${RESULT}`), command)
    // 它们读 --prompt-file，不需要宿主机 shell 重定向
    assert.ok(!command.includes(' < '), command)
  }
})

test('严格脱敏：api_key 与形似密钥的片段绝不出现', () => {
  const apiKey = 'sk-live-SECRET-1234567890'
  const command = buildCliReproCommand({
    kind: 'custom_cli',
    executionTarget: 'in_container',
    containerRef: 'pf_proj_1',
    promptPath: PROMPT,
    // 模拟"用户在模板里把密钥写死了"的最坏情况
    commandTemplate: `my-agent --token ${apiKey} --key ${apiKey} --prompt {{prompt_file}}`,
    secrets: [apiKey],
  })
  assert.ok(!command.includes(apiKey), `命令里不得出现 api_key：${command}`)
  assert.match(command, /\[redacted\]/)

  // 即使调用方漏传 secrets，也要靠"形似密钥"正则兜住
  const leakedByTemplate = buildCliReproCommand({
    kind: 'custom_cli',
    executionTarget: 'host_workspace',
    promptPath: PROMPT,
    commandTemplate: 'my-agent --token sk-live-abcdefghijkl --prompt {{prompt_file}}',
  })
  assert.ok(!leakedByTemplate.includes('sk-live-abcdefghijkl'), leakedByTemplate)

  assert.equal(
    redactSecretPatterns('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig'),
    'Authorization: Bearer [redacted]',
  )
  assert.equal(redactSecretPatterns('OPENAI_API_KEY=sk-proj-1234567890'), 'OPENAI_API_KEY=[redacted]')
  // 正常文本不受影响
  assert.equal(redactSecretPatterns('codex exec - < .pf/runs/a/prompt.md'), 'codex exec - < .pf/runs/a/prompt.md')
})

test('容器引用缺失时用占位符而不是伪造容器名', () => {
  const command = buildCliReproCommand({
    kind: 'codex',
    executionTarget: 'in_container',
    promptPath: PROMPT,
  })
  assert.match(command, /docker exec -i -w \/workspace <container> /)
})
