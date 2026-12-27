import { acquire } from '../../store/lock.ts'
import { createConnection, type Socket } from 'node:net'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { need } from '../../governance/git.ts'
import { endpoint } from './endpoint.ts'
import { requestTimeout, requestLimit, type HostRequest, type RuntimeRequest, type RuntimeResult } from './protocol.ts'

function connect(path: string) {
  return new Promise<Socket>((resolve, reject) => {
    const socket = createConnection(path)
    socket.once('error', reject)
    socket.setTimeout(3000, () => socket.destroy(Error('Fleet runtime connection timed out')))
    socket.once('connect', () => {
      socket.setTimeout(0)
      socket.off('error', reject)
      resolve(socket)
    })
  })
}

// Retry only discovery. A disconnected request may have committed.
async function open() {
  const { socket, dir } = endpoint()
  const deadline = Date.now() + 10000
  let release: (() => void) | undefined
  try {
    for (;;) {
      try {
        return await connect(socket)
      } catch (e) {
        if (!['ENOENT', 'ECONNREFUSED'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e
        need(Date.now() < deadline, 'Fleet runtime unavailable. No request sent.')
        if (!release && (release = acquire(dir, 'starting', false))) {
          const child = spawn(process.execPath, [fileURLToPath(new URL('../server.ts', import.meta.url))], {
            cwd: '/',
            env: { HOME: process.env.HOME, PATH: '/usr/bin:/bin' },
            stdio: 'ignore',
            detached: true,
          })
          child.on('error', () => {})
          child.unref()
        }
        await delay(40)
      }
    }
  } finally {
    release?.()
  }
}

// A dashboard holds a lease without keeping its own event loop alive.
export async function attachRuntime() {
  const socket = await open()
  socket.on('error', () => {})
  socket.write('attach\n')
  socket.unref()
  return socket
}
export class UncertainDelivery extends Error {
  constructor() {
    super('Fleet runtime disconnected. Check fleet inbox or history before retrying.')
  }
}
export async function callRuntime(request: RuntimeRequest | HostRequest): Promise<RuntimeResult> {
  const id = randomUUID()
  const line = JSON.stringify({ id, request }) + '\n'
  need(Buffer.byteLength(line) <= requestLimit, 'Fleet request too large')
  const socket = await open()
  const uncertain = new UncertainDelivery()
  const response = await new Promise<string>((resolve, reject) => {
    let text = ''
    socket.setEncoding('utf8')
    socket.setTimeout(requestTimeout(request), () => socket.destroy(uncertain))
    socket.on('data', (chunk) => {
      text += chunk
    })
    socket.once('end', () => (text.endsWith('\n') ? resolve(text) : reject(uncertain)))
    socket.once('error', () => reject(uncertain))
    socket.write(line)
  })
  let envelope
  try {
    envelope = JSON.parse(response)
  } catch {
    throw uncertain
  }
  if (envelope?.id !== id || (!envelope.result && typeof envelope.error !== 'string')) throw uncertain
  if (envelope.error !== undefined) throw Error(envelope.error)
  return envelope.result
}
