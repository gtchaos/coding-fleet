import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { requireWorkers } from '../../agents/live.ts'
import { execute } from '../../agents/agents.ts'
import { turnEnv } from '../../agents/stream.ts'
import { stateAccess } from '../../agents/doctor.ts'
import { need } from '../../governance/git.ts'
import { publicationRepo } from '../../integrations/github.ts'
import { databaseFile } from '../../store/db/orchestration-connection.ts'
import type { Automation, WorkTrigger, conversations } from '../../store/db/conversations.ts'
import type { ScheduledRule } from '../../store/db/automation-schedules.ts'
import { workspace, workspaceHead, requireProject } from '../../store/workspace.ts'

type Store = ReturnType<typeof conversations>
export type TimerJob = {
  id: string
  conversation: string
  store: Store
  schedule: ScheduledRule
  ws: ReturnType<typeof workspace>
  env: NodeJS.ProcessEnv
  wake(conversation: string): void
  work?: {
    base: string
    repo?: string
    launch(tick: { generation: string; slot: number }): Promise<void>
    wake(name: string, run: string): void
  }
}

// The same keyed launch serves manual requests and the Runtime timer.
// Only the persisted objective, base and route may enter the leader.
export async function launchWork(
  store: Store,
  ws: TimerJob['ws'],
  owner: string,
  conversation: string,
  rule: Automation,
  request: string,
  tick?: WorkTrigger['tick'],
) {
  const prior = store.workReceipt(conversation, rule.id, request)
  if (prior) return prior
  const { route, storage } = store.binding(conversation)
  need(rule.work && route && storage, 'Unknown work rule')
  checkWorkspace(ws, rule.work.base, rule.work.publication?.repo)
  const { savedRoute } = await import('../conversations/conversation.ts')
  const agent = savedRoute(route)
  requireWorkers(agent)
  const { startWork } = await import('../orchestration/leader.ts')
  const base = rule.work.base
  await startWork(
    ws.root,
    owner,
    { conversation, request, base, goal: rule.instruction, agent: agent.tool },
    {
      home: ws.home,
      agent,
      vendors: rule.work.vendors,
      authorize: () => checkWorkspace(ws, base),
      automation: { id: rule.id, route, storage, tick, publication: rule.work.publication },
    },
  )
  const receipt = store.workReceipt(conversation, rule.id, request)
  need(receipt, 'Missing work receipt')
  return receipt
}

export function checkWorkspace(ws: TimerJob['ws'], base?: string, repo?: string) {
  const current = workspace(ws.root)
  need(current.root === ws.root && current.home === ws.home, 'Workspace changed')
  requireProject(current)
  need(stateAccess(ws.home) === 'ok', 'Workspace unavailable')
  if (repo) need(publicationRepo(ws.root) === repo, 'Publication repository changed')
  if (base) need(workspaceHead(current) === base, 'Check base changed. Review a new rule.')
}

// Run exactly the owner's argv. Only the exit status can influence admission.
export async function checkFirst(
  argv: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  seconds = 30,
  rule?: string,
  started?: (pid: number, guard?: number) => void,
) {
  const dir = path.join(path.dirname(databaseFile()), 'automation-logs')
  const log = path.join(dir, randomUUID() + '.log')
  const clean = { ...env }
  for (const name of turnEnv) delete clean[name]
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    const result = await execute(argv, cwd, log, seconds, started, clean, undefined, undefined, signal, 64 * 1024)
    if (result.state === 'passed') return
    return result.state === 'timed_out' ? 'timeout' : result.code === null ? 'interrupted' : 'exit ' + result.code
  } catch {
    return 'check failed'
  } finally {
    for (const suffix of ['', '.err']) {
      try {
        if (rule && /^automation_[a-f0-9]{24}$/.test(rule))
          fs.renameSync(log + suffix, path.join(dir, rule + '.log' + suffix))
        else fs.unlinkSync(log + suffix)
      } catch {
        /* A missing log never changes the outcome. */
      }
    }
  }
}

function authorize(job: TimerJob) {
  const { store, ws, conversation, id, schedule } = job
  checkWorkspace(ws, schedule.base ?? job.work?.base, job.work?.repo)
  const saved = store.automations(conversation).find((item) => item.id === id)?.schedule
  need(saved && !saved.paused && saved.generation === schedule.generation, 'Schedule changed')
}

// A host can die between admission and wake. Reconcile its exact targets first.
// The conversation controller alone decides whether a claim may be retried.
export function recoverSchedule(job: TimerJob) {
  const { store, id, schedule } = job
  if (job.work) {
    for (const { name, run } of store.schedules.pendingWork(id, schedule.generation)) job.work.wake(name, run)
    return
  }
  for (const target of store.schedules.pending(id, schedule.generation)) {
    store.binding(target)
    job.wake(target)
  }
}

export async function tick(job: TimerJob, signal: AbortSignal, now = Date.now()) {
  const { store, id, schedule, env, ws } = job
  const { generation, check } = schedule
  const due = store.schedules.reserve(id, generation, now)
  if (!due || due.slot === undefined) return due?.next
  let refusal: { outcome: 'skipped' | 'rejected'; detail: string } | undefined
  try {
    authorize(job)
    signal.throwIfAborted()
    if (check) {
      const slot = due.slot
      const owner = { owner: process.pid, startedAt: new Date().toISOString() }
      store.schedules.supervise(id, generation, slot, owner)
      try {
        const detail = await checkFirst(Object.values(check)[0], ws.root, env, signal, 30, id, (pid, guard) => {
          store.schedules.supervise(id, generation, slot, { ...owner, pid, guard })
        })
        if (detail) refusal = { outcome: 'skipped', detail }
        else authorize(job)
      } finally {
        store.schedules.supervise(id, generation, slot)
      }
    }
    signal.throwIfAborted()
    if (!refusal && job.work) {
      await job.work.launch({ generation, slot: due.slot })
      return due.next
    }
  } catch {
    refusal = { outcome: 'rejected', detail: 'target or approval changed' }
  }
  const receipt = store.schedules.finish(id, generation, due.slot, refusal)
  if (receipt) job.wake(receipt.conversation)
  return refusal?.outcome === 'rejected' ? undefined : due.next
}
