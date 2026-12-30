/** Security boundary: answer an agent's permission request without a human only for one
 *  shell-safe invocation of this Fleet's own CLI, from a closed list, for the leader.
 *  Anything else, and any doubt, goes to the human. Never selects a standing grant. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Fields } from '../types.ts'
import { commands, bool, many, fileText } from '../cli/help.ts'
import { text } from './git.ts'
import { cli } from '../paths.ts'

// Excludes init and repair: a plan names the check commands that audit and finish later run, so a person
// must see it. Excludes user authority (approve, resolve, allow, resume, stop, recover, --once), publication
// (pr create, open, fix) and anything that starts another leader or changes the installation.
// Leader only: its prompt carries the exact argv prefix. Workers call a bare `fleet` from PATH, which this cannot pin.
const allowed: Record<string, string[] | true> = {
  status: true,
  list: true,
  history: true,
  logs: true,
  diff: true,
  discover: true,
  inbox: true,
  ack: true,
  reply: true,
  send: true,
  claim: true,
  dispatch: true,
  finish: true,
  cleanup: true,
  brief: true,
  bind: true,
  verify: true,
  audit: true,
  gate: true,
  handoff: true,
  gates: ['', 'create'],
  pr: ['', 'checks'],
}
const inputKeys = ['CommandLine', 'command_line', 'commandLine', 'command']

// Words only. Quotes may hold text but nothing a shell expands, and nothing joins two commands.
export function tokenize(line: string) {
  const tokens: string[] = []
  let token: string | undefined,
    quote = ''
  for (const ch of line) {
    if (ch === '\n' || ch === '\r' || ch === '\0') return
    if (quote) {
      if (ch === quote) quote = ''
      else if (quote === '"' && /[$`\\!]/.test(ch)) return
      else token += ch
    } else if (ch === '"' || ch === "'") {
      quote = ch
      token ??= ''
    } else if (ch === ' ' || ch === '\t') {
      if (token !== undefined) tokens.push(token)
      token = undefined
    } else if (/[\w@%+=:,./-]/.test(ch)) token = (token ?? '') + ch
    else return
  }
  if (quote) return
  if (token !== undefined) tokens.push(token)
  return tokens
}

// A project uses the parent only for --repo. File arguments must stay
// inside the verified task, even when the parent itself is under /tmp.
function ownFile(file: string | true, root: string, taskRoot?: () => string) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) return false
  const real = (p: string) => {
    try {
      return fs.realpathSync(p)
    } catch {
      return
    }
  }
  try {
    const target = real(file)
    if (!target || !fs.statSync(target).isFile()) return false
    const roots = taskRoot ? [taskRoot()] : [root, os.tmpdir()]
    return roots.some((dir) => {
      const base = real(dir)
      return !!base && target.startsWith(base + path.sep)
    })
  } catch {
    return false
  }
}

function commandLine(request: Fields): string | null | undefined {
  const input = request?.toolCall?.rawInput
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined
  const lines = inputKeys.filter((k) => input[k] !== undefined).map((k) => input[k])
  if (!lines.length) return undefined
  return lines.some((x) => typeof x !== 'string' || x !== lines[0]) ? null : lines[0]
}
function once(request: Fields): string | undefined {
  const options: Fields[] = Array.isArray(request?.options) ? request.options : []
  const grants = options.filter((option) => option?.kind === 'allow_once')
  if (grants.length !== 1) return
  const id = grants[0].optionId
  if (typeof id !== 'string' || !id.trim()) return
  // The native reply carries just the ID. It must identify a single option.
  return options.filter((option) => option?.optionId === id).length === 1 ? id : undefined
}
// The Fleet CLI as a word of its own: `fleet` or a path ending in fleet.ts or fleet.js. A worktree path or a branch name is not one.
const namesFleet = /(?:^|[\s;&|(`$'"=/])fleet(?:\.[tj]s)?(?=$|[\s;&|)`'"])/

// A phone sees the command and reason, never a full tool payload or a shell reconstructed from argv.
export function mobileCommand(request: Fields) {
  const input = request.toolCall?.rawInput
  if (
    request.localOnly ||
    request.toolCall?.kind !== 'execute' ||
    input?.dangerouslyDisableSandbox ||
    input?.run_in_background
  )
    return
  if (
    request.reason !== undefined &&
    (!text(request.reason) ||
      request.reason.length > 1000 ||
      /[\u0080-\u009f\u202a-\u202e\u2066-\u2069]/u.test(request.reason))
  )
    return
  const line = commandLine(request)
  if (
    !text(line) ||
    line.length > 3000 ||
    namesFleet.test(line) ||
    /[\u0080-\u009f\u202a-\u202e\u2066-\u2069]/u.test(line)
  )
    return
  return line
}

/** The automatic policy: allow a request once, like Orca's full access.
 *  This trusts the local agent inside the user's account and relies on delivery gates (audit, gate, pr)
 *  rather than shell parsing as an adversarial sandbox. As a guardrail against accidental shell-wrapped
 *  Fleet calls, a command naming Fleet directly must invoke Fleet alone so FLEET_ROLE stays intact. */
