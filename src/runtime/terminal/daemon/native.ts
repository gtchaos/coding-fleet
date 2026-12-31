import type { ChildEvidence } from '../../../types.ts'
import fs from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { loadPty } from '../../../terminal/pty.ts'
import { terminalScreen } from '../../../terminal/screen.ts'
import { need } from '../../../governance/git.ts'
import { acquireAgentAccess } from '../../agent-access.ts'
import { directory } from '../directory.ts'
import { leaseMs, maxFrame, receiptMs } from '../protocol.ts'
import type { NativeRequest, NativeReply, NativeLaunch, PaneSize, NativeExit, PaneFrame } from '../native.ts'
import { canWrite } from './pty.ts'

interface Controller {
  id: string
  generation: number
  until: number
  next: number
}
interface LivePane extends ChildEvidence {
  screen: ReturnType<typeof terminalScreen>
  writable(bytes: number): boolean
  size: PaneSize
  revision: number
  frame?: PaneFrame
  stopping?: true
  controller?: Controller
}
interface Reservation {
  failed?: true
  stop?: () => void
  terminalId: string
  fingerprint: string
  generation: number
  live?: LivePane
  exit?: NativeExit
  expires?: number
}

function checkSize([cols, rows, focus]: PaneSize) {
  need(
    Number.isSafeInteger(cols) &&
      Number.isSafeInteger(rows) &&
      cols >= 2 &&
      cols <= 300 &&
      rows > 0 &&
      rows <= 120 &&
      typeof focus === 'boolean',
    'Invalid pane size',
  )
}
function frame(pane: LivePane) {
  if (pane.frame?.revision === pane.revision) return pane.frame
  const lines = pane.screen.render(...pane.size)
  const next = { revision: pane.revision, cols: pane.size[0], lines }
  need(Buffer.byteLength(JSON.stringify(next)) < maxFrame - 1024, 'Native terminal frame too large')
  return (pane.frame = next)
}
function launch(launch: NativeLaunch, record: Reservation, release: () => void) {
  const { argv, cwd, env, size } = launch
  checkSize(size)
  need(
    fs.realpathSync(cwd) === cwd && directory(cwd) === launch.directory && fs.statSync(cwd).isDirectory(),
    'Checkout changed',
  )
  const startedAt = new Date().toISOString()
  const child = loadPty().spawn(argv[0], argv.slice(1), {
    cols: size[0],
    rows: size[1],
    cwd,
    env,
    name: 'xterm-256color',
  })
  const pid = child.pid
  let stopping = false
  function stop() {
    if (stopping || record.exit) return
    stopping = true
    if (record.live) record.live.stopping = true
    try {
      child.kill()
    } catch {
      /* Only a confirmed exit can release this reservation. */
    }
    setTimeout(() => {
      if (!record.exit)
        try {
          child.kill('SIGKILL')
        } catch {}
    }, 1500).unref()
  }
  child.onExit(({ exitCode, signal }) => {
    record.live = undefined
    record.stop = undefined
    record.exit = { pid, startedAt, exitCode, signal }
    release()
  })
  try {
    const writable = (bytes: number) => canWrite(child, bytes)
    const screen = terminalScreen(
      child,
      () => {
        if (record.live) record.live.revision++
      },
      { failed: stop, canWrite: writable },
    )
    record.live = { pid, startedAt, screen, size, writable, revision: 0 }
  } catch {
    // The process exists even if the parser cannot start. Keep the lock and
    // leave lookup unresolved until onExit supplies the evidence.
    stop()
  }
  return stop
}

export function nativePanes(epoch: string, now = () => performance.now()) {
  const records = new Map<string, Reservation>()
  // Reject a duplicate launch even after its exit receipt is retired.
  // The epoch cannot accept more IDs until the Daemon drains.
  const retired = new Set<string>()
  let children = 0
  let unlock: (() => void) | undefined
  function release() {
    if (--children === 0) {
      unlock?.()
      unlock = undefined
    }
  }
  function sweep() {
    for (const [id, row] of records)
      if (row.expires !== undefined && row.expires <= now()) {
        records.delete(id)
        retired.add(id)
      }
    return records.size === 0
  }
  function execute(req: NativeRequest): NativeReply {
    sweep()
    const { reservationId, terminalId, daemonEpoch } = req
    need(
      daemonEpoch === epoch && [reservationId, terminalId].every((id) => /^[a-f0-9-]{36}$/.test(id)),
      'Invalid native terminal binding',
    )
    let row = records.get(reservationId)
    need(!row || row.terminalId === terminalId, 'Native terminal changed')
    if (req.op === 'launch') {
      const fingerprint = createHash('sha256').update(JSON.stringify(req.launch)).digest('hex')
      if (row) need(row.fingerprint === fingerprint, 'Native launch changed')
      else {
        if (retired.has(reservationId)) return { status: 'unknown' }
        if (records.size >= 128 || retired.size >= 4096 || children >= 8) return { status: 'busy' }
        row = { terminalId, fingerprint, generation: 0 }
        records.set(reservationId, row)
        try {
          unlock ??= acquireAgentAccess('shared')
          children++
          row.stop = launch(req.launch, row, release)
        } catch {
          if (unlock) release()
          row.failed = true
          row.expires = now() + receiptMs
        }
      }
    }
    if (!row) return { status: 'unknown' }
    if (row.failed) return { status: 'failed' }
    if (row.exit) {
      if (req.op === 'settled') row.expires ??= now() + receiptMs
      return { status: 'exited', ...row.exit }
    }
    const pane = row.live
    if (!pane) return { status: 'unknown' }
    if (req.op === 'launch' || req.op === 'lookup')
      return { status: 'running', pid: pane.pid, startedAt: pane.startedAt }
    need(req.op !== 'settled', 'Native terminal still running')
    if (pane.stopping) return { status: 'stopping' }
    const writer = pane.controller
    if (req.op === 'attach') {
      if (writer && writer.until > now()) return { status: 'busy' }
      const snapshot = frame(pane)
      const generation = ++row.generation,
        controllerId = randomUUID()
      pane.controller = { generation, id: controllerId, next: 0, until: now() + leaseMs }
      return { status: 'attached', ...snapshot, terminalId, daemonEpoch, controllerId, generation, leaseMs }
    }
    need(
      'controllerId' in req &&
        writer &&
        writer.until > now() &&
        writer.id === req.controllerId &&
        writer.generation === req.generation,
      'Stale native controller',
    )
    if (req.op === 'detach') {
      pane.controller = undefined
      return { status: 'detached' }
    }
    writer.until = now() + leaseMs
    if (req.op === 'read') return { status: 'frame', ...frame(pane) }
    need(req.op === 'command' && req.sequence === writer.next, 'Unexpected native command')
    const cmd = req.command
    if ('input' in cmd) {
      const bytes = Buffer.byteLength(cmd.input)
      need(bytes <= 65536 && pane.writable(bytes), 'Native terminal input full')
      writer.next++
      pane.screen.input(cmd.input)
    } else if ('size' in cmd) {
      checkSize(cmd.size)
      writer.next++
      pane.size = cmd.size
      pane.revision++
      frame(pane)
    } else if ('scroll' in cmd) {
      need(Number.isSafeInteger(cmd.scroll), 'Invalid scroll')
      writer.next++
      pane.screen.scroll(cmd.scroll)
    } else {
      need(cmd.stop === true, 'Invalid native command')
      writer.next++
      row.stop?.()
      return { status: 'stopping' }
    }
    return { status: 'accepted' }
  }
  return { execute, sweep, count: () => children }
}
