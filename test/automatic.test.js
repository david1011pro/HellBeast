import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { writeFileSync, mkdtempSync, rmSync, readFileSync, mkdirSync, readdirSync } from 'node:fs'
import { project, audit } from '../audit.js'
import { symlinkSync } from 'node:fs'

function fixture(t) {
  const root = mkdtempSync(
    join(tmpdir().includes('#!sandbox.') ? process.cwd() : tmpdir(), 'hb fixture-'),
  )
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
  const cwd = join(root, 'repo')
  mkdirSync(cwd)
  const env = { ...process.env, CODEX_HOME: root, CLAUDE_CONFIG_DIR: root, HELLBEAST_HOME: root }
  const run = (cmd, args, input) =>
    execFileSync(cmd, args, { cwd, env, input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })
  const git = (...args) => run('git', args)
  const put = (p, s) => writeFileSync(join(cwd, p), s)
  const cmd = (file, args, input) =>
    JSON.parse(
      run(process.execPath, [fileURLToPath(new URL('../' + file, import.meta.url)), ...args], input),
    )
  const cli = (...args) => cmd('cli.js', args)
  const hook = (hook_event_name, data = {}) =>
    cmd('hooks.js', [], JSON.stringify({ hook_event_name, session_id: 'fixture1', cwd, ...data }))
  git('init', '-q')
  put('calc.js', 'export function total(a,b){return a+b}\nexport function other(){return 1}\n')
  put('package.json', '{"type":"module","dependencies":{}}')
  git('add', '.')
  git(
    '-c',
    'user.name=Demo',
    '-c',
    'user.email=test@example.com',
    'commit',
    '-qm',
    'demo',
    '--no-gpg-sign',
  )
  return { root, cwd, git, put, cli, cmd, hook }
}

