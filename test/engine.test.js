import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../cli.js', import.meta.url))
const lines = 'middle\n'.repeat(20)
function fixture(t) {
  const cwd = mkdtempSync(
    join(tmpdir().includes('#!sandbox.') ? process.cwd() : tmpdir(), 'hb fixture-'),
  )
  t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 3 }))
  const git = (...args) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  const put = (p, data) => writeFileSync(join(cwd, p), data)
  git('init', '-q')
  git('config', 'core.autocrlf', 'false')
  put('source.txt', 'old\n' + lines + 'end\n')
  put('.gitignore', 'private.env\n')
  put('private.env', 'secret')
  put(
    'check.cjs',
    "const fs=require('node:fs'); fs.writeFileSync('scratch','x'); process.exit(fs.readFileSync('source.txt','utf8').startsWith('fixed') && !fs.existsSync('private.env') ? 0 : 1)",
  )
  git('add', '.')
  git(
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '-qm',
    'base',
    '--no-gpg-sign',
  )
  function run(opts = [], check = ['check.cjs'], input) {
    const p = spawnSync(
      process.execPath,
      [cli, input ? 'mcp' : 'reduce', ...opts, '--', process.execPath, ...check],
      { cwd, encoding: 'utf8', input, timeout: 60000 },
    )
    assert.ifError(p.error)
    assert.equal(p.stderr, '')
    return input
      ? p.stdout
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l))
      : JSON.parse(p.stdout)
  }
  const commit = () => {
    git('add', '.')
    git(
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      'commit',
      '-qm',
      'base',
      '--no-gpg-sign',
    )
  }
  return { cwd, git, put, run, commit }
}
test('minimizes independent hunks, preserves staged and unstaged work', (t) => {
  const { cwd, git, put, run } = fixture(t)
  put('source.txt', 'fixed\n' + lines + 'end\n')
  git('add', 'source.txt')
  put('source.txt', 'fixed\n' + lines + 'extra\n')
  const index = git('diff', '--cached')
  const r = run()
  assert.equal(r.status, 'reduced', JSON.stringify(r))
  assert.equal(r.originalUnits, 2)
  assert.equal(r.retainedUnits, 1)
  assert.match(r.patch, /\+fixed/)
  assert.doesNotMatch(r.patch, /extra/)
  assert.equal(git('diff', '--cached'), index)
  assert.match(readFileSync(join(cwd, 'source.txt'), 'utf8'), /extra/)
  assert.ok(!existsSync(join(cwd, 'scratch')))
  execFileSync('git', ['apply', '--check', '--reverse', '-'], { cwd, input: r.patch })
})
test('pins tests and user paths, handles binary and Unicode', (t) => {
  const { put, run } = fixture(t)
  put('тест.txt', 'keep')
  put('demo.test.js', 'test')
  put('junk.bin', Buffer.from([0, 2, 1]))
  const r = run(['--keep', 'тест.txt'], ['-e', 'process.exit(0)'])
  assert.equal(r.status, 'check_does_not_require_optional_changes', JSON.stringify(r))
  assert.deepEqual(r.pinned.sort(), ['demo.test.js', 'тест.txt'])
  assert.equal(r.omitted[0].path, 'junk.bin')
})
test('clean, failed baseline and timeout do not propose patches', (t) => {
  const { put, run } = fixture(t)
  assert.equal(run().status, 'clean')
  put('noise', 'extra')
  assert.equal(run().status, 'original_failed')
  assert.equal(run(['--timeout', '100'], ['-e', 'setTimeout(()=>{},5000)']).message, 'check_timeout')
})
test('MCP stdio lists both tools and rejects command overrides', (t) => {
  const { put, run } = fixture(t)
  put('source.txt', 'fixed\n')
  const input =
    [
      ['initialize', { protocolVersion: '2025-06-18' }],
      ['tools/list'],
      ['tools/call', { name: 'minimize_patch', arguments: { command: 'x' } }],
      ['tools/call', { name: 'minimize_patch' }],
    ]
      .map(([method, params], id) => JSON.stringify({ jsonrpc: '2.0', id, method, params }))
      .join('\n') + '\n'
  const r = run([], ['check.cjs'], input)
  assert.equal(r[0].result.serverInfo.name, 'HellBeast')
  assert.deepEqual(
    r[1].result.tools.map((t) => t.name),
    ['inspect_patch', 'minimize_patch', 'audit_patch'],
  )
  assert.equal(r[2].error.code, -32602)
  assert.equal(JSON.parse(r[3].result.content[0].text).status, 'unchanged')
})

test('rejects stale proposals if the workspace changed during verification', (t) => {
  const { cwd, put, run } = fixture(t)
  put('new.txt', 'feature')
  const mutate = "require('node:fs').writeFileSync(process.argv[1],'concurrent edit')"
  const r = run([], ['-e', mutate, join(cwd, 'new.txt')])
  assert.equal(r.message, 'workspace_changed')
  assert.equal(r.patch, undefined)
})

test('preserves a required deletion and creation while dropping unrelated edits', (t) => {
  const { cwd, put, run } = fixture(t)
  rmSync(join(cwd, 'source.txt'))
  put('replacement.txt', 'required')
  put('noise.txt', 'noise')
  const r = run(
    [],
    [
      '-e',
      "const fs=require('node:fs'); process.exit(!fs.existsSync('source.txt') && fs.existsSync('replacement.txt') ? 0 : 1)",
    ],
  )
  assert.equal(r.status, 'reduced', JSON.stringify(r))
  assert.equal(r.omitted[0].path, 'noise.txt')
  assert.ok(r.runs <= 32)
})

