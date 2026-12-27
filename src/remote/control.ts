import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { clean } from '../tui/format.ts'
import { grants } from './access.ts'
import path from 'node:path'
import net from 'node:net'
import { once } from 'node:events'
import { need } from '../governance/git.ts'
import { acquire } from '../store/lock.ts'
import { workspace } from '../store/workspace.ts'
import type { Fields } from '../types.ts'
import { deviceDirectory, registry, scope } from './devices.ts'
import { gateway } from './server.ts'

function privateDir(dir: string) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const st = fs.lstatSync(dir)
  need(st.isDirectory() && st.uid === process.getuid?.() && !(st.mode & 0o077), 'Unsafe remote directory')
  return dir
}
async function command(socket: string, action: string, id?: string, allow?: string) {
  const peer = net.createConnection(socket)
  peer.setTimeout(4000, () => peer.destroy(Error('Gateway timed out')))
  peer.write(JSON.stringify({ action, id, allow }) + '\n')
  let text = ''
  try {
    for await (const chunk of peer) text += chunk
  } catch {
    throw Error('Cannot reach Fleet Remote. Start fleet remote serve first.')
  }
  const reply = JSON.parse(text)
  need(typeof reply.result === 'string', reply.error ?? 'Remote command failed')
  console.log(reply.result)
}

export async function remote(action: string | undefined, id: string | undefined, a: Fields) {
  need(action, 'Use fleet remote --help')
  const dir = privateDir(deviceDirectory())
  // Keep the control socket short on macOS even with a long home directory.
  const key = createHash('sha256').update(fs.realpathSync(dir)).digest('hex').slice(0, 32)
  const socket = path.join(privateDir('/tmp/fleet-remote-' + key), 'control.sock')
  if (action === 'pair') grants(a.allow)
  if (action !== 'serve') return command(socket, action, id, a.allow)
  const ws = workspace(a.workspace ?? '.')
  const port = Number(a.port ?? 8765)
  need(Number.isInteger(port) && port > 0 && port <= 65535, 'Invalid port')
  const origin = new URL(a.origin ?? 'http://127.0.0.1:' + port)
  need(!a.origin || (origin.protocol === 'https:' && origin.origin === a.origin), 'Use an HTTPS origin without a path')
  const release = acquire(dir, 'serving', false)
  need(release, 'Fleet Remote is already running')
  try {
    const devices = registry(dir, scope(ws, origin.origin))
    const { server, revoke } = gateway(ws, origin, devices)
    const control = net.createServer((peer) => {
      peer.setTimeout(3000, () => peer.destroy())
      peer.on('error', () => {})
      let frame = ''
      peer.on('data', (chunk) => {
        frame += chunk
        if (frame.length > 1024) return peer.destroy()
        if (!frame.includes('\n') || peer.writableEnded) return
        try {
          const { action, id, allow } = JSON.parse(frame)
          let result: string
          switch (action) {
            case 'pair': {
              const access = grants(allow)
              result =
                origin.origin +
                ' · ' +
                clean(path.basename(ws.root)) +
                ' · Observe ' +
                access.join(' ') +
                (access.includes('chat')
                  ? '\nChat can trigger commands and file changes. Pair trusted browsers only.'
                  : '') +
                '\nPairing code (5 min)  ' +
                devices.invite(access)
              break
            }
            case 'devices':
              result =
                devices
                  .list()
                  .map((d) => d.id + '  Observe ' + d.allow.join(' ') + '  ' + d.paired)
                  .join('\n') || 'No paired devices'
              break
            case 'revoke':
              revoke(id)
              result = 'Device revoked'
              break
            case 'stop':
              result = 'Remote access stopped'
              shutdown()
              break
            default:
              throw Error()
          }
          peer.end(JSON.stringify({ result }))
        } catch {
          peer.end(JSON.stringify({ error: 'Remote command failed. Check the device ID and registry.' }))
        }
      })
    })
    function shutdown() {
      server.close()
      server.closeAllConnections()
      control.close()
    }
    if (fs.lstatSync(socket, { throwIfNoEntry: false })?.isSocket()) fs.unlinkSync(socket)
    try {
      server.listen(port, '127.0.0.1')
      await once(server, 'listening')
      control.listen(socket)
      await once(control, 'listening')
      process.once('SIGINT', shutdown)
      process.once('SIGTERM', shutdown)
      console.log('Fleet Remote · ' + origin.origin + '\nRun fleet remote pair in another terminal.')
      await once(control, 'close')
    } finally {
      process.off('SIGINT', shutdown)
      process.off('SIGTERM', shutdown)
      shutdown()
    }
  } finally {
    release()
  }
}