export function autoAllow(request: Fields): string | undefined {
  const line = commandLine(request)
  if (line === null) return
  if (line !== undefined && namesFleet.test(line)) {
    const tokens = tokenize(line)
    if (!tokens || !(tokens[0] === 'fleet' || (tokens[0] === process.execPath && tokens[1] === cli))) return
  }
  return once(request)
}

export function ownCommand(
  request: Fields,
  runName: string,
  root: string,
  taskRoot?: () => string,
): string | undefined {
  const input = request?.toolCall?.rawInput
  if (!input || typeof input !== 'object' || Array.isArray(input)) return
  const lines = inputKeys.filter((k) => input[k] !== undefined).map((k) => input[k])
  if (!lines.length || lines.some((x) => typeof x !== 'string' || x !== lines[0])) return
  const tokens = tokenize(lines[0])
  if (!tokens || tokens[0] !== process.execPath || tokens[1] !== cli) return
  // Read flags as the CLI does: a flag that takes a value owns the next word, so a value can never pose as the command.
  const words: string[] = [],
    flags = new Map<string, string | true>()
  for (let i = 2; i < tokens.length; i++) {
    const t = tokens[i]
    if (t === '-f') {
      if (tokens[++i] !== runName) return
    } else if (t.startsWith('--')) {
      const at = t.indexOf('='),
        key = t.slice(2, at < 0 ? undefined : at)
      if ((flags.has(key) && !many.has(key)) || key === 'help' || key === 'version') return
      const value =
        bool.has(key) || key === 'json' ? (at < 0 ? true : undefined) : at < 0 ? tokens[++i] : t.slice(at + 1)
      if (value === undefined || value === '') return
      if (key === 'run') {
        if (value !== runName) return
      } else if (key === 'repo') {
        if (value !== root) return
      } else flags.set(key, value)
    } else if (t.startsWith('-') && t.length > 1) return
    else words.push(t)
  }
  const [name, second] = words,
    rule = Object.hasOwn(allowed, name) ? allowed[name] : undefined
  if (!rule || !Object.hasOwn(commands, name)) return
  const spec = commands[name],
    sub = spec.children ? (Object.hasOwn(spec.children, second ?? '') ? second : '') : undefined
  if (rule !== true && !rule.includes(sub ?? '')) return
  const known = new Set(['json', ...(sub ? spec.children![sub].flags : spec.flags)])
  for (const [key, value] of flags) {
    const text = key.endsWith('-file') ? key.slice(0, -5) : undefined
    if (key === 'once' || !known.has(text ?? key)) return
    if (text !== undefined && (!fileText.has(text) || !ownFile(value, root, taskRoot))) return
  }
  return once(request)
}
