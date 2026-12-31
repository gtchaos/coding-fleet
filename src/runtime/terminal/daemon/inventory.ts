import { createHash, randomUUID } from 'node:crypto'
import { grantReaderVersion, deviceRegistry, type GrantRef } from '../../../devices/registry.ts'
import type { IPty } from '@lydell/node-pty'
import { need } from '../../../governance/git.ts'
import {
  type Controller,
  type Request,
  type Reply,
  type TerminalInfo,
  receiptMs,
  maxInput,
  maxShells,
  leaseMs,
} from '../protocol.ts'
import { launchShell, viewport } from './pty.ts'

type Shell = {
  owner: string
  grant?: GrantRef
  checkTimer?: NodeJS.Timeout
  info: TerminalInfo
  generation: number
  writer?: Controller & { until: number; next: number }
  screen: ReturnType<typeof viewport> | undefined
  stop(): void
  expires?: number
}
type Create = { fingerprint: string; shell?: Shell; expires?: number }
type Receipt = { digest: string; status: 'accepted' | 'refused' | 'unknown'; expires: number }

const hash = (data: string) => createHash('sha256').update(data).digest('hex')

export function inventory(daemonEpoch: string, now = () => performance.now(), spawn = launchShell) {
  const grants = deviceRegistry()
  function inspect(shell: Shell) {
    if (!shell.grant || shell.info.state !== 'running') return
    const evidence = grants.evidence(shell.grant)
    clearTimeout(shell.checkTimer)
    const delay = evidence.state === 'allowed' ? Math.min(1000, evidence.grant.expires - Date.now()) : 1000
    shell.checkTimer = setTimeout(() => inspect(shell), Math.max(1, delay)).unref()
    if (evidence.state === 'unavailable') return
    if (evidence.state === 'denied' || !evidence.grant.allow.includes('terminal')) {
      shell.stop()
      return
    }
    if (shell.grant.revision !== evidence.grant.revision) {
      shell.grant.revision = evidence.grant.revision
      shell.writer = undefined
    }
  }
  const shells = new Map<string, Shell>()
  const creates = new Map<string, Create>()
  const writes = new Map<string, Receipt>()
  function sweep() {
    const at = now()
    for (const [key, write] of writes) if (write.expires <= at) writes.delete(key)
    for (const [key, create] of creates) if ((create.expires ?? Infinity) <= at) creates.delete(key)
    for (const [key, shell] of shells) {
      if ((shell.expires ?? Infinity) <= at) shells.delete(key)
      else if (shell.writer && shell.writer.until <= at) shell.writer = undefined
    }
    return !creates.size && !writes.size && !shells.size
  }
  function create(request: Request, key: string): Reply {
    const launch = request.launch
    need(launch, 'Missing shell launch')
    const fingerprint = hash(
      JSON.stringify([launch.cwd, launch.directory, launch.shell, Object.entries(launch.env).sort()]),
    )
    const prior = creates.get(key)
    if (prior) {
      need(prior.fingerprint === fingerprint, 'Terminal request changed')
      return prior.shell ? { status: 'ready', ...prior.shell.info } : { status: 'failed' }
    }
    need(
      creates.size < 128 && [...shells.values()].filter((s) => s.info.state !== 'exited').length < maxShells,
      'Terminal limit reached',
    )
    const receipt: Create = { fingerprint }
    creates.set(key, receipt)
    let child: IPty
    try {
      child = spawn(launch)
    } catch {
      receipt.expires = now() + receiptMs
      return { status: 'failed' }
    }
    let force: NodeJS.Timeout | undefined
    const info: TerminalInfo = { daemonEpoch, terminalId: randomUUID(), pid: child.pid, state: 'running' }
    const shell: Shell = {
      owner: request.owner,
      grant: request.grant && { ...request.grant },
      info,
      generation: 0,
      screen: undefined,
      stop() {
        if (info.state !== 'running') return
        info.state = 'stopping'
        shell.writer = undefined
        const signal = (name: string) => {
          if (info.state !== 'stopping') return
          try {
            child.kill(name)
          } catch {
            /* Retain the reservation until exit is confirmed. */
          }
        }
        force = setTimeout(() => signal('SIGKILL'), 1500)
        signal('SIGHUP')
      },
    }
    shells.set(info.terminalId, shell)
    child.onExit(() => {
      clearTimeout(force)
      clearTimeout(shell.checkTimer)
      info.state = 'exited'
      shell.writer = undefined
      shell.screen = undefined
      shell.expires = receipt.expires = now() + receiptMs
    })
    try {
      need(child.pid > 0 && child.cols === 80 && child.rows === 26, 'Terminal unavailable')
      shell.screen = viewport(child, shell.stop)
      shell.screen.snapshot()
    } catch {
      shell.stop()
      return { status: 'failed' }
    }
    if (shell.grant) inspect(shell)
    receipt.shell = shell
    return { status: 'ready', ...info }
  }
  function execute(request: Request): Reply {
    sweep()
    const { call: a, owner, grant } = request
    if (grant !== undefined) {
      const evidence = grants.evidence(grant)
      need(evidence.state !== 'unavailable', 'Terminal authorization unavailable')
      need(
        evidence.state === 'allowed' &&
          evidence.grant.allow.includes('terminal') &&
          evidence.grant.revision === grant.revision,
        'Terminal access denied',
      )
    }
    function visible(shell: Shell) {
      return shell.owner === owner && (!grant || shell.grant?.id === grant.id)
    }
    if (request.inventory) {
      need(owner === '' && !grant && a.op === 'list', 'Invalid terminal inventory request')
      return {
        status: 'inventory',
        grants: grantReaderVersion,
        active: [...shells.values()].filter((s) => s.info.state !== 'exited').length,
      }
    }
    if (a.op === 'list')
      return {
        status: 'list',
        items: [...shells.values()].filter((s) => visible(s) && s.info.state !== 'exited').map((s) => ({ ...s.info })),
      }
    if (a.op === 'create' || a.op === 'lookup') {
      const key = JSON.stringify([owner, grant?.id, a.requestId])
      if (a.op === 'create') return create(request, key)
      const found = creates.get(key)
      return !found
        ? { status: 'unknown' }
        : found.shell
          ? { status: 'ready', ...found.shell.info }
          : { status: 'failed' }
    }
    need('terminalId' in a && a.daemonEpoch === daemonEpoch, 'Terminal lost')
    const shell = shells.get(a.terminalId)
    need(shell && visible(shell) && (grant || !shell.grant || a.op === 'stop'), 'Terminal unavailable')
    if (grant && grant.revision !== shell.grant?.revision) {
      inspect(shell)
      need(grant.revision === shell.grant?.revision, 'Terminal access denied')
    }
    if (a.op === 'stop') shell.stop()
    let key = ''
    if (a.op === 'input' || a.op === 'receipt') {
      need(Number.isSafeInteger(a.sequence) && a.sequence >= 0, 'Invalid terminal sequence')
      key = JSON.stringify([a.terminalId, a.controllerId, a.generation, a.sequence])
      const prior = writes.get(key)
      if (a.op === 'receipt') return { status: prior?.status ?? 'unknown' }
    }
    if (shell.info.state !== 'running') return { status: shell.info.state }
    const screen = shell.screen
    need(screen, 'Terminal unavailable')
    const writer = shell.writer
    if (a.op === 'attach') {
      if (writer) return { status: 'busy', retryMs: Math.max(1, Math.ceil(writer.until - now())) }
      const controller = {
        controllerId: randomUUID(),
        generation: ++shell.generation,
        terminalId: a.terminalId,
        daemonEpoch,
      }
      const view = screen.snapshot()
      shell.writer = { ...controller, until: now() + leaseMs, next: 0 }
      return { status: 'attached', ...controller, ...view, leaseMs, renewMs: leaseMs / 3, next: 0 }
    }
    need(
      'controllerId' in a && writer && writer.generation === a.generation && writer.controllerId === a.controllerId,
      'Stale terminal attachment',
    )
    if (a.op === 'detach') {
      shell.writer = undefined
      return { status: 'detached' }
    }
    if (a.op === 'input') {
      const prior = writes.get(key)
      if (prior) {
        need(prior.digest === hash(a.input), 'Terminal input changed')
        return { status: prior.status }
      }
      need(a.sequence === writer.next, 'Stale terminal input')
      need(writes.size < 4096, 'Terminal input busy')
      const item: Receipt = { status: 'unknown', digest: hash(a.input), expires: now() + receiptMs }
      writes.set(key, item)
      writer.next++
      writer.until = now() + leaseMs
      try {
        item.status =
          a.input.length && Buffer.byteLength(a.input) <= maxInput && screen.write(a.input) ? 'accepted' : 'refused'
      } catch {
        /* The PTY may have received the input. Never resend it. */
      }
      return { status: item.status }
    }
    if (a.op === 'resize') screen.resize(a.cols, a.rows)
    else need(a.op === 'read', 'Unknown terminal operation')
    writer.until = now() + leaseMs
    return { status: 'screen', ...screen.snapshot(), next: writer.next }
  }
  return { execute, sweep }
}
