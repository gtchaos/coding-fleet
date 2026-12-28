import { binding } from '../../store/db/runs/binding.ts'
import { entryPoint } from '../../paths.ts'
import { fork } from 'node:child_process'
import { turnEnv } from '../../agents/stream.ts'
import { answering, attached, exited, stranded } from '../../agents/agents.ts'
import { need, text } from '../../governance/git.ts'
import { loadRun } from '../../store/db/runs/run-store.ts'
import { task } from '../../store/store.ts'
import { unwatched } from '../../orchestration/follow-pr.ts'
import { operations, type OperationRequest, type BackgroundJob } from '../rpc/protocol.ts'
import type { Fields } from '../../types.ts'
import { UncertainDelivery } from '../rpc/client.ts'
function admit(dir: string, job: BackgroundJob) {
  const { id, state: s } = loadRun(dir, job.kind === 'wake' ? { recipient: 'leader', queued: true, limit: 1 } : 'none')
  switch (job.kind) {
    case 'worker':
      need(text(job.worker.name), 'Missing worker name')
      break
    case 'wake':
      if (!s.leader || ['running', 'blocked'].includes(s.leader.state) || attached(s.leader)) return false
      if (!s.mail.length && !stranded(s)) return false
      break
    case 'resume': {
      need(text(job.name) && job.name !== 'review' && text(job.attempt), 'Missing resume target')
      const target = job.name === 'leader' ? s.leader : task(s, job.name)
      need(target && target.runs.at(-1)?.id === job.attempt, 'Attempt changed. Refresh first')
      need(
        !target.checking && !target.dispatch && target.state !== 'running',
        'Wait for the active turn to finish or recover it first',
      )
      break
    }
    case 'follow':
      need(s.autoPublish === 'merge' && s.follow && s.pr?.url === s.follow.url, 'No authorized PR to follow')
      break
    case 'view':
    case 'open':
      need(s.pr, 'No associated PR')
      break
    default:
      throw Error('Unknown background action')
  }
  return { root: s.root, id }
}

// Coalesce only automatic wakes. A wake arriving after the host's last scan
// must cause one more check, even if its process has not exited yet.
type Wake = { pid: number; next?: { env: NodeJS.ProcessEnv; live?: boolean } }
const waking = new Map<string, Wake>()

export async function scheduleJob(dir: string, job: BackgroundJob, env: NodeJS.ProcessEnv): Promise<{ value: Fields }> {
  const admitted = admit(dir, job)
  if (!admitted) return { value: { skipped: true } }
  const { root, id } = admitted
  const pending = job.kind === 'wake' && waking.get(id)
  if (pending) {
    pending.next = { env, live: job.live || pending.next?.live }
    return { value: { pid: pending.pid, coalesced: true } }
  }
  for (const key of turnEnv) delete env[key]
  const worker = job.kind === 'worker'
  const entry = worker ? './orchestration/worker-host' : './runtime/jobs/host'
  const host = startHost(entry, root, env)
  if (job.kind === 'wake' && host.pid) {
    // We disconnect IPC as soon as submission succeeds. Track process exit
    // independently of the channel's close event.
    const active: Wake = { pid: host.pid }
    waking.set(id, active)
    host.once('exit', () => {
      waking.delete(id)
      const next = active.next
      if (next)
        void binding
          .run({ dir, id }, () => scheduleJob(dir, { kind: 'wake', live: next.live }, next.env))
          .catch(() => {})
    })
  }
  if (job.kind === 'follow')
    host.once('exit', () => setTimeout(() => void keepFollowing(dir, id, env).catch(() => {}), 60000).unref())
  else reportDeath(host, { dir, id, env, unattended: true })
  const wait = job.kind !== 'wake' && job.kind !== 'follow'
  return submit(host, worker ? { ...job.worker, dir, runId: id } : { dir, job, runId: id }, wait)
}

/** Start the PR monitor again if it died, or did not survive a restart of the computer. */
export async function keepFollowing(dir: string, id: string, env: NodeJS.ProcessEnv) {
  await binding.run({ dir, id }, async () => {
    if (unwatched(loadRun(dir, 'none').state)) await scheduleJob(dir, { kind: 'follow' }, { ...env })
  })
}

/** A host that dies cannot say so, and with no dashboard open nobody else looks. The Runtime started it, so it wakes
 *  the leader for the work that host left without a result. An agent that outlives its host keeps its own time limit. */
function reportDeath(
  host: ReturnType<typeof fork>,
  { dir, id, env, unattended }: { dir: string; id: string; env: NodeJS.ProcessEnv; unattended: boolean },
) {
  const check = async () => {
    const { state: s } = loadRun(dir, 'none')
    const audit = s.audits.at(-1)
    const left = [s.leader && answering(s.leader), ...s.tasks.map(answering), audit?.state === 'running' && audit]
      .filter((at) => !!at)
      .find((at) => at.owner === host.pid)
    if (!left) return
    if (!exited(left)) return void setTimeout(look, 5000).unref()
    if (s.leader && left === answering(s.leader)) {
      // Someone who ends a command in their own terminal ends its leader too. Only a background leader goes on.
      if (!unattended) return
      const { continueLostLeader } = await import('../../orchestration/leader.ts')
      if (!continueLostLeader(dir)) return
    }
    await scheduleJob(dir, { kind: 'wake' }, { ...env })
  }
  // The Run may have been removed meanwhile. Nothing is left to report then.
  const look = () => void binding.run({ dir, id }, check).catch(() => {})
  host.once('exit', look)
}

export function startHost(entry: string, root: string, env: NodeJS.ProcessEnv, args: string[] = []) {
  return fork(entryPoint(entry), args, {
    cwd: root,
    env: { ...env, HOME: process.env.HOME },
    execArgv: [],
    detached: true,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  })
}

export function foreground(
  { env, cwd, method, ...operation }: OperationRequest & { runId?: string },
  signal: AbortSignal,
) {
  const { runId } = operation
  signal.throwIfAborted()
  need(operations.includes(operation.op), 'Unknown runtime operation')
  const id = operation.dir && (runId ?? loadRun(operation.dir, 'none').id)
  const host = startHost('./runtime/jobs/host', cwd, env)
  // Disconnect tells a controller to stop at the next event-loop boundary.
  // Never kill a synchronous checkout between creating and recording it.
  if (id) reportDeath(host, { dir: operation.dir, id, env, unattended: false })
  const cancel = () => {
    if (host.connected) host.disconnect()
  }
  signal.addEventListener('abort', cancel, { once: true })
  return submit(host, { operation }, true)
    .then(({ value }) => ({ value: value.result }))
    .finally(() => signal.removeEventListener('abort', cancel))
}

async function submit(host: ReturnType<typeof fork>, request: Fields, wait: boolean) {
  try {
    const value = await new Promise<Fields>((resolve, reject) => {
      const lost = () => reject(new UncertainDelivery())
      host.once('error', lost)
      if (wait) {
        host.once('disconnect', lost)
        host.once('message', (reply: Fields) => {
          if (reply.uncertain) lost()
          else if (reply.error) reject(Error(reply.error))
          else resolve(reply)
        })
      }
      host.send(request, (err) => {
        if (err) lost()
        else if (!wait) resolve({ pid: host.pid })
      })
    })
    return { value }
  } finally {
    if (host.connected) host.disconnect()
    host.unref()
  }
}
