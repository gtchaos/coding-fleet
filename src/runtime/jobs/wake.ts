import type { RunLocation } from '../../store/db/runs/home.ts'
import { hold } from './hold.ts'
import { binding } from '../../store/db/runs/binding.ts'
import { loadRun, runDirectory } from '../../store/db/runs/run-store.ts'

export function ensureLinkedWake(ws: RunLocation, id: string, env: NodeJS.ProcessEnv) {
  try {
    ensureWake(runDirectory(ws, id), id, env)
  } catch {
    // An offline Run must not block its chat or other wakes. Reopening retries its durable queue.
  }
}

// Give the live subscription first chance to stream the turn. A closed
// dashboard may never receive the new directory or send its pump command.
// Only retry a wake for the same Run with pending work, never the mutation.
const pending = new Map<string, { timer: NodeJS.Timeout; live: boolean; release: () => void }>()
export function ensureWake(dir: string, id: string, env: NodeJS.ProcessEnv, live = false) {
  const earlier = pending.get(id)
  clearTimeout(earlier?.timer)
  earlier?.release()
  const release = hold()
  live ||= !!earlier?.live
  const wake = async () => {
    pending.delete(id)
    try {
      const { scheduleJob } = await import('./scheduler.ts')
      const current = loadRun(dir, { recipient: 'leader', queued: true, limit: 1 })
      if (current.state.mail.length)
        await scheduleJob(dir, { kind: 'wake', live: live && current.state.permissions === 'ask' }, env)
    } catch {
      // A removed Run cannot be resumed. Otherwise the event remains durable.
    } finally {
      release()
    }
  }
  pending.set(id, { release, live, timer: setTimeout(() => binding.run({ dir, id }, wake), 2000) })
}