test('static review flags new findings only, estimates unique source, checks dynamic imports', (t) => {
  const { cwd, put } = fixture(t)
  const body = '{ const subtotal=a*b; const tax=subtotal*0.2; return subtotal+tax; }'
  put(
    'calc.js',
    'export function total(a,b)' +
      body +
      '\nexport function other(){return 1}\nexport function duplicate(a,b)' +
      body,
  )
  put(
    'more.ts',
    "import { unused } from 'lib'; const waste = 5; export const view=(x:number)=>render(x); import('lazy/page');",
  )
  put('package.json', '{"dependencies":{"lib":"1","lazy":"2","dead":"3"}}')
  const r = audit(project(cwd))
  assert.equal(r.status, 'review')
  assert.deepEqual(r.findings.map((f) => f.rule).sort(), [
    'dependency-without-import',
    'duplicate-function',
    'forwarding-wrapper',
    'unreferenced-binding',
    'unused-import',
  ])
  assert.equal(r.findings.find((f) => f.rule === 'dependency-without-import').name, 'dead')
  assert.ok(r.estimatedFlaggedTokens > 15)
})
test('unborn worktree and test-free MCP do not execute project scripts', (t) => {
  const { cwd, put, cli, cmd } = fixture(t)
  put('calc.js', 'export const = 1;')
  put('package.json', '{"scripts":{"test":"exit 1"}}')
  assert.equal(cli('reduce').findings[0].rule, 'syntax-error')
  const req = JSON.stringify({
    id: 1,
    jsonrpc: '2.0',
    method: 'tools/call',
    params: { name: 'audit_patch' },
  })
  assert.equal(JSON.parse(cmd('cli.js', ['mcp'], req).result.content[0].text).mode, 'static')
  const fresh = join(cwd, 'fresh')
  execFileSync('git', ['init', '-q', fresh])
  writeFileSync(join(fresh, 'a.ts'), 'export const a=1')
  assert.equal(cli('audit', '--repo', fresh).base, null)
})
test('turn baseline excludes old noise and stop continuation occurs once', (t) => {
  const { root, put, hook } = fixture(t)
  put('old.ts', 'export const x=1; const prior=2;')
  assert.deepEqual(hook('UserPromptSubmit', { prompt: 'private user input' }), {})
  const state = join(root, 'state', readdirSync(join(root, 'state'))[0])
  assert.doesNotMatch(readFileSync(state, 'utf8'), /private user input|prior=2/)
  assert.deepEqual(hook('Stop'), {})
  hook('UserPromptSubmit')
  put('new.js', 'export const x=1; const extra=2;')
  const stop = hook('Stop')
  assert.equal(stop.decision, 'block')
  assert.match(stop.reason, /unreferenced-binding/)
  assert.deepEqual(hook('Stop', { stop_hook_active: true }), {})
  assert.deepEqual(hook('Stop'), {})
})
test('Claude edits and Codex patches honor explicit function protection; shell changes are reviewed', (t) => {
  const { hook, put, cwd } = fixture(t)
  put('.hellbeast.json', '{"protect":["calc.js#other"]}')
  hook('UserPromptSubmit')
  const edit = (old_string, new_string) =>
    hook('PreToolUse', {
      tool_name: 'Edit',
      tool_input: { file_path: 'calc.js', old_string, new_string },
    })
  assert.deepEqual(edit('return a+b', 'return a*b'), {})
  const protectedResult = edit('return 1', 'return 2')
  assert.equal(
    protectedResult.hookSpecificOutput?.permissionDecision,
    'deny',
    JSON.stringify({ cwd, root: project(cwd).root, protectedResult }),
  )
  const patch =
    '*** Begin Patch\n*** Update File: calc.js\n@@\n-export function other(){return 1}\n+export function other(){return 2}\n*** End Patch'
  assert.equal(
    hook('PreToolUse', { tool_name: 'apply_patch', tool_input: { command: patch } }).hookSpecificOutput
      .permissionDecision,
    'deny',
  )
  put('calc.js', 'export function other(){return 2}')
  assert.match(hook('Stop').reason, /outside-scope/)
})
test('scope guards follow a workspace alias for existing and new files', (t) => {
  const { root, cwd, put, hook } = fixture(t)
  const alias = join(root, 'alias')
  symlinkSync(cwd, alias, process.platform === 'win32' ? 'junction' : 'dir')
  put('.hellbeast.json', '{"protect":["calc.js","locked"]}')
  for (const file_path of ['calc.js', join(alias, 'locked', 'new.ts')]) {
    const response = hook('PreToolUse', {
      cwd: alias,
      tool_name: 'Write',
      tool_input: { file_path, content: 'export {}' },
    })
    assert.equal(response.hookSpecificOutput.permissionDecision, 'deny')
  }
})
test('references to named functions detect potential unrelated edits', (t) => {
  const { hook, put } = fixture(t)
  hook('UserPromptSubmit', { prompt: 'fix total()' })
  put('calc.js', 'export function total(a,b){return a*b}\nexport function other(){return 2}\n')
  assert.match(hook('Stop').reason, /calc.js:2 \(additional-function\)/)
})
test('both installers preserve other handlers, create a backup, uninstall cleanly and avoid duplicates', (t) => {
  const { root, cli } = fixture(t)
  for (const client of ['codex', 'claude']) {
    const path = join(root, client === 'codex' ? 'hooks.json' : 'settings.json')
    const existing = {
      other: true,
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'existing' }] }] },
    }
    writeFileSync(path, JSON.stringify(existing))
    const initial = cli('install', client)
    assert.equal(initial.configured, true)
    assert.deepEqual(JSON.parse(readFileSync(initial.backup, 'utf8')), existing)
    assert.equal(cli('install', client).changed, false)
    assert.equal(cli('doctor', client).configured, true)
    assert.equal(JSON.parse(readFileSync(path, 'utf8')).hooks.Stop.length, 2)
    assert.equal(cli('uninstall', client).configured, false)
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), existing)
  }
})
