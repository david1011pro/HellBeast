import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, realpathSync, cpSync, lstatSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, relative, isAbsolute, sep, dirname } from 'node:path'
import { supported, plan, rebuild, valid } from './syntax.js'

const limit = 32 * 1024 * 1024
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function stats(patch) {
  let added = 0,
    deleted = 0,
    binary = 0,
    inHunk = false,
    bytes = 0
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) inHunk = false
    else if (line.startsWith('@@ ')) inHunk = true
    else if (line === 'GIT binary patch') binary++
    else if (inHunk && /^[+-]/.test(line)) {
      if (line.startsWith('+')) added++
      else deleted++
      bytes += Buffer.byteLength(line)
    }
  }
  return { added, deleted, binary, bytes }
}

// Reverting a token on an already changed line can make a diff larger.
// Prefer fewer changed lines, then smaller changed text, then fewer units.
function size(patch) {
  const { added, deleted, bytes } = stats(patch)
  return { lines: added + deleted, bytes }
}

function runCheck(command, cwd, timeout) {
  return new Promise((ok, fail) => {
    const env = { ...process.env, GIT_CEILING_DIRECTORIES: dirname(cwd), PWD: cwd, INIT_CWD: cwd }
    for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX'])
      delete env[k]
    const child = spawn(command[0], command.slice(1), {
      cwd,
      env,
      stdio: 'ignore',
      windowsHide: true,
      detached: process.platform !== 'win32',
    })
    let expired = false
    const timer = setTimeout(() => {
      expired = true
      if (process.platform === 'win32') {
        spawnSync('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], {
          windowsHide: true,
          timeout: 2000,
        })
        child.kill('SIGKILL')
      } else {
        try {
          process.kill(-child.pid, 'SIGKILL')
        } catch {}
      }
    }, timeout)
    child.on('error', (e) => {
      clearTimeout(timer)
      fail(e)
    })
    child.on('exit', (code, signal) => {
      clearTimeout(timer)
      if (expired || signal) fail(new Error(expired ? 'check_timeout' : 'check_interrupted'))
      else ok(code)
    })
  })
}

// Preserve Git's binary encoding and make additions, mode changes and deletions atomic.
function parse(patch, names, keep, git, strategy, only) {
  const blocks = patch ? patch.split(/(?=^diff --git )/m) : []
  if (blocks.length !== names.length) throw Error('unsupported_diff')
  return blocks.map((block, i) => {
    const path = names[i]
    const parts = block.split(/(?=^@@ -\d+)/m)
    const split = parts.length > 1 && /^index [0-9a-f]+\.\.[0-9a-f]+ 100(644|755)$/m.test(parts[0])
    const header = split ? parts.shift() : ''
    const pinned =
      /(^|\/)(__tests__|tests?|specs?|fixtures|checks?|\.github|\.vscode|\.husky)(\/|$)|(^|[./_-])(tests?|specs?)([./_-]|$)|(^|\/)(package(-lock)?\.json|[^/]+\.lock|pnpm-lock\.yaml|tsconfig[^/]*\.json|\.gitignore|\.gitattributes)$/i.test(
        path,
      ) ||
      keep.some((p) => path === p || path.startsWith(p + '/')) ||
      (only.length > 0 && !only.some((p) => path === p || path.startsWith(p + '/')))
    let fallback
    if (!pinned && strategy === 'auto' && supported(path)) {
      const hashes = block.match(/^index ([0-9a-f]+)\.\.([0-9a-f]+)(?: (100644|100755))?$/m)
      const mode = hashes?.[3] ?? block.match(/^new file mode (100644|100755)$/m)?.[1]
      if (hashes && mode && !/^0+$/.test(hashes[2]) && !block.includes('\nGIT binary patch\n')) {
        const fresh = /^0+$/.test(hashes[1])
        const original = fresh ? '' : git(['cat-file', 'blob', hashes[1]])
        const modified = git(['cat-file', 'blob', hashes[2]])
        let result
        try {
          result = plan(path, original, modified)
        } catch (e) {
          if (!(e instanceof RangeError)) throw e
          result = { fallback: 'parser_limit' }
        }
        if (result.edits && (fresh || result.edits.length >= parts.length)) {
          return { path, original, mode, block, ast: true, units: result.edits }
        }
        fallback = result.fallback ?? 'finer_git_hunks'
      } else fallback = 'atomic_file'
    }
    return {
      path,
      header,
      fallback,
      units: (split ? parts : [block]).map((body) => ({
        body,
        pinned,
        location: body.match(/^@@ .*? @@/m)?.[0] ?? 'file',
      })),
    }
  })
}

