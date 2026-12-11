/** R6（§5.1）：命令解析器 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  flattenCommands,
  flattenRedirects,
  hasOpaqueNesting,
  parseCommand,
} from '../parse'

test('parse: 引号与转义（shlex 风格）', () => {
  const parsed = parseCommand(`echo "a b" 'c d' e\\ f`)
  assert.equal(parsed.ok, true)
  assert.deepEqual(parsed.commands[0].tokens, ['echo', 'a b', 'c d', 'e f'])
})

test('parse: 管道 / 逻辑分隔符拆成多段，并记录管道右侧下标', () => {
  const parsed = parseCommand('ls -al | grep py && echo done')
  assert.equal(parsed.commands.length, 3)
  assert.deepEqual(parsed.commands[0].tokens, ['ls', '-al'])
  assert.deepEqual(parsed.commands[1].tokens, ['grep', 'py'])
  assert.deepEqual(parsed.commands[2].tokens, ['echo', 'done'])
  assert.deepEqual(parsed.pipe_targets, [1])
})

test('parse: 重定向（> / >> / < / 2>&1）', () => {
  const parsed = parseCommand('python x.py > /workspace/.logs/o.log 2>&1')
  const redirects = flattenRedirects(parsed)
  assert.deepEqual(
    redirects.map((item) => ({ op: item.op, target: item.target })),
    [
      { op: '>', target: '/workspace/.logs/o.log' },
      { op: '2>&1', target: null },
    ],
  )
  const append = parseCommand('echo hi >> out.log')
  assert.deepEqual(append.redirects.map((item) => item.op), ['>>'])
  const input = parseCommand('wc -l < train.log')
  assert.deepEqual(input.redirects.map((item) => item.op), ['<'])
})

test('parse: 环境变量前缀剥离并记录键名', () => {
  const parsed = parseCommand('FOO=1 BAR=2 python train.py')
  assert.deepEqual(parsed.commands[0].tokens, ['python', 'train.py'])
  assert.deepEqual(parsed.commands[0].env, { FOO: '1', BAR: '2' })
  assert.deepEqual(parsed.env_vars, ['FOO', 'BAR'])
})

test('parse: 路径规范化（./scripts/../python → python）', () => {
  assert.deepEqual(parseCommand('./scripts/../python train.py').commands[0].tokens[0], 'python')
  assert.deepEqual(
    parseCommand('/workspace/./workspace/x.py').commands[0].tokens[0],
    '/workspace/workspace/x.py',
  )
})

test('parse: $PWD/x 这类动态路径被标记（不做静态规范化）', () => {
  const parsed = parseCommand('cat $PWD/x.log')
  assert.equal(parsed.dynamic, true)
  assert.deepEqual(parsed.commands[0].tokens, ['cat', '$PWD/x.log'])
})

test('parse: bash -c 递归解析内层命令', () => {
  const parsed = parseCommand(`bash -c 'rm -rf /workspace/workspace'`)
  const nested = parsed.commands[0].nested
  assert.ok(nested)
  assert.deepEqual(nested?.commands[0].tokens, ['rm', '-rf', '/workspace/workspace'])
  assert.equal(hasOpaqueNesting(parsed), false)
})

test('parse: eval / xargs / find -exec 也算嵌套执行', () => {
  const evalParsed = parseCommand(`eval 'ls -l'`)
  assert.deepEqual(evalParsed.commands[0].nested?.commands[0].tokens, ['ls', '-l'])

  const xargsParsed = parseCommand('xargs rm -f')
  assert.deepEqual(xargsParsed.commands[0].nested?.commands[0].tokens, ['rm', '-f'])

  const findParsed = parseCommand(`find . -name '*.py' -exec rm {} \\;`)
  assert.deepEqual(findParsed.commands[0].nested?.commands[0].tokens.slice(0, 2), ['rm', '{}'])
})

test('parse: 无法静态解析的嵌套 → opaque（引擎按 prompt 处理）', () => {
  const parsed = parseCommand('bash -c "$CMD"')
  assert.equal(hasOpaqueNesting(parsed), true)
})

test('parse: $() 与反引号内层命令同样进入待判定列表', () => {
  const parsed = parseCommand('echo $(rm -rf /tmp) `ls`')
  const heads = flattenCommands(parsed).map((command) => command.tokens[0])
  assert.deepEqual(heads, ['echo', 'rm', 'ls'])
})

test('parse: 语法错误（引号未闭合 / 重定向缺目标 / 尾随管道）', () => {
  assert.equal(parseCommand(`echo "unclosed`).ok, false)
  assert.match(parseCommand(`echo "unclosed`).error ?? '', /双引号未闭合/)
  assert.equal(parseCommand('ls >').ok, false)
  assert.match(parseCommand('ls >').error ?? '', /缺少目标/)
  assert.equal(parseCommand('ls |').ok, false)
})

test('parse: 后台运行与签名', () => {
  const parsed = parseCommand('nohup python train.py &')
  assert.equal(parsed.background, true)
  assert.match(parsed.signature, /nohup python/)
})
