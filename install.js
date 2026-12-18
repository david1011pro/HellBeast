import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  rmSync,
  lstatSync,
  copyFileSync,
  constants,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'

const marker = '--hellbeast-review-v1'
export const hookScript = fileURLToPath(new URL('./hooks.js', import.meta.url))
const events = ['UserPromptSubmit', 'PreToolUse', 'Stop']

export function hookCommand(client) {
  const paths = [process.execPath, hookScript]
  if (paths.some((p) => /["$%\x60!\r\n]/.test(p))) throw Error('unsupported_install_path')
  const [node, file] = paths.map((p) => '"' + p.replaceAll('\\', '/') + '"')
  const prefix = process.platform === 'win32' ? (client === 'codex' ? '& ' + node : 'node') : node
  return prefix + ' ' + file + ' ' + marker
}

function target(client) {
  const home = homedir()
  return client === 'codex'
    ? join(process.env.CODEX_HOME || join(home, '.codex'), 'hooks.json')
    : join(process.env.CLAUDE_CONFIG_DIR || join(home, '.claude'), 'settings.json')
}
export function configureHooks(action, client) {
  if (!['codex', 'claude'].includes(client)) throw Error('expected_codex_or_claude')
  const path = resolve(target(client))
  const meta = lstatSync(path, { throwIfNoEntry: false })
  if (meta && !meta.isFile()) throw Error('unsafe_settings_file')
  const original = meta ? readFileSync(path, 'utf8') : '{}'
  const cfg = JSON.parse(original.replace(/^\uFEFF/, ''))
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) throw Error('invalid_settings')
  cfg.hooks ??= {}
  if (!cfg.hooks || typeof cfg.hooks !== 'object' || Array.isArray(cfg.hooks))
    throw Error('invalid_hooks')
  const command = hookCommand(client)
  const managed = (h) => typeof h.command === 'string' && h.command.endsWith('/hooks.js" ' + marker)
  const present = []
  let modified = false
  for (const event of events) {
    const groups = cfg.hooks[event] ?? []
    if (!Array.isArray(groups) || !groups.every((g) => Array.isArray(g.hooks)))
      throw Error('invalid_hook_groups')
    const matching = groups.flatMap((g) => g.hooks).filter(managed)
    if (matching.length === 1 && matching[0].command === command) present.push(event)
    if (
      action === 'doctor' ||
      (action === 'install' && present.includes(event)) ||
      (action === 'uninstall' && !matching.length)
    )
      continue
    const next = groups.flatMap((g) => {
      const hooks = g.hooks.filter((h) => !managed(h))
      return hooks.length === g.hooks.length ? [g] : hooks.length ? [{ ...g, hooks }] : []
    })
    if (action === 'install') {
      const matcher = event === 'PreToolUse' ? { matcher: '^(Edit|Write|apply_patch)$' } : {}
      next.push({ ...matcher, hooks: [{ type: 'command', command, timeout: 15 }] })
    }
    if (next.length) cfg.hooks[event] = next
    else delete cfg.hooks[event]
    modified = true
  }
  if (!modified)
    return {
      client,
      path,
      configured: present.length === events.length,
      changed: false,
      events: present,
    }
  mkdirSync(dirname(path), { recursive: true })
  const tmp = path + '.hellbeast-' + randomUUID()
  const backup = meta ? path + '.before-hellbeast-' + Date.now() + '.bak' : undefined
  try {
    writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
    if (meta) {
      if (readFileSync(path, 'utf8') !== original) throw Error('settings_changed')
      copyFileSync(path, backup, constants.COPYFILE_EXCL)
      renameSync(tmp, path)
    } else copyFileSync(tmp, path, constants.COPYFILE_EXCL)
  } finally {
    rmSync(tmp, { force: true })
  }
  return {
    client,
    path,
    configured: action === 'install',
    changed: true,
    backup,
    events: action === 'install' ? events : [],
  }
}
