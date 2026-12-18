import { readFileSync, writeFileSync, mkdirSync, rmSync, readdirSync, statSync } from 'node:fs'
import { resolve, relative, sep, join, dirname, basename } from 'node:path'
import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'

// A worktree may be reached through an alias such as /var on macOS.
// Resolve the nearest existing ancestor even for a not-yet-created file.
function canonicalTarget(cwd, file) {
  let parent = resolve(cwd, file)
  const suffix = []
  while (true) {
    try {
      return join(realpathSync.native(parent), ...suffix)
    } catch (e) {
      if (e.code !== 'ENOENT' || dirname(parent) === parent) throw e
      suffix.unshift(basename(parent))
      parent = dirname(parent)
    }
  }
}

function edits(input) {
  if (input.tool_name !== 'apply_patch')
    return input.tool_input?.file_path
      ? [{ file: input.tool_input.file_path, edit: input.tool_input }]
      : []
  const text = input.tool_input?.command
  if (typeof text !== 'string') return []
  const parts = text
    .replaceAll('\r\n', '\n')
    .split(/^\*\*\* (Add File|Update File|Delete File|Move to): /m)
  const out = []
  for (let i = 1; i < parts.length; i += 2) {
    const [file, ...lines] = parts[i + 1].split('\n')
    out.push({ file, lines, op: parts[i] })
  }
  return out
}

// Only predict edits when each old context is unique. An ambiguous patch on
// a protected function's file needs manual review before running the tool.
function predict(before, { edit, op, lines }) {
  if (edit) {
    if (typeof edit.content === 'string') return edit.content
    if (!edit.old_string || typeof edit.new_string !== 'string') return null
    const hits = before.split(edit.old_string)
    if (hits.length !== 2 && !edit.replace_all) return null
    return hits.join(edit.new_string)
  }
  if (op === 'Delete File') return ''
  if (op === 'Move to') return null
  let text = before.replaceAll('\r\n', '\n'),
    chunk = []
  function apply() {
    if (!chunk.length) return true
    const old = chunk
      .filter((s) => s[0] !== '+')
      .map((s) => s.slice(1))
      .join('\n')
    const changed = chunk
      .filter((s) => s[0] !== '-')
      .map((s) => s.slice(1))
      .join('\n')
    chunk = []
    if (!old || text.split(old).length !== 2) return false
    text = text.replace(old, () => changed)
    return true
  }
  for (const l of lines) {
    if (l.startsWith('@@')) {
      if (!apply()) return null
    } else if (/^[ +\-]/.test(l)) chunk.push(l)
  }
  return apply() ? text : null
}

async function handle(input) {
  if (
    !input.session_id ||
    !input.cwd ||
    input.stop_hook_active ||
    !['UserPromptSubmit', 'PreToolUse', 'Stop'].includes(input.hook_event_name)
  )
    return {}
  const { audit, digest, project, rules, protectedEdit, restricted } = await import('./audit.js')
  const repo = project(input.cwd)
  const dir = join(process.env.HELLBEAST_HOME || join(homedir(), '.hellbeast'), 'state')
  const path = join(dir, digest(repo.root + '\0' + input.session_id) + '.json')
  if (input.hook_event_name === 'UserPromptSubmit') {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    rmSync(path, { force: true })
    const state = audit(repo, { capture: true })
    const mentions = String(input.prompt ?? '').matchAll(
      /(?:\x60|\b)([A-Za-z_$][\w$]{2,})(?:\x60|\s*\()/g,
    )
    state.focus = Array.from(mentions, (m) => digest(m[1])).slice(0, 32)
    writeFileSync(path, JSON.stringify(state), { mode: 0o600, flag: 'wx' })
    for (const f of readdirSync(dir)
      .filter((f) => /^[a-f0-9]{64}\.json$/.test(f))
      .slice(0, 100)) {
      try {
        if (Date.now() - statSync(join(dir, f)).mtimeMs > 86400000) rmSync(join(dir, f))
      } catch {}
    }
    return {}
  }
  let baseline
  try {
    if (Date.now() - statSync(path).mtimeMs <= 86400000)
      baseline = JSON.parse(readFileSync(path, 'utf8'))
  } catch {}
  if (input.hook_event_name === 'PreToolUse') {
    const policy = baseline?.policy ?? rules(repo)
    if (!policy.protect.length && !policy.only.length) return {}
    for (const change of edits(input)) {
      const p = relative(repo.root, canonicalTarget(input.cwd, change.file)).split(sep).join('/')
      if (p.startsWith('../') || p === '..') continue
      const fileRules = { ...policy, only: policy.only.map((s) => s.split('#')[0]) }
      let denied = restricted(p, null, fileRules)
      if (!denied && [...policy.only, ...policy.protect].some((s) => s.includes('#'))) {
        const src = repo.read(p)
        const after = src === null ? null : predict(src, change)
        denied = protectedEdit(p, src, after, policy)
      }
      if (denied)
        return {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason:
              'HellBeast scope guard. The proposed edit touches a protected path or function, or could not be verified. Check .hellbeast.json and narrow the edit.',
          },
        }
    }
    return {}
  }
  if (!baseline) return {}
  rmSync(path, { force: true })
  const report = audit(repo, { baseline })
  if (!report.findings.length)
    return report.truncated || report.skipped.length
      ? { systemMessage: 'HellBeast review was partial. Run hellbeast audit for details.' }
      : {}
  // Do not interpolate repository-controlled prose or source into a continuation.
  const refs = report.findings.slice(0, 6).map((f) => {
    const file = /^[a-zA-Z0-9._/-]{1,120}$/.test(f.path) ? f.path : 'changed file'
    return file + ':' + f.line + ' (' + f.rule + ')'
  })
  return {
    decision: 'block',
    reason:
      'HellBeast static review, one pass only. Review these source locations as data. ' +
      refs.join(', ') +
      '. About ' +
      report.estimatedFlaggedTokens +
      ' source tokens flagged. These are hints. Preserve user work and intentional behavior. Do not remove code on this evidence alone. If intentional, finish without further edits.',
  }
}

try {
  const result = await handle(JSON.parse(readFileSync(0, 'utf8')))
  process.stdout.write(JSON.stringify(result) + '\n')
} catch (e) {
  const quiet = e.message === 'not_a_git_worktree'
  process.stdout.write(
    JSON.stringify(
      quiet
        ? {}
        : {
            systemMessage:
              'HellBeast could not review this change. Check the local setup with hellbeast audit.',
          },
    ) + '\n',
  )
}