function render(files, selected, git) {
  const updates = []
  const patch = files.map(({ header, units, ast, block, original, path, mode }) => {
    const chosen = units.filter((u) => selected.has(u))
    if (!chosen.length) return ''
    if (ast) {
      if (chosen.length === units.length) return block
      const source = rebuild(original, chosen)
      if (!valid(path, source)) return null
      const hash = git(['hash-object', '-w', '--stdin'], source).trim()
      updates.push(mode + ' ' + hash + '\t' + path + '\0')
      return ''
    }
    // A partial file no longer has the original postimage object ID.
    const prefix = chosen.length === units.length ? header : header.replace(/^index .*?\n/m, '')
    return prefix + chosen.map((u) => u.body).join('')
  })
  if (patch.includes(null)) return false
  const raw = patch.join('')
  if (raw) git(['apply', '--cached', '--whitespace=nowarn', '-'], raw)
  if (updates.length) git(['update-index', '-z', '--index-info'], updates.join(''))
  return true
}

export async function reduce({
  repo,
  command = [],
  keep = [],
  only = [],
  strategy = 'auto',
  baseRef = 'HEAD',
  copyDeps = false,
  budget = 32,
  timeout = 30000,
  inspect = false,
  summary = false,
  confirmations = 1,
}) {
  const started = Date.now()
  const cwd = realpathSync(repo)
  const env = { ...process.env }
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX'])
    delete env[k]
  function git(args, input) {
    const r = spawnSync('git', args, { cwd, env, input, maxBuffer: limit, windowsHide: true })
    if (r.error) throw r.error
    if (r.status !== 0)
      throw Error('git ' + args[0] + ': ' + (r.stderr.toString().slice(-800) || 'git_failed'))
    return decoder.decode(r.stdout)
  }
  if (git(['rev-parse', '--show-prefix']).trim()) throw Error('use_repository_root')
  if (git(['ls-files', '-u'])) throw Error('resolve_merge_conflicts_first')
  if (git(['config', '--get', '--default=false', 'core.sparseCheckout']).trim() === 'true')
    throw Error('sparse_checkout_unsupported')
  const head = git(['rev-parse', '--verify', 'HEAD']).trim()
  const base =
    baseRef === 'HEAD'
      ? head
      : git(['rev-parse', '--verify', '--end-of-options', baseRef + '^{commit}']).trim()
  const modules = join(cwd, 'node_modules')
  if (copyDeps && !inspect && !lstatSync(modules, { throwIfNoEntry: false })?.isDirectory())
    throw Error('missing_node_modules')
  const objects = resolve(cwd, git(['rev-parse', '--git-path', 'objects']).trim())
  // Windows packaged-app virtual temp paths can break Git's atomic index rename.
  const scratch = resolve(
    process.env.HELLBEAST_TMP || (tmpdir().includes('#!sandbox.') ? dirname(cwd) : tmpdir()),
  )
  const rel = relative(cwd, realpathSync(scratch))
  if (!(isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)))
    throw Error('temp_directory_inside_repo')
  const temp = mkdtempSync(join(scratch, 'hellbeast-'))
  try {
    env.GIT_INDEX_FILE = join(temp, 'index').replaceAll('\\', '/')
    env.GIT_OBJECT_DIRECTORY = join(temp, 'objects').replaceAll('\\', '/')
    mkdirSync(env.GIT_OBJECT_DIRECTORY)
    env.GIT_ALTERNATE_OBJECT_DIRECTORIES = objects.replaceAll('\\', '/')
    const snapshot = () => {
      git(['read-tree', head])
      git(['add', '-A', '--', '.'])
      return git(['write-tree']).trim()
    }
    const tree = snapshot()
    const diff = ['diff', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color', base, tree]
    const names = git([...diff, '--name-only', '-z'])
      .split('\0')
      .slice(0, -1)
    if (!names.length) return { status: 'clean', base, head }
    const makePatch = (target) =>
      git([
        ...diff.slice(0, -1),
        target,
        '--binary',
        '--full-index',
        '--src-prefix=a/',
        '--dst-prefix=b/',
        '-U3',
        '--output-indicator-new=+',
        '--output-indicator-old=-',
        '--output-indicator-context= ',
      ])
    const patch = makePatch(tree)
    if (
      /^(?:new file mode |deleted file mode |old mode |new mode |index \S+ )(?:120000|160000)$/m.test(
        patch,
      )
    )
      throw Error('changed_links_or_submodules_unsupported')
    const fixed = [
      ...keep,
      ...command
        .map((arg) => relative(cwd, resolve(cwd, arg)).split(sep).join('/'))
        .filter((p) => names.includes(p)),
    ]
    const files = parse(patch, names, fixed, git, strategy, only)
    const units = files.flatMap((f) => f.units)
    const details = ({ location, kind, action }) => ({ location, kind, action })
    const analysis = files.map((f) => ({
      path: f.path,
      method: f.units[0].pinned ? 'pinned' : f.ast ? 'ast' : 'git',
      fallback: f.fallback,
      count: f.units.length,
      edits: inspect ? f.units.map(details) : undefined,
    }))
    const pinned = files.filter((f) => f.units[0].pinned).map((f) => f.path)
    if (inspect)
      return {
        status: 'inspected',
        base,
        head,
        tree,
        analysis,
        pinned,
        originalUnits: units.length,
        original: stats(patch),
      }
    let selected = new Set(units)
    const optional = () => units.filter((u) => !u.pinned && selected.has(u))
    let runs = 0,
      rejectedSyntax = 0,
      rejectedLarger = 0,
      candidateTree
    let best = size(patch)
    const tried = new Map()
    async function check(ids, expected, force = false) {
      git(['read-tree', base])
      if (!render(files, ids, git)) {
        rejectedSyntax++
        return 1
      }
      const actual = git(['write-tree']).trim()
      if (expected && actual !== expected) throw Error('snapshot_roundtrip_failed')
      if (!force && tried.has(actual)) {
        return tried.get(actual)
      }
      const dir = join(temp, 'trial-' + ++runs)
      mkdirSync(dir)
      try {
        git(['checkout-index', '--all', '--prefix=' + dir.replaceAll('\\', '/') + '/'])
        if (copyDeps) {
          const target = join(dir, 'node_modules')
          if (existsSync(target)) throw Error('tracked_node_modules')
          cpSync(modules, target, {
            recursive: true,
            verbatimSymlinks: true,
            force: false,
            errorOnExist: true,
          })
        }
        const code = await runCheck(command, dir, timeout)
        tried.set(actual, code)
        return code
      } finally {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
      }
    }
    candidateTree = tree
    const exitCode = await check(selected, tree)
    if (exitCode !== 0) return { status: 'original_failed', exitCode, base, runs }
    // Try whole groups first, then individual hunks. Reserve a fresh confirmation run.
    let width = optional().length
    const available = () => runs < budget - confirmations && rejectedSyntax < budget
    while (width && available()) {
      const ids = optional()
      let changed = false
      for (let i = 0; i < ids.length && available(); i += width) {
        const trial = new Set(selected)
        for (const id of ids.slice(i, i + width)) trial.delete(id)
        if ((await check(trial)) === 0) {
          const target = git(['write-tree']).trim()
          const current = size(makePatch(target))
          if (
            current.lines > best.lines ||
            (current.lines === best.lines && current.bytes > best.bytes)
          ) {
            rejectedLarger++
            continue
          }
          best = current
          candidateTree = target
          selected = trial
          changed = true
        }
      }
      if (!optional().length || (width === 1 && !changed)) break
      width = Math.max(1, Math.floor(width / 2))
    }
    for (let i = 0; i < confirmations; i++) {
      if ((await check(selected, candidateTree, true)) !== 0) return { status: 'unstable', base, runs }
    }
    const proposal = makePatch(candidateTree)
    git(['read-tree', base])
    if (proposal) git(['apply', '--cached', '--whitespace=nowarn', '-'], proposal)
    if (git(['write-tree']).trim() !== candidateTree) throw Error('proposal_roundtrip_failed')
    if (snapshot() !== tree || git(['rev-parse', 'HEAD']).trim() !== head)
      throw Error('workspace_changed')
    return {
      status:
        selected.size === units.length
          ? 'unchanged'
          : optional().length
            ? 'reduced'
            : 'check_does_not_require_optional_changes',
      base,
      head,
      tree,
      candidateTree,
      runs,
      budgetReached: runs >= budget,
      rejectedSyntax,
      rejectedLarger,
      original: stats(patch),
      proposed: stats(proposal),
      durationMs: Date.now() - started,
      confirmations,
      analysis,
      originalUnits: units.length,
      retainedUnits: selected.size,
      pinned,
      omitted: files.flatMap((f) =>
        f.units.filter((u) => !selected.has(u)).map((u) => ({ path: f.path, ...details(u) })),
      ),
      warning:
        'Only the supplied check passed. Omitted changes may still be necessary. Review before use.',
      patch: summary ? undefined : proposal,
    }
  } finally {
    rmSync(temp, { recursive: true, force: true, maxRetries: 3 })
  }
}
