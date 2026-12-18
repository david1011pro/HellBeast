#!/usr/bin/env node
import { createInterface } from 'node:readline'
import { reduce } from './engine.js'
import { audit, project } from './audit.js'
import { configureHooks } from './install.js'
import { readFileSync } from 'node:fs'
import { posix } from 'node:path'
const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url)))

const send = (result) => process.stdout.write(JSON.stringify(result) + '\n')
const options = {
  repo: process.cwd(),
  keep: [],
  only: [],
  budget: 32,
  timeout: 30000,
  strategy: 'auto',
  confirmations: 1,
}
const [mode, ...args] = process.argv.slice(2)
const usage =
  'hellbeast <install|doctor|uninstall> <codex|claude> OR hellbeast <audit|inspect|reduce|mcp> [--repo ROOT] [--base REF] [--keep PATH] [--only PATH] [--strategy auto|hunks] [--copy-deps] [--summary] [--budget 32] [--confirm 1] [--timeout 30000] [-- EXECUTABLE ARGS...]'
const validBudget = (n) => Number.isInteger(n) && n >= 3 && n <= 1000
function paths(list) {
  if (!Array.isArray(list) || list.some((p) => typeof p !== 'string' || !p.trim()))
    throw Error('invalid_keep')
  return list.map((p) => {
    const path = posix.normalize(p.replaceAll('\\', '/')).replace(/\/+$/, '')
    if (!path || path === '.' || /^(?:\.\.(?:\/|$)|\/|[a-z]:)|[\0*?]/i.test(path))
      throw Error('expected_literal_relative_path')
    return path
  })
}
function configure() {
  if (!['audit', 'inspect', 'reduce', 'mcp'].includes(mode)) throw Error(usage)
  options.inspect = mode === 'inspect'
  while (args.length && args[0] !== '--') {
    const key = args.shift()
    if (key === '--summary') {
      options.summary = true
      continue
    }
    if (key === '--copy-deps') {
      options.copyDeps = true
      continue
    }
    const val = args.shift()
    if (!val) throw Error(usage)
    if (key === '--repo') options.repo = val
    else if (key === '--base') options.baseRef = val
    else if (key === '--keep') options.keep.push(val)
    else if (key === '--only') options.only.push(val)
    else if (key === '--strategy') options.strategy = val
    else if (key === '--confirm') options.confirmations = Number(val)
    else if (key === '--budget') options.budget = Number(val)
    else if (key === '--timeout') options.timeout = Number(val)
    else throw Error(usage)
  }
  options.keep = paths(options.keep)
  options.only = paths(options.only)
  if (
    !validBudget(options.budget) ||
    !['auto', 'hunks'].includes(options.strategy) ||
    !Number.isInteger(options.confirmations) ||
    options.confirmations < 1 ||
    options.confirmations > options.budget - 2 ||
    !Number.isInteger(options.timeout) ||
    options.timeout < 1 ||
    options.timeout > 3600000
  )
    throw Error(usage)
  if (args.length && (args.shift() !== '--' || !args.length)) throw Error(usage)
  if (mode === 'audit' && args.length) throw Error('audit_does_not_run_commands')
  options.command = args
}

