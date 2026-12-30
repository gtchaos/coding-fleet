import type { Fields } from '../../../types.ts'
import type { Socket } from 'node:net'
import { need, text } from '../../../governance/git.ts'
import { loadRun } from '../../../store/db/runs/run-store.ts'
import { keepFollowing, reportDeath, startHost } from '../../jobs/scheduler.ts'
import type { SessionRequest } from '../protocol.ts'
import { UncertainDelivery } from '../client.ts'

// One subscription per socket. Detaching releases only the stream; the live
// leader drains its turn, while a terminal lease finishes its checkout check.
export function serveSession(request: SessionRequest, peer: Socket, id: unknown, signal: AbortSignal) {
  const { dir, env } = request
  need(!env.FLEET_ROLE && text(dir), 'Only a user can attach interactively')
  const leader = request.method === 'leaderStream'
  const { id: runId, state } = loadRun(dir, 'none')
  const root = state.project?.parent ?? state.root
  signal.throwIfAborted()
  if (leader) void keepFollowing(dir, runId, env).catch(() => {})
  const host = leader
    ? startHost('./runtime/orchestration/leader-host', root, env, [dir, runId])
    : startHost('./runtime/jobs/attachment', root, env)
  // Events that arrive while the host closes find its session still taken. Whoever asked for the session comes first.
  let released = false
  if (leader) reportDeath(host, { dir, id: runId, env, unattended: true, closing: () => !released })
  return new Promise<{ value: null }>((resolve, reject) => {
    const leave = () => {
      if (host.connected) host.disconnect()
    }
    signal.addEventListener('abort', leave, { once: true })
    let pending = ''
    peer.on('data', (chunk) => {
      pending += chunk
      if (pending.length > 4096) return peer.destroy()
      const commands = pending.split('\n')
      pending = commands.pop()!
      for (const cmd of commands) {
        if (cmd !== 'release' && !(leader ? cmd === 'pump' : /^[1-9]\d{0,9}$/.test(cmd))) return peer.destroy()
        if (cmd === 'release') released = true
        if (host.connected) host.send(cmd, () => {})
      }
    })
    host.once('error', reject)
    host.on('message', (event: Fields) => {
      if (event.busy) released = false
      if (!peer.writable || signal.aborted) return
      if (leader && event.ready) {
        peer.write(JSON.stringify({ id, ready: true }) + '\n')
        return
      }
      if (!leader && event.error) return reject(Error(event.error))
      // Bound a stalled observer independently of the agent's turn.
      if (peer.writableLength > 4 * 1024 * 1024) return peer.destroy()
      peer.write(JSON.stringify({ id, event }) + '\n')
    })
    host.once('exit', (code) => {
      if (code === 0) resolve({ value: null })
      else reject(new UncertainDelivery())
    })
    if (!leader)
      host.send({ dir, runId, name: request.name, attempt: request.attempt }, (error) => {
        if (error) reject(error)
      })
    if (!leader) peer.write(JSON.stringify({ id, ready: true }) + '\n')
  })
}
