import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type Socket } from 'node:net'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { endpoint } from './rpc/endpoint.ts'
import { requestLimit, requestTimeout } from './rpc/protocol.ts'
import { UncertainDelivery } from './rpc/client.ts'
import { binding } from '../store/db/runs/binding.ts'
import { retainConnections } from '../store/db/orchestration-connection.ts'
import { acquire } from '../store/lock.ts'
import { acquireAgentAccess } from './agent-access.ts'
import { holding, onJobsIdle, scheduled } from './jobs/hold.ts'

// A profile's host outlives individual commands. Hold the election lock until
// the listener has drained and its socket and database handles are closed.
export async function serve(idleMs = 60000) {
  const { dir, socket } = endpoint()
  const release = acquire(dir, 'owner', false)
  if (!release) return
  process.once('exit', () => {
    release()
    try {
      fs.rmdirSync(dir)
    } catch {
      /* Another client is starting. */
    }
  })
  process.umask(0o077)
  const close = retainConnections()
  // Back up on the first active minute and while the profile remains in use.
  const maintain = async () => {
    const { automaticBackup } = await import('../store/db/backups.ts')
    if (!stopping) automaticBackup()
  }
  setTimeout(maintain, 1500).unref()
  setInterval(maintain, 60000).unref()
  const instance = randomUUID()
  let inFlight = 0
  let releaseAgents: (() => void) | undefined
  const users = new Set<Socket>()
  function releaseIdle() {
    if (!users.size && !inFlight && !holding()) {
      releaseAgents?.()
      releaseAgents = undefined
    }
  }
  // Other exit listeners can immediately reserve a follow-up or recovery.
  function reserveAgents() {
    releaseAgents ??= acquireAgentAccess('shared')
  }
  onJobsIdle(() => queueMicrotask(releaseIdle), reserveAgents)
  function useAgents(peer: Socket) {
    reserveAgents()
    users.add(peer)
  }
  const clients = new Set<Socket>()
  const shutdown = new AbortController()
  let idle: NodeJS.Timeout | undefined
  let stopping = false
  function schedule() {
    if (clients.size || stopping) return
    clearTimeout(idle)
    idle = setTimeout(() => (holding() || scheduled() || inFlight ? schedule() : stop()), idleMs)
  }
  function stop() {
    if (stopping) return
    stopping = true
    shutdown.abort()
    clearTimeout(idle)
    server.close(() => {
      close()
      process.exit(0)
    })
    for (const peer of clients) if (!peer.writableEnded) peer.end()
    setTimeout(() => {
      for (const peer of clients) peer.destroy()
    }, 2000).unref()
  }
  const server = createServer((peer) => {
    clients.add(peer)
    clearTimeout(idle)
    peer.once('close', () => {
      users.delete(peer)
      clients.delete(peer)
      releaseIdle()
      schedule()
    })
    peer.on('error', () => peer.destroy())
    peer.setTimeout(10000, () => peer.destroy())
    let frame = ''
    let bytes = 0
    peer.setEncoding('utf8')
    peer.on('data', async (chunk) => {
      bytes += Buffer.byteLength(chunk)
      frame += chunk
      if (bytes > requestLimit || stopping) return peer.destroy()
      if (!chunk.includes('\n')) return
      peer.removeAllListeners('data')
      if (frame === 'attach\n') {
        try {
          useAgents(peer)
          // Release the dashboard lease before the socket acknowledges EOF.
          // The client may request exclusive agent access before 'close' runs.
          peer.once('end', () => {
            users.delete(peer)
            releaseIdle()
          })
          peer.setTimeout(0)
        } catch {
          peer.destroy()
        }
        return
      }
      let id: unknown
      try {
        const parsed = JSON.parse(frame)
        id = parsed.id
        // Admit retirement only on the listener itself. No async gap between checking
        // ongoing requests (including disconnected writers) and closing admission.
        const occupied = () =>
          holding() || inFlight > 0 || [...clients].some((other) => other !== peer && !other.writableEnded)
        if (parsed.request.method === 'runtimeStatus' || parsed.request.method === 'restartIdle') {
          const busy = occupied()
          const retiring = parsed.request.method === 'restartIdle' && !busy && parsed.request.args.instance === instance
          peer.end(JSON.stringify({ id, result: { value: { instance, busy, retiring } } }) + '\n')
          if (retiring) stop()
          return
        }
        if (!(parsed.request.method === 'inspect' && parsed.request.args.op === 'observe')) useAgents(peer)
        const watchesConversation = parsed.request.method === 'conversationStream'
        const streaming =
          watchesConversation || parsed.request.method === 'leaderStream' || parsed.request.method === 'attachSession'
        peer.setTimeout(streaming ? 0 : requestTimeout(parsed.request))
        const disconnected = new AbortController()
        peer.once('close', () => disconnected.abort())
        peer.once('end', () => disconnected.abort())
        const signal = AbortSignal.any([shutdown.signal, disconnected.signal])
        // A dashboard lease needs only the listener. Load the relevant handler on the first request.
        const invoke = async () => {
          if (watchesConversation) {
            const { serveConversation } = await import('./rpc/methods/conversation.ts')
            signal.throwIfAborted()
            return serveConversation(parsed.request, peer, id, signal)
          }
          if (streaming) {
            const { serveSession } = await import('./rpc/methods/sessions.ts')
            signal.throwIfAborted()
            return serveSession(parsed.request, peer, id, signal)
          }
          const { dispatch } = await import('./rpc/methods/routing.ts')
          shutdown.signal.throwIfAborted()
          return dispatch(parsed.request, signal, shutdown.signal, async (line) => {
            signal.throwIfAborted()
            if (!peer.write(JSON.stringify({ id, line }) + '\n')) await once(peer, 'drain', { signal })
          })
        }
        const { runId, dir, args } = parsed.request
        inFlight++
        const result = await (runId ? binding.run({ dir: dir ?? args?.dir, id: runId }, invoke) : invoke()).finally(
          () => {
            inFlight--
            if (parsed.request.method !== 'watch') users.delete(peer)
            releaseIdle()
          },
        )
        if (peer.writableEnded) return
        const reply = JSON.stringify({ id, result }) + '\n'
        if (parsed.request.method === 'watch') {
          peer.setTimeout(0)
          peer.write(reply)
        } else peer.end(reply)
      } catch (e) {
        if (e instanceof UncertainDelivery) return peer.destroy()
        if (!peer.writableEnded) peer.end(JSON.stringify({ id, error: (e as Error).message }) + '\n')
      }
    })
  })
  // Only the elected owner may replace a socket left by an interrupted process.
  if (fs.lstatSync(socket, { throwIfNoEntry: false })?.isSocket()) fs.unlinkSync(socket)
  server.listen(socket, () => {
    process.on('SIGINT', stop)
    process.on('SIGTERM', stop)
    schedule()
  })
}
if (process.argv[1] === fileURLToPath(import.meta.url)) await serve()