test('one hunk contains a fix, a nested variable and a spare function', (t) => {
  const { cwd, put, run, commit } = fixture(t)
  put('calc.cjs', 'module.exports = function(x){return x}\n')
  commit()
  const changed = 'module.exports = function(x){const noise = 42;return x*2}\nfunction spare(){}\n'
  put('calc.cjs', changed)
  const check = ['-e', "process.exit(require('./calc.cjs')(4)===8?0:1)"]
  const r = run(['--confirm', '2'], check)
  assert.equal(r.status, 'reduced', JSON.stringify(r))
  assert.equal(r.analysis[0].method, 'ast')
  assert.equal(r.confirmations, 2)
  assert.equal(r.retainedUnits, 1)
  assert.deepEqual(
    r.omitted.map((x) => x.kind),
    ['VariableStatement', 'FunctionDeclaration'],
  )
  assert.doesNotMatch(r.patch, /noise|spare/)
  assert.match(r.patch, /return x\*2/)
  assert.equal(readFileSync(join(cwd, 'calc.cjs'), 'utf8'), changed)
  execFileSync('git', ['apply', '--cached', '--check', '-'], { cwd, input: r.patch })
  const h = run(['--strategy', 'hunks', '--summary'], check)
  assert.equal(h.status, 'unchanged')
  assert.equal(h.patch, undefined)
})

test('inspect flags malformed input, honors scope, and never invokes the check', (t) => {
  const { cwd, put } = fixture(t)
  put('broken.ts', 'export const =')
  put('outside.ts', 'let tmp=1;')
  const r = JSON.parse(
    execFileSync(
      process.execPath,
      [cli, 'inspect', '--only', 'broken.ts', '--', process.execPath, '-e', 'process.exit(1)'],
      { cwd },
    ),
  )
  assert.equal(r.status, 'inspected')
  assert.equal(r.analysis[0].fallback, 'parse_error')
  assert.deepEqual(r.pinned, ['outside.ts'])
  assert.equal(r.runs, undefined)
})

test('MCP can inspect a new TypeScript file, reduce it and protect tests', (t) => {
  const { put, run } = fixture(t)
  put('demo.ts', 'const waste = 42;\nexport const answer: number = 42;\n')
  put('demo.test.ts', 'export const check = true;\n')
  const input =
    ['inspect_patch', 'minimize_patch']
      .map((name, id) =>
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: { name },
        }),
      )
      .join('\n') + '\n'
  const reports = run(
    [],
    ['-e', "process.exit(require('fs').readFileSync('demo.ts','utf8').includes('answer')?0:1)"],
    input,
  ).map((r) => JSON.parse(r.result.content[0].text))
  assert.equal(reports[0].status, 'inspected')
  assert.deepEqual(reports[0].pinned, ['demo.test.ts'])
  assert.equal(reports[1].status, 'reduced', JSON.stringify(reports[1]))
  assert.doesNotMatch(reports[1].patch, /waste/)
  assert.match(reports[1].patch, /answer/)
})

test('flaky final verification never emits an actionable diff', (t) => {
  const { cwd, put, run } = fixture(t)
  put('new.test.js', 'x')
  const flag = join(cwd, 'private.env')
  const r = run(
    [],
    [
      '-e',
      "const fs=require('node:fs'); if(!fs.existsSync(process.argv[1]))process.exit(1); fs.unlinkSync(process.argv[1])",
      flag,
    ],
  )
  assert.equal(r.status, 'unstable')
  assert.equal(r.patch, undefined)
})

test('a committed change against HEAD~1 works with disposable local dependencies', (t) => {
  const { cwd, git, put, run, commit } = fixture(t)
  put('.gitignore', 'private.env\nnode_modules/\n')
  put('source.txt', 'fixed\n')
  put('noise.txt', 'extra\n')
  commit()
  mkdirSync(join(cwd, 'node_modules', 'local-demo'), { recursive: true })
  put('node_modules/local-demo/index.js', "module.exports='fixed'")
  const check = [
    '-e',
    "const fs=require('node:fs');const expected=require('local-demo');fs.writeFileSync('node_modules/run','x');process.exit(fs.readFileSync('source.txt','utf8').trim()===expected?0:1)",
  ]
  const r = run(['--base', 'HEAD~1', '--copy-deps'], check)
  assert.equal(r.status, 'reduced', JSON.stringify(r))
  assert.equal(r.base, git('rev-parse', 'HEAD~1').trim())
  assert.equal(r.original.added, r.proposed.added + 1)
  assert.ok(!existsSync(join(cwd, 'node_modules', 'run')))
  assert.equal(git('status', '--porcelain'), '')
})

test('CLI validates protected paths and confirmation budget before running', (t) => {
  const { run } = fixture(t)
  assert.equal(run(['--keep', '../file']).message, 'expected_literal_relative_path')
  assert.equal(run(['--budget', '3', '--confirm', '2']).status, 'error')
})

test('a passing but larger single-line edit is discarded', (t) => {
  const { put, commit, run } = fixture(t)
  put('config.cjs', "module.exports={a:1,b:'long string'}\n")
  commit()
  put('config.cjs', "module.exports={a:2,b:'x'}\n")
  const r = run([], ['-e', "process.exit(require('./config.cjs').a===2?0:1)"])
  assert.equal(r.status, 'unchanged', JSON.stringify(r))
  assert.equal(r.rejectedLarger, 1)
  assert.equal(r.original.bytes, r.proposed.bytes)
})
