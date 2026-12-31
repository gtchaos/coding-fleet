import { createServer } from 'node:net'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { acquire } from '../../../store/lock.ts'
import { need } from '../../../governance/git.ts'
import { discover, terminalDirectory } from '../endpoint.ts'
import { protocolVersion, maxFrame } from '../protocol.ts'
import { nativePanes } from './native.ts'
import { inventory } from './inventory.ts'

export function serve() {
  process.umask(0o077)
  const dir = terminalDirectory()
  const release = acquire(dir, 'owner', false)
  if (!release) return
  process.once('exit', release)
  const owner = discover(dir)
  need(owner && owner.pid === process.pid, 'Invalid terminal owner')
  const { socket, epoch, profile, pid } = owner
  const sessions = inventory(epoch)
  const panes = nativePanes(epoch)
  let last = performance.now()
  const server = createServer((peer) => {
    peer.setTimeout(5000, () => peer.destroy())
    peer.on('error', () => peer.destroy())
    peer.setEncoding('utf8')
    let raw = ''
    peer.on('data', (chunk) => {
      raw += chunk
      if (Buffer.byteLength(raw) > maxFrame) return peer.destroy()
      if (!raw.includes('\n')) return
      peer.pause()
      const identity = { epoch, profile, pid, version: protocolVersion }
      try {
        const { version, request, expected } = JSON.parse(raw)
        need(version === protocolVersion && expected === epoch, 'Incompatible terminal daemon')
        if (!request.inventory) last = performance.now()
        const reply = request.native ? panes.execute(request.native) : sessions.execute(request)
        if (reply.status === 'inventory') reply.active += panes.count()
        const frame = JSON.stringify({ ...identity, reply }) + '\n'
        need(Buffer.byteLength(frame) <= maxFrame, 'Terminal frame too large')
        peer.end(frame)
      } catch (error) {
        peer.end(
          JSON.stringify({ ...identity, error: error instanceof Error ? error.message : 'Terminal unavailable' }) +
            '\n',
        )
      }
    })
  })
  server.maxConnections = 32
  server.listen(socket)
  process.on('exit', () => {
    try {
      fs.unlinkSync(socket)
    } catch {
      /* Already closed */
    }
  })
  setInterval(() => void sessions.checkDirectories(), 30_000).unref()
  // An idle daemon and a creator must agree on which process owns the profile.
  setInterval(() => {
    const shellsIdle = sessions.sweep()
    const panesIdle = panes.sweep()
    if (!shellsIdle || !panesIdle || performance.now() - last < 15000) return
    const unlock = acquire(dir, 'election', false)
    if (!unlock) return
    process.once('exit', unlock)
    server.close(() => process.exit())
  }, 1000).unref()
}
if (process.argv[1] === fileURLToPath(import.meta.url)) serve()
