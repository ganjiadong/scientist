/** R6（§5.1）：DNS 白名单过滤（白名单外 NXDOMAIN + 落审计） */
import assert from 'node:assert/strict'
import test from 'node:test'
import { DNS_FILTER_ENV, DnsFilter, allowlistForProfile, dnsFilterEnabled, isDomainAllowed, loadNetworkAllowlist, parseDnsQuery } from '../dnsFilter'

function buildQuery(name: string, id = 0x1234): Buffer {
  const labels = name.split('.')
  const parts: Buffer[] = []
  const header = Buffer.alloc(12)
  header.writeUInt16BE(id, 0)
  header.writeUInt16BE(0x0100, 2)
  header.writeUInt16BE(1, 4)
  parts.push(header)
  for (const label of labels) {
    parts.push(Buffer.from([label.length]), Buffer.from(label, 'utf8'))
  }
  parts.push(Buffer.from([0, 0, 1, 0, 1]))
  return Buffer.concat(parts)
}

test('networkDns: 后缀匹配（子域命中父域）', () => {
  const allow = allowlistForProfile('workspace_write')
  assert.equal(isDomainAllowed('cdn-lfs.huggingface.co', allow), true)
  assert.equal(isDomainAllowed('pypi.org', allow), true)
  assert.equal(isDomainAllowed('pypi.org.', allow), true)
  assert.equal(isDomainAllowed('example.com', allow), false)
  assert.equal(isDomainAllowed('evil-huggingface.co', allow), false)
  // 只读档只开文献域
  const readOnly = allowlistForProfile('read_only')
  assert.equal(isDomainAllowed('arxiv.org', readOnly), true)
  assert.equal(isDomainAllowed('pypi.org', readOnly), false)
  assert.ok(loadNetworkAllowlist().by_profile.workspace_write.length > 0)
})

test('networkDns: 白名单域解析成功 / 非白名单域 NXDOMAIN', async () => {
  const rejected: string[] = []
  const filter = new DnsFilter({
    allowlist: ['arxiv.org'],
    resolveUpstream: async () => ['203.0.113.7'],
    onRejected: (event) => rejected.push(event.domain),
  })

  const question = parseDnsQuery(buildQuery('export.arxiv.org'))
  assert.equal(question?.name, 'export.arxiv.org')

  const ok = await filter.handleQuery(buildQuery('export.arxiv.org'))
  assert.equal(ok.readUInt16BE(2) & 0x0f, 0) // rcode=0
  assert.equal(ok.readUInt16BE(6), 1) // 1 条 A 记录
  assert.deepEqual(Array.from(ok.subarray(ok.length - 4)), [203, 0, 113, 7])

  const blocked = await filter.handleQuery(buildQuery('example.com'))
  assert.equal(blocked.readUInt16BE(2) & 0x0f, 3) // NXDOMAIN
  assert.equal(blocked.readUInt16BE(6), 0)
  assert.deepEqual(rejected, ['example.com'])
  const stats = filter.getStats()
  assert.equal(stats.queries, 2)
  assert.equal(stats.allowed, 1)
  assert.equal(stats.rejected, 1)
  assert.deepEqual(stats.rejected_domains, ['example.com'])
})

test('networkDns: 被拒域名会进 policy_decisions（onRejected → sink）', async () => {
  const decisions: Array<{ kind: string; decision: string }> = []
  const filter = new DnsFilter({
    profile: 'workspace_write',
    resolveUpstream: async () => ['127.0.0.1'],
    onRejected: () => decisions.push({ kind: 'network', decision: 'forbidden' }),
  })
  await filter.handleQuery(buildQuery('malware.example'))
  assert.equal(decisions.length, 1)
  assert.deepEqual(decisions[0], { kind: 'network', decision: 'forbidden' })
})

test('networkDns: 默认关闭，显式 1/on 才启用；端口/网关可注入', () => {
  // 默认关闭（失败安全）：宿主解析器未启动时若注入 --dns，容器内 DNS 会整体失效。
  assert.equal(dnsFilterEnabled({}), false)
  assert.equal(dnsFilterEnabled({ [DNS_FILTER_ENV]: '0' }), false)
  assert.equal(dnsFilterEnabled({ [DNS_FILTER_ENV]: 'off' }), false)
  assert.equal(dnsFilterEnabled({ [DNS_FILTER_ENV]: '1' }), true)
  assert.equal(dnsFilterEnabled({ [DNS_FILTER_ENV]: 'on' }), true)
  const filter = new DnsFilter({ port: 0, allowlist: [] })
  assert.equal(filter.getStats().queries, 0)
})
