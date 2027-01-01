import { acquire } from '../../store/lock.ts'
import { createConnection } from 'node:net'
import fs from 'node:fs'
import { spawn } from 'node:child_process'
import os from 'node:os'
import { setTimeout as wait } from 'node:timers/promises'
import { entryPoint } from '../../paths.ts'
import { need } from '../../governance/git.ts'
import { discover, election, terminalDirectory } from './endpoint.ts'
import { maxFrame, protocolVersion, type Request, type Reply } from './protocol.ts'

import type { NativeRequest, NativeReply } from './native.ts'

type Peer = NonNullable<ReturnType<typeof discover>>
function exchange(owner: Peer, request: Request): Promise<Reply>
function exchange(owner: Peer, request: { native: NativeRequest }): Promise<NativeReply>
async function exchange(owner: Peer, request: Request | { native: NativeRequest }): Promise<Reply | NativeReply> {
  const socket = fs.lstatSync(owner.socket)
  need(socket.isSocket() && socket.uid === process.getuid?.() && !(socket.mode & 0o077), 'Unsafe terminal socket')
  const frame = JSON.stringify({ version: protocolVersion, expected: owner.epoch, request }) + '\n'
  need(Buffer.byteLength(frame) <= maxFrame, 'Terminal request too large')
  const peer = createConnection(owner.socket)
  peer.setTimeout(5000, () => peer.destroy(Error('Terminal unavailable')))
  try {
    peer.write(frame)
    peer.setEncoding('utf8')
    let data = ''
    for await (const chunk of peer) {
      data += chunk
      need(Buffer.byteLength(data) <= maxFrame, 'Terminal frame too large')
      if (data.includes('\n')) {
        const response = JSON.parse(data)
        need(
          response.version === protocolVersion &&
            response.epoch === owner.epoch &&
            response.pid === owner.pid &&
            response.profile === owner.profile,
          'Incompatible terminal daemon',
        )
        if (response.error) throw Error(response.error)
        return response.reply
      }
    }
    throw Error('Terminal unavailable')
  } finally {
    peer.destroy()
  }
}

async function start(dir: string) {
  const existing = discover(dir)
  const child = existing
    ? undefined
    : spawn(process.execPath, [entryPoint('./runtime/terminal/daemon/entry')], {
        cwd: os.homedir(),
        detached: true,
        stdio: 'ignore',
        env: { HOME: os.homedir(), PATH: process.env.PATH },
      })
  let failed = false
  child?.once('error', () => {
    failed = true
  })
  child?.unref()
  const deadline = performance.now() + 8000
  for (;;) {
    const owner = discover(dir)
    if (owner && fs.existsSync(owner.socket)) {
      // Probe the elected peer before transferring a launch environment.
      const check = await exchange(owner, { owner: '', call: { op: 'list' } })
      need(check.status === 'list', 'Terminal unavailable')
      return owner
    }
    need(!failed && (!child || child.exitCode === null) && performance.now() < deadline, 'Terminal startup failed')
    await wait(30)
  }
}

// Older protocol 4 peers ignore unknown request fields. Probe once per
// elected Daemon before sending any Device operation, including a stop.
let scopedEpoch: string | undefined
export async function callDaemon(request: Request, authorize?: () => void): Promise<Reply> {
  const dir = terminalDirectory()
  async function send(owner: Peer) {
    if (request.device && scopedEpoch !== owner.epoch) {
      const reply = await exchange(owner, { owner: '', inventory: true, call: { op: 'list' } })
      need(reply.status === 'inventory' && reply.scopedShells, 'Terminal daemon cannot verify the paired root')
      scopedEpoch = owner.epoch
      authorize?.()
    } else if (request.call.op === 'create') authorize?.()
    return exchange(owner, request)
  }
  if (request.call.op === 'create') return admit(dir, async () => send(await start(dir)))
  const owner = discover(dir)
  if (owner) return send(owner)
  if (request.call.op === 'list') return { status: 'list', items: [] }
  if (request.call.op === 'lookup' || request.call.op === 'receipt') return { status: 'unknown' }
  throw Error('Terminal lost')
}

// A maintenance probe must never launch a Daemon or renew a writer.
export async function terminalInventory() {
  const owner = discover(terminalDirectory(false))
  if (!owner) return { active: 0, present: false }
  const reply = await exchange(owner, { owner: '', inventory: true, call: { op: 'list' } })
  need(
    reply.status === 'inventory' && Number.isSafeInteger(reply.active) && reply.active >= 0,
    'Terminal inventory unavailable',
  )
  return { active: reply.active, present: true }
}

// Resolve the epoch before taking any Run or session lock. Only admission
// can start a Daemon. Even a launch must reach the already reserved epoch.
export async function nativeEpoch() {
  const dir = terminalDirectory()
  return admit(dir, async () => (await start(dir)).epoch)
}
export async function callNative(native: NativeRequest) {
  const dir = terminalDirectory()
  async function send(): Promise<NativeReply> {
    const owner = discover(dir)
    // Only a verified and durably settled exit can outlive its receipt.
    if (native.op === 'settled' && owner?.epoch !== native.daemonEpoch) return { status: 'unknown' }
    need(owner && owner.epoch === native.daemonEpoch, 'Native terminal owner unavailable')
    return exchange(owner, { native })
  }
  return native.op === 'launch' ? admit(dir, send) : send()
}
function admit<T>(dir: string, send: () => Promise<T>) {
  return election(dir, async () => {
    const available = acquire(dir, 'draining', false)
    need(available, 'Terminal maintenance in progress')
    available()
    return send()
  })
}
