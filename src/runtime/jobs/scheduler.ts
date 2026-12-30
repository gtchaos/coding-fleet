import { binding } from '../../store/db/runs/binding.ts'
import { entryPoint } from '../../paths.ts'
import { fork } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { hold } from './hold.ts'
import { turnEnv } from '../../agents/stream.ts'
import { answering, attached, exited, stalled, stranded } from '../../agents/agents.ts'
import { need, text } from '../../governance/git.ts'
import { loadRun } from '../../store/db/runs/run-store.ts'
import { activeTurn } from '../../store/rules.ts'
import { task } from '../../store/store.ts'
import { unwatched } from '../orchestration/follow-pr.ts'
import { operations, type OperationRequest, type BackgroundJob } from '../rpc/protocol.ts'
import { isRecord } from '../../types.ts'
import { UncertainDelivery } from '../rpc/client.ts'
function admit(dir: string, job: BackgroundJob) {
  const { id, state: s } = loadRun(dir, job.kind === 'wake' ? { recipient: 'leader', queued: true, limit: 1 } : 'none')
  switch (job.kind) {
    case 'worker':
      need(text(job.worker?.name), 'Missing worker name')
      need(
        Number.isSafeInteger(job.worker.timeout) && job.worker.timeout > 0 && job.worker.timeout <= 3600,
        'Invalid worker timeout',
      )
      break
    case 'wake':
      if (!s.leader || ['running', 'blocked'].includes(s.leader.state) || attached(s.leader)) return false
      if (!s.mail.length && !stranded(s)) return false
      break
    case 'resume': {
      need(text(job.name) && job.name !== 'review' && text(job.attempt), 'Missing resume target')
      const target = job.name === 'leader' ? s.leader : task(s, job.name)
      need(target && target.attempts.at(-1)?.id === job.attempt, 'Attempt changed. Refresh first')
      need(!activeTurn(target), 'Wait for the active turn to finish or recover it first')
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
  // The host must be able to record a blocked turn even if the task
  // directory disappeared. Only the native agent needs the checkout.
  return { root: s.project?.parent ?? s.root, id }
}

// Coalesce only automatic wakes. A wake arriving after the host's last scan
// must cause one more check, even if its process has not exited yet.
type Wake = { pid: number; next?: { env: NodeJS.ProcessEnv; live?: boolean } }
const waking = new Map<string, Wake>()

export async function scheduleJob(
  dir: string,
  job: BackgroundJob,
  env: NodeJS.ProcessEnv,
): Promise<{ value: Record<string, unknown> }> {
  // A leader whose process is gone would refuse this wake and every later one.
  if (job.kind === 'wake') {
    const { leader } = loadRun(dir, 'none').state
    if (leader?.state === 'running' && stalled(leader)) {
      const { continueLostLeader } = await import('../orchestration/leader.ts')
      continueLostLeader(dir)
    }
  }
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
  const entry = worker ? './runtime/orchestration/worker-host' : './runtime/jobs/host'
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
    host.once('exit', async () => {
      const release = hold()
      await delay(60000)
      await keepFollowing(dir, id, env).catch(() => {})
      release()
    })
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
export function reportDeath(
  host: ReturnType<typeof fork>,
  { dir, id, env, ...own }: { dir: string; id: string; env: NodeJS.ProcessEnv } & Ownership,
) {
  /** Whether the leader has something to hear, or `undefined` while the agent of a dead host still runs. */
  const settled = (killed: boolean) => {
    const { state: s } = loadRun(dir, 'none')
    const audit = s.audits.at(-1)
    const leader = s.leader && answering(s.leader)
    const left = [leader, ...s.tasks.map(answering), audit?.state === 'running' && audit]
      .filter((at) => !!at)
      .find((at) => at.owner === host.pid)
    // It may have died between two turns, or been closing when the last event came in.
    if (!left) return own.unattended && (killed || !!own.closing?.())
    if (!exited(left)) return
    // Someone who ends a command in their own terminal ends its leader too. Only a background leader goes on.
    return left !== leader || own.unattended
  }
  host.once('exit', async (_code, signal) => {
    if (own.cancelled?.()) return
    const release = hold()
    try {
      await binding.run({ dir, id }, async () => {
        let wake
        while ((wake = settled(!!signal)) === undefined) await delay(5000)
        if (wake) await scheduleJob(dir, { kind: 'wake' }, { ...env })
      })
    } catch {
      // The Run may have been removed meanwhile. Nothing is left to report then.
    } finally {
      release()
    }
  })
}
interface Ownership {
  /** Whether the work belongs to the Run rather than to a command someone is waiting for. */
  unattended: boolean
  /** Whether the person who asked for the work ended it. */
  cancelled?(): boolean
  /** Whether the host left on its own while events could still come in. */
  closing?(): boolean
}

export function startHost(entry: string, root: string, env: NodeJS.ProcessEnv, args: string[] = []) {
  const host = fork(entryPoint(entry), args, {
    cwd: root,
    env: { ...env, HOME: process.env.HOME },
    execArgv: [],
    detached: true,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  })
  // Include the window before the job host attaches its own Runtime lease.
  const release = hold()
  host.once('exit', release)
  if (!host.pid) host.once('error', release)
  return host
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
  let cancelled = false
  if (id) reportDeath(host, { dir: operation.dir, id, env, unattended: false, cancelled: () => cancelled })
  const cancel = () => {
    cancelled = true
    if (host.connected) host.disconnect()
  }
  signal.addEventListener('abort', cancel, { once: true })
  // A user can choose an account action immediately after listing.
  // The probe's shared agent lease must be released before its reply.
  const probed =
    operation.op === 'remoteAgents' && host.pid
      ? new Promise<void>((resolve) => host.once('exit', () => resolve()))
      : undefined
  return submit(host, { operation }, true)
    .finally(() => probed)
    .then(({ value }) => ({ value: value.result }))
    .finally(() => signal.removeEventListener('abort', cancel))
}

async function submit(host: ReturnType<typeof fork>, request: object, wait: boolean) {
  try {
    const value = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const lost = () => reject(new UncertainDelivery())
      host.once('error', lost)
      if (wait) {
        host.once('disconnect', lost)
        host.once('message', (reply: unknown) => {
          if (!isRecord(reply) || reply.uncertain) lost()
          else if (typeof reply.error === 'string') reject(Error(reply.error))
          else if (reply.error !== undefined) lost()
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
