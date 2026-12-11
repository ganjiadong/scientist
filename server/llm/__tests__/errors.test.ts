import assert from 'node:assert/strict'
import test from 'node:test'
import {
  RETRYABLE_NETWORK_CODES,
  classifyHttpStatus,
  classifyNetworkCode,
  isAbortError,
  parseRetryAfter,
} from '../errors'

const HTTP_TABLE: Array<[number, 'retryable' | 'terminal']> = [
  [408, 'retryable'],
  [425, 'retryable'],
  [429, 'retryable'],
  [500, 'retryable'],
  [502, 'retryable'],
  [503, 'retryable'],
  [504, 'retryable'],
  [400, 'terminal'],
  [401, 'terminal'],
  [403, 'terminal'],
  [404, 'terminal'],
  [413, 'terminal'],
  [415, 'terminal'],
  [422, 'terminal'],
]

const NETWORK_TABLE: Array<[string, 'retryable' | 'terminal']> = [
  ['ECONNRESET', 'retryable'],
  ['ETIMEDOUT', 'retryable'],
  ['EPIPE', 'retryable'],
  ['ENOTFOUND', 'retryable'],
  ['EAI_AGAIN', 'retryable'],
  ['ECONNREFUSED', 'retryable'],
  ['ESOMETHINGELSE', 'terminal'],
]

test('HTTP 状态分类表（规格 §3.2）', () => {
  for (const [status, kind] of HTTP_TABLE) {
    assert.equal(classifyHttpStatus(status), kind, `status ${status}`)
  }
})

test('网络错误码分类表', () => {
  for (const [code, kind] of NETWORK_TABLE) {
    assert.equal(classifyNetworkCode(code), kind, `code ${code}`)
  }
  assert.equal(classifyNetworkCode(undefined), 'terminal')
  assert.equal(RETRYABLE_NETWORK_CODES.size >= 5, true)
})

test('Retry-After 支持秒数与 HTTP-date', () => {
  assert.equal(parseRetryAfter('2'), 2000)
  assert.equal(parseRetryAfter('0'), 0)
  assert.equal(parseRetryAfter('1.5'), 1500)
  assert.equal(parseRetryAfter(null), undefined)
  assert.equal(parseRetryAfter(''), undefined)
  assert.equal(parseRetryAfter('not-a-date'), undefined)
  const future = new Date(Date.now() + 5000).toUTCString()
  const parsed = parseRetryAfter(future)
  assert.equal(typeof parsed, 'number')
  assert.ok(parsed !== undefined && parsed > 3000 && parsed <= 5000, `parsed=${parsed}`)
})

test('AbortError 识别（本地取消）', () => {
  assert.equal(isAbortError(Object.assign(new Error('x'), { name: 'AbortError' })), true)
  assert.equal(isAbortError({ kind: 'aborted' }), true)
  assert.equal(isAbortError({ code: 'ABORT_ERR' }), true)
  assert.equal(isAbortError(new Error('network')), false)
})