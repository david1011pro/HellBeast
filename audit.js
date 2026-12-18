import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { join, relative, isAbsolute, sep } from 'node:path'
import ts from 'typescript'
import { supported } from './syntax.js'

export const digest = (s) => createHash('sha256').update(s).digest('hex')
const maxSize = 512 * 1024
const interesting = (p) => supported(p) || /(^|\/)package\.json$/.test(p)
const tokens = (n) => Math.ceil(n / 4)
const printer = ts.createPrinter({ removeComments: true })
const testPath = (p) => /(^|[/.])(__tests__|tests?|specs?|fixtures)([/.]|$)/i.test(p)
const empty = () => ({ fn: [], issues: [], deps: [], imports: [], chars: 0, hash: '' })

function model(path, text) {
  const info = empty()
  info.hash = digest(text)
  info.chars = text.length
  if (!supported(path)) {
    try {
      info.deps = Object.keys(JSON.parse(text).dependencies ?? {})
    } catch {
      info.issues.push({ rule: 'invalid-manifest', line: 1, key: 'manifest', chars: 0 })
    }
    return info
  }
  const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
  const line = (n) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1
  const declarations = [],
    uses = new Map()
  function flag(rule, node, name) {
    info.issues.push({
      rule,
      line: line(node),
      key: digest(rule + node.getText(sf)),
      name,
      chars: node.getWidth(sf),
      start: node.getStart(sf),
    })
  }
  if (sf.parseDiagnostics.length) {
    for (const d of sf.parseDiagnostics.slice(0, 3))
      info.issues.push({
        rule: 'syntax-error',
        line: sf.getLineAndCharacterOfPosition(d.start ?? 0).line + 1,
        chars: 0,
        key: 'syntax' + d.code,
      })
    return info
  }
  info.imports = ts.preProcessFile(text, true, true).importedFiles.map((i) => i.fileName)
  function visit(n) {
    if (ts.isIdentifier(n)) uses.set(n.text, (uses.get(n.text) ?? 0) + 1)
    if (
      (ts.isVariableDeclaration(n) ||
        ts.isFunctionDeclaration(n) ||
        ts.isImportSpecifier(n) ||
        ts.isNamespaceImport(n) ||
        ts.isImportClause(n)) &&
      n.name &&
      ts.isIdentifier(n.name)
    ) {
      const owner = ts.isVariableDeclaration(n) ? n.parent.parent : n
      const isPublic = owner.modifiers?.some(
        (m) => m.kind === ts.SyntaxKind.ExportKeyword || m.kind === ts.SyntaxKind.DeclareKeyword,
      )
      if (
        !isPublic &&
        !n.name.text.startsWith('_') &&
        (ts.isExternalModule(sf) || !ts.isSourceFile(owner.parent) || path.endsWith('.cjs'))
      )
        declarations.push(n)
    }
    if (ts.isFunctionLike(n) && n.body) {
      const name = n.name?.getText(sf) ?? n.parent.name?.getText(sf)
      if (name) {
        const body = printer.printNode(ts.EmitHint.Unspecified, n.body, sf)
        info.fn.push({
          name,
          line: line(n),
          hash: digest(n.getText(sf)),
          body: digest(body),
          size: body.length,
          chars: n.getWidth(sf),
          start: n.getStart(sf),
        })
        const stmt = ts.isBlock(n.body) && n.body.statements.length === 1 ? n.body.statements[0] : null
        const returned =
          stmt && ts.isReturnStatement(stmt) ? stmt.expression : ts.isBlock(n.body) ? null : n.body
        if (
          returned &&
          ts.isCallExpression(returned) &&
          ts.isIdentifier(returned.expression) &&
          returned.expression.text !== name &&
          n.parameters.length > 0 &&
          n.parameters.length === returned.arguments.length &&
          n.parameters.every(
            (p, i) =>
              !p.initializer &&
              !p.dotDotDotToken &&
              ts.isIdentifier(p.name) &&
              ts.isIdentifier(returned.arguments[i]) &&
              p.name.text === returned.arguments[i].text,
          )
        )
          flag('forwarding-wrapper', n, name)
      }
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  for (const n of declarations) {
    if (uses.get(n.name.text) === 1)
      flag(
        ts.isVariableDeclaration(n) || ts.isFunctionDeclaration(n)
          ? 'unreferenced-binding'
          : 'unused-import',
        n,
        n.name.text,
      )
  }
  return info
}

export function project(repo) {
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1' }
  for (const key of ['GIT_DIR', 'GIT_INDEX_FILE', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_PREFIX'])
    delete env[key]
  const git = (...args) =>
    execFileSync('git', ['-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', ...args], {
      cwd: root,
      env,
      timeout: 5000,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
    })
  let root = realpathSync.native(repo)
  try {
    root = realpathSync.native(git('rev-parse', '--show-toplevel').trim())
  } catch {
    throw Error('not_a_git_worktree')
  }
  function read(path) {
    const target = join(root, path)
    try {
      const meta = lstatSync(target)
      if (!meta.isFile() || meta.size > maxSize) return null
      const rel = relative(root, realpathSync.native(target))
      if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) return null
      return readFileSync(target, 'utf8')
    } catch (e) {
      return e.code === 'ENOENT' ? '' : null
    }
  }
  return { root, git, read }
}

export function rules(repo) {
  const raw = repo.read('.hellbeast.json')
  if (raw === null) throw Error('unreadable_policy')
  let config
  try {
    config = JSON.parse(raw || '{}')
  } catch {
    throw Error('invalid_policy_json')
  }
  const { protect = [], only = [] } = config
  for (const list of [protect, only])
    if (
      !Array.isArray(list) ||
      list.some(
        (s) => typeof s !== 'string' || !s || s.startsWith('/') || s.includes('..') || s.includes('*'),
      )
    )
      throw Error('invalid_policy_paths')
  return { protect, only }
}
const match = (p, target) => p === target || p.startsWith(target.replace(/\/$/, '') + '/')
export function restricted(path, name, { only, protect }) {
  const fits = (s) => {
    const [target, fn] = s.split('#')
    return match(path, target) && (!fn || fn === name)
  }
  return protect.some(fits) || (only.length > 0 && !only.some(fits))
}
export function protectedEdit(path, original, modified, policy) {
  const fileOnly = policy.only.map((s) => s.split('#')[0])
  if (restricted(path, null, { only: fileOnly, protect: policy.protect })) return true
  if (![...policy.only, ...policy.protect].some((s) => s.includes('#') && match(path, s.split('#')[0])))
    return false
  if (original === null || modified === null || !supported(path)) return true
  const a = model(path, original),
    b = model(path, modified)
  if (b.issues.some((x) => x.rule === 'syntax-error')) return true
  return changedFunctions(a.fn, b.fn).some((f) => restricted(path, f.name, policy))
}
function changedFunctions(before, after) {
  const combined = new Map()
  for (const [list, sign] of [
    [before, -1],
    [after, 1],
  ])
    for (const f of list) {
      const k = f.name + ':' + f.hash
      combined.set(k, { f, count: (combined.get(k)?.count ?? 0) + sign })
    }
  return [...combined.values()].filter((x) => x.count).map((x) => x.f)
}
const summary = (m) => ({
  hash: m.hash,
  fn: m.fn.map(({ name, line, hash }) => ({ name, line, hash })),
  issues: m.issues.map((i) => i.key),
  deps: m.deps,
  chars: m.chars,
})

export function audit(repo, { baseline, capture = false, only = [], keep = [], baseRef } = {}) {
  const { git, read } = repo,
    config = baseline?.policy ?? rules(repo)
  const policy = { protect: [...config.protect, ...keep], only: only.length ? only : config.only }
  let head = null
  try {
    head = git('rev-parse', '--verify', 'HEAD').trim()
  } catch {}
  const base = baseRef
    ? git('rev-parse', '--verify', '--end-of-options', baseRef + '^{commit}').trim()
    : baseline
      ? baseline.head
      : head
  const list = (...args) =>
    git(...args, '-z')
      .split('\0')
      .filter(Boolean)
  const files = list('ls-files', '--cached', '--others', '--exclude-standard')
  const dirty = new Set(
    base
      ? [
          ...list(
            'diff',
            '--no-ext-diff',
            '--no-textconv',
            '--no-renames',
            '--cached',
            '--name-only',
            base,
          ),
          ...list('ls-files', '--modified', '--deleted', '--others', '--exclude-standard'),
        ]
      : files,
  )
  for (const p of Object.keys(baseline?.files ?? {})) dirty.add(p)
  const paths = [...dirty].filter((p) => interesting(p) || policy.only.length || policy.protect.length)
  const state = { head, policy, files: Object.create(null) }
  const skipped = [],
    changes = [],
    findings = [],
    rows = [],
    seenBodies = new Map(),
    imports = new Set()
  let scanCount = 0,
    bytes = 0
  function load(p) {
    const text = read(p)
    if (text === null || bytes + text.length > 6 * 1024 * 1024) {
      skipped.push(p)
      return
    }
    bytes += text.length
    try {
      return interesting(p) ? model(p, text) : { ...empty(), hash: digest(text), chars: text.length }
    } catch {
      skipped.push(p)
    }
  }
  const previous = (p) => {
    if (baseline?.files && Object.hasOwn(baseline.files, p)) return baseline.files[p]
    if (!base) return summary(empty())
    try {
      const text = git('cat-file', 'blob', base + ':' + p)
      if (text.length > maxSize) return null
      return summary(
        interesting(p) ? model(p, text) : { ...empty(), hash: digest(text), chars: text.length },
      )
    } catch (e) {
      return e.status === 128 ? summary(empty()) : null
    }
  }
  for (const path of paths.slice(0, 100)) {
    const info = load(path)
    if (!info) continue
    if (capture) {
      state.files[path] = summary(info)
      continue
    }
    const old = previous(path)
    if (!old) {
      skipped.push(path)
      continue
    }
    if (old.hash === info.hash) continue
    const changed = changedFunctions(old.fn, info.fn)
    rows.push({ path, info, old, changed })
    changes.push({ path, functions: changed.map((f) => f.name), netChars: info.chars - old.chars })
    const blocked = changed.filter((f) => restricted(path, f.name, policy))
    const pathBlocked = restricted(path, null, {
      ...policy,
      only: policy.only.map((s) => s.split('#')[0]),
    })
    if (pathBlocked || blocked.length)
      findings.push({ rule: 'outside-scope', path, line: blocked[0]?.line ?? 1, name: blocked[0]?.name })
    for (const issue of info.issues)
      if (!old.issues.includes(issue.key)) findings.push({ ...issue, path })
  }
  if (capture) return state
  // Only warn about additional existing functions when the user explicitly
  // named a changed function. A companion edit may still be necessary.
  if (baseline?.focus?.length) {
    const touched = rows.flatMap(({ path, changed, old, info }) =>
      changed
        .filter((f) => old.fn.some((x) => x.name === f.name) && info.fn.some((x) => x.hash === f.hash))
        .map((f) => ({ path, ...f })),
    )
    const named = (f) => baseline.focus.includes(digest(f.name))
    if (touched.some(named))
      for (const f of touched) {
        if (!named(f) && !findings.some((x) => x.path === f.path && x.rule === 'outside-scope'))
          findings.push({ rule: 'additional-function', name: f.name, path: f.path, line: f.line })
      }
  }
  const needsDeps = rows.some((r) => r.info.deps.some((d) => !r.old.deps.includes(d)))
  const needsClones = rows.some((r) => r.info.fn.some((f) => f.size >= 64))
  function index(path, info, isNew = false) {
    for (const spec of info.imports) imports.add(spec)
    if (testPath(path)) return
    for (const f of info.fn) {
      if (f.size < 64) continue
      const first = seenBodies.get(f.body)
      if (first && isNew)
        findings.push({
          rule: 'duplicate-function',
          path,
          line: f.line,
          name: f.name,
          related: first,
          chars: f.chars,
          start: f.start,
        })
      else if (!first) seenBodies.set(f.body, { path, line: f.line, name: f.name })
    }
  }
  let truncated = paths.length > 100
  if (needsClones || needsDeps) {
    const active = new Set(rows.map((r) => r.path))
    for (const p of files) {
      if (!supported(p) || active.has(p)) continue
      if (scanCount >= 350 || bytes >= 6 * 1024 * 1024) {
        truncated = true
        break
      }
      scanCount++
      const info = load(p)
      if (info) index(p, info)
    }
    for (const { path, info, old } of rows)
      index(path, { ...info, fn: info.fn.filter((f) => old.fn.some((x) => x.hash === f.hash)) })
    for (const { path, info, old } of rows) {
      index(path, { ...info, fn: info.fn.filter((f) => !old.fn.some((x) => x.hash === f.hash)) }, true)
    }
    if (!truncated && !skipped.length)
      for (const { path, info, old } of rows)
        for (const dep of info.deps) {
          if (!old.deps.includes(dep) && ![...imports].some((s) => s === dep || s.startsWith(dep + '/')))
            findings.push({ rule: 'dependency-without-import', path, line: 1, name: dep })
        }
  }
  // Estimate non-overlapping source spans. This is not a provider billing counter.
  let chars = 0
  const end = new Map()
  for (const f of findings.filter((f) => f.chars).sort((a, b) => a.start - b.start)) {
    const last = end.get(f.path) ?? 0
    chars += Math.max(0, f.start + f.chars - Math.max(last, f.start))
    end.set(f.path, Math.max(last, f.start + f.chars))
  }
  return {
    status: findings.length
      ? 'review'
      : skipped.length || truncated
        ? 'partial'
        : changes.length
          ? 'no_findings'
          : 'clean',
    mode: 'static',
    base,
    changes,
    findings: findings.map(({ key, start, chars, ...rest }) => rest),
    estimatedFlaggedTokens: tokens(chars),
    estimateMethod: 'UTF-16 code units / 4, approximate source size only',
    skipped,
    truncated,
    scannedContextFiles: scanCount,
    warning: 'Heuristics only. Review intent and side effects before editing. No tests executed.',
  }
}
