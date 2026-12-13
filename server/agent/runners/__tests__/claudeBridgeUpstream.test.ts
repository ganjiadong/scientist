/**
 * Runner 层 · `in_container` + 本地 OpenAI 端点驱动 `claude_code` 时的桥接上游地址（离线）
 *
 * 回归点：`anthropicBridge` 进程运行在**宿主机**，所以它的上游必须是宿主机可达的
 * `cfg.base_url`；若误用 `ctx.effectiveBaseUrl`（容器视图的 `host.docker.internal`），
 * Linux 宿主机会解析失败或打到别的主机。容器内看到的 `ANTHROPIC_BASE_URL` 则必须
 * 仍然是 `http://host.docker.internal:<port>`。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import test from 'node:test'
import { makeFakeLlm, makeStepInput, makeTempWorkspace } from '../../__tests__/helpers'
import { claudeCodeRunner } from '../claudeCodeRunner'
import { setContainerExecBackend, type ContainerExecRequest } from '../containerExec'

/** 在工作区里找到本步骤的 `result.json`（等价于容器内写 `/workspace/...`） */
function findResultPath(workspaceRoot: string): string {
  const runsDir = path.join(workspaceRoot, '.pf', 'runs')
  const runId = fs.readdirSync(runsDir)[0]
  const stepsDir = path.join(runsDir, runId, 'steps')
  const stepKey = fs.readdirSync(stepsDir)[0]
  return path.join(stepsDir, stepKey, 'result.json')
}

test('claudeCodeRunner: in_container + 本地 OpenAI 端点 → 桥接上游仍是宿主机 127.0.0.1', async () => {
  const upstreamHosts: string[] = []
  const upstreamPaths: string[] = []
  const server = http.createServer((req, res) => {
    upstreamHosts.push(String(req.headers.host ?? ''))
    upstreamPaths.push(String(req.url ?? ''))
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const payload = JSON.stringify({
        id: 'chatcmpl-local',
        model: 'local-model',
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '好的' } }],
        usage: { prompt_tokens: 5, completion_tokens: 2 },
      })
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) })
      res.end(payload)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const upstreamPort = (server.address() as AddressInfo).port

  const temp = makeTempWorkspace()
  const containerEnvs: Array<Record<string, string>> = []
  let bridgeError: string | null = null

  setContainerExecBackend({
    async isRunning() {
      return true
    },
    async exec(request: ContainerExecRequest) {
      const env = { ...(request.env ?? {}) }
      containerEnvs.push(env)
      // 容器内的 host.docker.internal 在测试宿主上不可解析，所以从宿主侧打真实桥接端口，
      // 由桥接自己决定上游（这就验证了上游地址是否正确）。
      try {
        const port = new URL(env.ANTHROPIC_BASE_URL ?? '').port
        const response = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${env.ANTHROPIC_AUTH_TOKEN ?? ''}`,
          },
          body: JSON.stringify({
            model: 'local-model',
            max_tokens: 64,
            messages: [{ role: 'user', content: '你好' }],
          }),
        })
        await response.text()
      } catch (err) {
        bridgeError = err instanceof Error ? err.message : String(err)
      }
      const resultPath = findResultPath(temp.root)
      fs.mkdirSync(path.dirname(resultPath), { recursive: true })
      fs.writeFileSync(resultPath, JSON.stringify({ summary: '容器内用桥接跑完了' }), 'utf8')
      return {
        ok: true,
        exit_code: 0,
        signal: null,
        stdout: '',
        stderr: '',
        timed_out: false,
        aborted: false,
        duration_ms: 3,
      }
    },
  })

  try {
    const llm = makeFakeLlm([{ text: 'should-not-be-called' }])
    const input = makeStepInput(temp, llm, {
      run: {
        run_id: 'run_test',
        project_id: 'proj_test',
        session_id: 'sess_test',
        stage: 2,
        container_ref: 'pf_proj_1',
        container_name: 'pf_proj_1',
      },
      cfg: {
        provider: 'openai',
        base_url: `http://127.0.0.1:${upstreamPort}/v1`,
        api_key: 'sk-local-key-1234',
        model: 'local-model',
        timeout_sec: 30,
      },
    })
    const result = await claudeCodeRunner.run(input, {
      kind: 'claude_code',
      execution_target: 'in_container',
      binary: 'claude',
    })

    assert.equal(
      result.finished,
      true,
      `应成功交付（error=${result.error?.message ?? 'none'} / bridge=${bridgeError ?? 'none'}）`,
    )
    assert.equal(result.finalPayload?.summary, '容器内用桥接跑完了')

    // 容器内视角：桥接监听在 host.docker.internal 的独占端口上
    assert.equal(containerEnvs.length, 1)
    const containerBaseUrl = containerEnvs[0].ANTHROPIC_BASE_URL ?? ''
    assert.match(containerBaseUrl, /^http:\/\/host\.docker\.internal:\d+$/)
    assert.notEqual(new URL(containerBaseUrl).port, String(upstreamPort), '桥接用独占端口，不直接暴露上游')

    // 桥接上游（宿主机进程）：必须是 127.0.0.1，绝不是 host.docker.internal
    assert.deepEqual(upstreamHosts, [`127.0.0.1:${upstreamPort}`])
    assert.deepEqual(upstreamPaths, ['/v1/chat/completions'])

    // 密钥不进日志 / 结果文本
    const visible = `${result.last_text ?? ''}\n${JSON.stringify(result.usage ?? {})}`
    assert.equal(visible.includes('sk-local-key-1234'), false, '明文 api_key 不能出现')
  } finally {
    setContainerExecBackend(null)
    await new Promise<void>((resolve) => {
      server.closeAllConnections?.()
      server.close(() => resolve())
    })
    temp.cleanup()
  }
})

test('claudeCodeRunner: kind 元信息稳定（探测/路由依赖它）', () => {
  assert.equal(claudeCodeRunner.kind, 'claude_code')
})
