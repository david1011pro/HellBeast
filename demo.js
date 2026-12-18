import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
import { reduce } from './engine.js'
import { audit, project } from './audit.js'

// A deliberately small, reproducible comparison. Both searches see the same worktree.
const scratch = resolve(
  process.env.HELLBEAST_TMP || (tmpdir().includes('#!sandbox.') ? process.cwd() : tmpdir()),
)
const repo = mkdtempSync(join(scratch, 'hellbeast-demo-'))
try {
  const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' })
  const put = (name, text) => writeFileSync(join(repo, name), text)
  git('init', '-q')
  if (
    process.argv.includes('--audit') ||
    (process.argv[2] === 'demo' && !process.argv.includes('--reduce'))
  ) {
    const body =
      '{ const subtotal=price*qty; const discount=subtotal>100?0.1:0; return subtotal*(1-discount) }'
    const input = [
      'export function total(price,qty)' + body,
      'export function copy(price,qty)' + body,
      'const debugLabel="extra";',
      'export const compute=(a,b)=>total(a,b);',
    ].join('\n')
    put('price.ts', input)
    put('package.json', '{"dependencies":{"left-pad":"1.3.0"}}')
    const report = audit(project(repo))
    assert.deepEqual(report.findings.map((f) => f.rule).sort(), [
      'dependency-without-import',
      'duplicate-function',
      'forwarding-wrapper',
      'unreferenced-binding',
    ])
    assert.equal(readFileSync(join(repo, 'price.ts'), 'utf8'), input)
    console.log(
      JSON.stringify(
        {
          scenario: 'no tests',
          workspacePreserved: true,
          findings: report.findings,
          estimatedFlaggedTokens: report.estimatedFlaggedTokens,
        },
        null,
        2,
      ),
    )
  } else {
    put('price.cjs', 'module.exports = function total(price, qty) {\n  return price;\n}\n')
    put(
      'check.cjs',
      [
        "const total = require('./price.cjs')",
        "const assert = require('node:assert/strict')",
        'for (const [price,qty] of [[5,0],[4,2],[8,3]]) assert.equal(total(price,qty),price*qty)',
      ].join('\n'),
    )
    git('add', '.')
    git(
      '-c',
      'user.name=HellBeast',
      '-c',
      'user.email=demo@example.invalid',
      'commit',
      '--no-gpg-sign',
      '-qm',
      'demo',
    )
    const changed = [
      'module.exports = function total(price, qty) {',
      '  const tracking = new Map();',
      '  tracking.set("last", price);',
      '  return price * qty;',
      '}',
      'function debugTotal(value) { return String(value); }',
      '',
    ].join('\n')
    put('price.cjs', changed)
    const results = {}
    for (const strategy of ['hunks', 'auto']) {
      const report = await reduce({ repo, strategy, command: [process.execPath, 'check.cjs'] })
      assert.equal(report.status, strategy === 'auto' ? 'reduced' : 'unchanged')
      const added = report.patch
        .split('\n')
        .filter((line) => line.startsWith('+') && !line.startsWith('+++'))
      results[strategy] = {
        method: report.analysis[0].method,
        runs: report.runs,
        durationMs: report.durationMs,
        added,
      }
    }
    assert.deepEqual(results.auto.added, ['+  return price * qty;'])
    assert.equal(readFileSync(join(repo, 'price.cjs'), 'utf8'), changed)
    console.log(JSON.stringify({ scenario: 'quantity calculation', workspacePreserved: true, results }))
  }
} finally {
  rmSync(repo, { recursive: true, force: true, maxRetries: 3 })
}