const tool = {
  name: 'minimize_patch',
  description:
    'Test smaller subsets of changes in temporary copies. Returns a proposed Git patch against the configured base commit. Never auto-apply it. Review omitted changes and check coverage.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      keep: {
        type: 'array',
        items: { type: 'string' },
        description: 'Additional repository-relative paths to retain',
      },
      summary: { type: 'boolean', description: 'Omit the patch from the response' },
      budget: {
        type: 'integer',
        minimum: 3,
        maximum: 1000,
        description: 'Maximum checks, capped at server configuration',
      },
    },
  },
}
const inspector = {
  name: 'inspect_patch',
  description:
    'List changed files, protected paths and AST edits without executing the acceptance command.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: { keep: tool.inputSchema.properties.keep },
  },
}
const reviewer = {
  name: 'audit_patch',
  description:
    'Review JavaScript and TypeScript changes locally without tests. Flag duplicates, unused bindings, wrapper functions, dependencies and scope drift. Findings are heuristic.',
  inputSchema: inspector.inputSchema,
}
async function serve() {
  const tools = options.command.length ? [inspector, tool, reviewer] : [reviewer]
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    let msg
    try {
      msg = JSON.parse(line)
    } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
      continue
    }
    const response = { jsonrpc: '2.0', id: msg?.id ?? null }
    if (msg?.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      send({ ...response, error: { code: -32600, message: 'Invalid request' } })
      continue
    }
    if (msg.id === undefined) continue
    const { method, params } = msg
    let result
    if (method === 'initialize') {
      const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
      result = {
        protocolVersion: versions.includes(params?.protocolVersion)
          ? params.protocolVersion
          : versions[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'HellBeast', version },
      }
    } else if (method === 'ping') result = {}
    else if (method === 'tools/list') result = { tools }
    else if (method === 'tools/call') {
      const a = params?.arguments ?? {}
      const inspect = params?.name === inspector.name
      const selected = tools.find((t) => t.name === params?.name)
      if (
        !selected ||
        typeof a !== 'object' ||
        Array.isArray(a) ||
        Object.keys(a).some((k) => !Object.hasOwn(selected.inputSchema.properties, k)) ||
        (a.summary !== undefined && typeof a.summary !== 'boolean') ||
        (a.budget !== undefined && (!validBudget(a.budget) || a.budget < options.confirmations + 2))
      ) {
        send({ ...response, error: { code: -32602, message: 'Invalid tool or arguments' } })
        continue
      }
      try {
        const report =
          selected === reviewer
            ? audit(project(options.repo), {
                ...options,
                keep: options.keep.concat(paths(a.keep ?? [])),
              })
            : await reduce({
                ...options,
                inspect,
                summary: options.summary || a.summary,
                keep: options.keep.concat(paths(a.keep ?? [])),
                budget: Math.min(options.budget, a.budget ?? options.budget),
              })
        result = {
          content: [{ type: 'text', text: JSON.stringify(report) }],
          isError: ['original_failed', 'unstable'].includes(report.status),
        }
      } catch (e) {
        result = {
          content: [{ type: 'text', text: JSON.stringify({ status: 'error', message: e.message }) }],
          isError: true,
        }
      }
    } else {
      send({ ...response, error: { code: -32601, message: 'Method not found' } })
      continue
    }
    send({ ...response, result })
  }
}

try {
  if (mode === '--help' || mode === '-h')
    send({
      usage,
      version,
      commands: {
        demo: 'Run the four-finding fixture locally. Use demo --reduce for the test-guided comparison.',
        install:
          'Install automatic review hooks for codex or claude. Use doctor to check settings and uninstall to remove.',
        audit: 'Static review without executing tests or changing files',
        inspect: 'List units without running checks',
        reduce: 'Verify and propose a smaller patch',
        mcp: 'Serve audit_patch over stdio. Supply a check to also enable inspect_patch and minimize_patch',
      },
    })
  else if (mode === '--version' || mode === '-v') send({ name: 'HellBeast', version })
  else if (mode === 'demo') {
    if (args.length && (args.length !== 1 || args[0] !== '--reduce'))
      throw Error('hellbeast demo [--reduce]')
    await import('./demo.js')
  } else if (['install', 'doctor', 'uninstall'].includes(mode)) {
    if (args.length !== 1) throw Error(usage)
    send(configureHooks(mode, args[0]))
  } else {
    configure()
    if (mode === 'mcp') await serve()
    else if (mode === 'audit' || (mode === 'reduce' && !options.command.length))
      send(audit(project(options.repo), options))
    else {
      const report = await reduce(options)
      send(report)
      if (['original_failed', 'unstable'].includes(report.status)) process.exitCode = 1
    }
  }
} catch (e) {
  send({ status: 'error', message: e.message })
  process.exitCode = 2
}
