import { deviceRegistry, type GrantRef } from '../../devices/registry.ts'
import { scope } from '../../devices/scope.ts'
import { originId } from '../../store/db/workspaces/access.ts'
import { workspace } from '../../store/workspace.ts'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { need } from '../../governance/git.ts'
import { directory } from './directory.ts'
import { callDaemon } from './client.ts'
import { maxInput, type Reply, type TerminalCall } from './protocol.ts'

const ids = ['terminalId', 'daemonEpoch']
const writer = [...ids, 'controllerId', 'generation']
const fields: Record<TerminalCall['op'], string[]> = {
  list: [],
  create: ['requestId'],
  lookup: ['requestId'],
  attach: ids,
  stop: ids,
  detach: writer,
  read: writer,
  resize: [...writer, 'cols', 'rows'],
  input: [...writer, 'sequence', 'input'],
  receipt: [...writer, 'sequence'],
}
const identifier = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
function validate(call: TerminalCall) {
  const invalid = 'Invalid terminal request'
  need(call && typeof call.op === 'string' && Object.hasOwn(fields, call.op), invalid)
  const names = fields[call.op]
  need(
    Object.keys(call).length === names.length + 1 &&
      Object.hasOwn(call, 'op') &&
      names.every((k) => Object.hasOwn(call, k)),
    invalid,
  )
  for (const [key, value] of Object.entries(call)) {
    if (key === 'op') continue
    if (key === 'input')
      need(typeof value === 'string' && value.length && Buffer.byteLength(value) <= maxInput, invalid)
    else if (['generation', 'sequence', 'cols', 'rows'].includes(key))
      need(Number.isSafeInteger(value) && value >= 0, invalid)
    else need(typeof value === 'string' && identifier.test(value), invalid)
  }
}

export function terminal(root: string, call: TerminalCall, environment: NodeJS.ProcessEnv, grant?: GrantRef) {
  validate(call)
  const cwd = fs.realpathSync(root)
  const identity = directory(cwd)
  const owner = JSON.stringify(['local', cwd, identity])
  let rootId: string | undefined
  function authorize() {
    if (grant === undefined) return
    const ws = workspace(cwd)
    need(grant.page === grant.origin && grant.workspace === scope(ws, grant.origin), 'Terminal access denied')
    const evidence = deviceRegistry(ws).evidence(grant)
    need(evidence.state !== 'unavailable', 'Terminal authorization unavailable')
    need(
      evidence.state === 'allowed' &&
        evidence.grant.allow.includes('terminal') &&
        evidence.grant.revision === grant.revision,
      'Terminal access denied',
    )
    rootId = originId(ws, rootId)
    const { id, revision } = evidence.grant
    return { id, revision }
  }
  const device = authorize()
  if (!device && call.op === 'create') {
    const ws = workspace(cwd)
    if (ws.root === cwd) rootId = originId(ws)
  }
  if (call.op === 'attach') return attach()
  if (call.op !== 'create') return callDaemon({ owner, rootId, call, device }, authorize)

  async function attach(): Promise<Reply> {
    let result = await callDaemon({ owner, rootId, call, device }, authorize)
    if (result.status !== 'busy' || !result.holder) return result
    // Runtime may have been offline during revocation. Recheck only a
    // contended remote lease, then replace that exact generation atomically.
    const { id, revision, generation } = result.holder
    let active = true
    try {
      active = deviceRegistry()
        .list()
        .some((d) => d.id === id && d.revision === revision && d.allow.includes('terminal'))
    } catch {
      // Missing evidence cannot displace a writer. Its lease is bounded.
    }
    if (!active)
      result = await callDaemon({ owner, rootId, call, device: authorize(), releaseGeneration: generation }, authorize)
    if (result.status === 'busy') return { status: 'busy', retryMs: result.retryMs }
    return result
  }

  const shell = environment.SHELL || '/bin/sh'
  need(path.isAbsolute(shell), 'Invalid login shell')
  fs.accessSync(shell, fs.constants.X_OK)
  const env: Record<string, string> = { HOME: os.homedir(), SHELL: shell, TERM: 'xterm-256color', PWD: cwd }
  for (const k of ['PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'USER', 'LOGNAME']) {
    const value = environment[k]
    if (value !== undefined) env[k] = value
  }
  // A create can wait for Daemon election. Check the same grant again before sending.
  return callDaemon({ owner, rootId, call, device, launch: { cwd, directory: identity, shell, env } }, authorize)
}
