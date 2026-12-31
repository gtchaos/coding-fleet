import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type Socket } from 'node:net'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { terminalInventory } from './terminal/client.ts'
import { endpoint } from './rpc/endpoint.ts'
import { requestLimit, requestTimeout, type RpcRequest } from './rpc/protocol.ts'
import { UncertainDelivery } from './rpc/client.ts'
import { binding } from '../store/db/runs/binding.ts'
import { retainConnections } from '../store/db/orchestration-connection.ts'
import { acquire } from '../store/lock.ts'
import { acquireAgentAccess } from './agent-access.ts'
import { holding, onJobsIdle, scheduled } from './jobs/hold.ts'

// Classify before taking agent access. A passive query or shell has no
// native assignment. Unknown operations keep the conservative default.
function needsAgents(request: RpcRequest) {
  if (request.method === 'shell' || request.method === 'paneList') return false
  if (request.method === 'operation' && request.op === 'remoteProjects') return false
  if (request.method === 'inspect' && request.args.op === 'observe') return false
  if (request.method === 'conversation' && request.args.op === 'device')
    return ['send', 'create'].includes(request.args.action?.op)
  if (request.method === 'conversation')
    return ![
      'devicePolicy',
      'deviceActivity',
      'summary',
      'list',
      'history',
      'linked',
      'binding',
      'automations',
      'workPlan',
      'markRead',
      'rename',
    ].includes(request.args.op)
  return true
}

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
  let usesStore = false
  const maintain = async () => {
    if (!usesStore) return
    const { automaticBackup } = await import('../store/db/backups.ts')
    if (!stopping) automaticBackup()
  }
  setTimeout(maintain, 1500).unref()
  setInterval(maintain, 60000).unref()
  const instance = randomUUID()
  let inFlight = 0
  let agentRequests = 0
  const polling = new Set<Socket>()
  let releaseAgents: (() => void) | undefined
  const users = new Set<Socket>()
  function releaseIdle() {
    if (!users.size && !agentRequests && !holding()) {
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
  // An unwatched child can exit after the viewer or its Runtime left.
  // A missing receipt keeps the claim. Never launch work from a sweep.
  let sweeping: Promise<void> | undefined
  function reconcile() {
    return (sweeping ??= (async () => {
      const { paneOwners } = await import('./agent-session/owners.ts')
      const owners = paneOwners()
      if (!owners.length) return
      const { reconcilePanes } = await import('./orchestration/panes.ts')
      await reconcilePanes(owners)
    })().finally(() => {
      sweeping = undefined
    }))
  }
  setInterval(() => {
    if (!stopping && usesStore) void reconcile().catch(() => {})
  }, 1500).unref()
  const clients = new Set<Socket>()
  const shutdown = new AbortController()
  let idle: NodeJS.Timeout | undefined
  let idleExpired = false
  let stopping = false
  let drained = false
  let terminalWrites = 0
  function finish() {
    if (!drained || terminalWrites) return
    close()
    process.exit(0)
  }
  function resetIdleTimer() {
    clearTimeout(idle)
    idle = undefined
    idleExpired = false
  }
  function schedule() {
    if (clients.size !== polling.size || stopping || idle) return
    // A socket accepted just before expiry may still be sending its first frame.
    // Once classified, only an active request can reset the idle interval.
    if (idleExpired && !holding() && !scheduled() && !inFlight) return stop()
    idleExpired = false
    idle = setTimeout(() => {
      idle = undefined
      idleExpired = true
      schedule()
    }, idleMs)
  }
  function stop() {
    if (stopping) return
    stopping = true
    shutdown.abort()
    clearTimeout(idle)
    server.close(() => {
      drained = true
      finish()
    })
    for (const peer of clients) if (!peer.writableEnded) peer.end()
    setTimeout(() => {
      for (const peer of clients) peer.destroy()
    }, 2000).unref()
  }
  const server = createServer((peer) => {
    clients.add(peer)
    peer.once('close', () => {
      users.delete(peer)
      clients.delete(peer)
      polling.delete(peer)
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
          usesStore = true
          useAgents(peer)
          resetIdleTimer()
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
          holding() ||
          inFlight > 0 ||
          [...clients].some((other) => other !== peer && !polling.has(other) && !other.writableEnded)
        if (parsed.request.method === 'runtimeStatus' || parsed.request.method === 'restartIdle') {
          const inventory =
            parsed.request.method === 'runtimeStatus' && parsed.request.args.inventory
              ? await terminalInventory().catch(() => null)
              : undefined
          const busy = occupied()
          const retiring = parsed.request.method === 'restartIdle' && !busy && parsed.request.args.instance === instance
          peer.end(JSON.stringify({ id, result: { value: { instance, busy, retiring, inventory } } }) + '\n')
          if (retiring) stop()
          return
        }
        const terminal = parsed.request.method === 'shell'
        const preview =
          parsed.request.method === 'conversation' &&
          parsed.request.args.op === 'device' &&
          parsed.request.args.action?.op === 'preview'
        const monitoring = parsed.request.method === 'conversation' && parsed.request.args.op === 'deviceActivity'
        const passive =
          parsed.request.method === 'inspect' &&
          parsed.request.args.op === 'observe' &&
          parsed.request.args.passive === true
        if (!terminal && !preview && !monitoring && !passive) usesStore = true
        const poll =
          passive ||
          preview ||
          monitoring ||
          (terminal && ['read', 'list', 'lookup', 'receipt'].includes(parsed.request.args.op))
        if (poll) {
          polling.add(peer)
          schedule()
          if (stopping) return
        } else {
          resetIdleTimer()
        }
        const agent = needsAgents(parsed.request)
        if (agent) useAgents(peer)
        const watchesConversation = parsed.request.method === 'conversationStream'
        const pane = parsed.request.method === 'paneStream'
        const streaming =
          pane ||
          watchesConversation ||
          parsed.request.method === 'leaderStream' ||
          parsed.request.method === 'attachSession'
        peer.setTimeout(streaming ? 0 : requestTimeout(parsed.request))
        const disconnected = new AbortController()
        peer.once('close', () => disconnected.abort())
        peer.once('end', () => disconnected.abort())
        const signal = AbortSignal.any([shutdown.signal, disconnected.signal])
        // A dashboard lease needs only the listener. Load the relevant handler on the first request.
        const invoke = async () => {
          if (agent || parsed.request.method === 'paneList') await reconcile()
          if (pane) {
            const { servePane } = await import('./rpc/methods/pane.ts')
            return servePane(parsed.request, peer, id, signal)
          }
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
        if (terminal && !poll) terminalWrites++
        if (agent) agentRequests++
        if (!poll) inFlight++
        const result = await (runId ? binding.run({ dir: dir ?? args?.dir, id: runId }, invoke) : invoke()).finally(
          () => {
            if (terminal && !poll) {
              terminalWrites--
              finish()
            }
            if (agent) agentRequests--
            if (!poll) inFlight--
            if (parsed.request.method !== 'watch') users.delete(peer)
            releaseIdle()
          },
        )
        if (peer.writableEnded) return
        if (preview) result.value = { instance, snapshot: result.value }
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
