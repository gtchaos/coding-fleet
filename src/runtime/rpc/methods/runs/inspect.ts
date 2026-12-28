import { deviceDirectory, registry, scope } from '../../../../remote/devices.ts'
import { observe } from './observe.ts'
import { actor } from '../../../../orchestration/protocol.ts'
import { callers } from '../../../../orchestration/caller.ts'
import { loadRun } from '../../../../store/db/runs/run-store.ts'
import { attachMode } from '../../../../orchestration/attach.ts'
import { forkNames } from '../../../../terminal/host.ts'
import type { Fields, Fleet, Run } from '../../../../types.ts'
import { need, text } from '../../../../governance/git.ts'
import { nativeBrief } from '../../../../governance/brief.ts'
import { outcome } from '../../../../tui/thread.ts'
import {
  activity,
  follow,
  liveActivity,
  participantUsage,
  progressSteps,
  recent,
  record,
  recordedUsage,
} from '../../../../orchestration/logs.ts'
import { diff } from '../../../../orchestration/workers.ts'
import { changedRun } from '../../../../store/db/runs/activity.ts'
import { deliveryReport } from '../../../../store/report.ts'
import { read, selectRuns, task } from '../../../../store/store.ts'
import { listRuns } from '../worker/dispatch.ts'
import { pollView } from '../../../../store/view.ts'
import { requirePlan, requireProject } from '../../../../store/workspace.ts'
import type { RuntimeRequest } from '../../protocol.ts'

// Exact custom names take precedence over the generated short form.
export async function locate(ws: ReturnType<typeof selectRuns>, options: Fields) {
  const { list, runDir } = ws
  const { cmd, resume } = options
  let fleet = options.fleet
  if (resume) {
    fleet = !list.includes(resume) && /^[0-9a-f]{8}$/i.test(resume) ? 'run-' + resume.toLowerCase() : resume
    need(list.includes(fleet), 'Unknown Run. Use fleet list to find a saved Run in this workspace.')
  }
  if (cmd === 'tui' && !fleet) {
    if (options.chatFirst || !list.length) return ''
    if (list.length > 1) fleet = (await listRuns(ws)).find((r) => r.state !== 'unavailable')?.fleet
  }
  if (!list.length && ['audit', 'gate', 'pr', 'claim', 'dispatch', 'fork'].includes(cmd)) requireProject(ws)
  need(
    fleet || list.length === 1,
    list.length
      ? 'Select ' + (cmd === 'tui' ? '--resume ID' : '--run NAME') + ' from ' + list.join(', ')
      : 'No runs here. Use fleet run GOAL.',
  )
  const key = fleet ?? list[0]
  need(list.includes(key), 'Unknown fleet')
  return runDir(key)
}

export function participantDetails(s: Fleet, row: Fields) {
  const runs: Run[] = (row.task === 'leader' ? s.leader : s.tasks.find((t) => t.id === row.task))?.runs ?? []
  const run = runs.at(-1)
  return {
    usage: participantUsage(s, row),
    lines: liveActivity(s, row.task, 6),
    current: run && row.state === 'running' ? activity(run) : { stats: recordedUsage(run), lines: [] },
    tools: run && row.state === 'running' ? activity(run, true).lines : [],
  }
}

// Reuse the immutable state while polling a busy log. A cache miss reads
// the saved Run, and a matching client revision never needs the mail again.
const screens = new Map<string, { state: Fleet; version: string }>()
export async function screen(dir: string, known?: string, gitPath?: string) {
  let saved = screens.get(dir)
  let positions: ReturnType<typeof changedRun>['positions'] = []
  function load() {
    const next = changedRun(dir, saved?.version)
    positions = next.positions
    if (next.state) {
      saved = { state: next.state, version: next.version }
      screens.set(dir, saved)
      if (screens.size > 8) screens.delete(screens.keys().next().value!)
    }
    return Promise.resolve(saved!.state)
  }
  const { state, next } = await pollView(dir, load, gitPath)
  const version = saved!.version,
    forks = forkNames(dir)
  for (const row of next.tasks) {
    // Preserve the empty host field on the details page across JSON encoding.
    if ('originalHost' in row) row.originalHost ??= null
    row.details = participantDetails(state, row)
  }
  if (version === known) return { version, positions, forks, next }
  const history = [...(state.leader?.runs ?? []), ...state.tasks.flatMap((t) => t.runs)]
    .filter((r: Run) => r.state !== 'running' && r.log)
    .map((r: Run) => [r.id, record(r)] as const)
  return { version, positions, forks, next, state, history }
}

export async function inspect(
  { workspace, args: a, name, fleet, role, turn }: RuntimeRequest,
  signal: AbortSignal,
  emit: (line: string) => void | Promise<void>,
) {
  const ws = selectRuns(workspace, a.op === 'list' || a.resume ? undefined : fleet)
  if (a.op === 'session') need(!role, 'Only a user can attach interactively')
  if (role) need(role === 'leader' || ['status', 'diff', 'locate'].includes(a.op), 'Worker cannot inspect this Run')
  if (a.op === 'observe') {
    need(!role, 'Only a user can observe Runs')
    const allowed =
      a.approval &&
      registry(deviceDirectory(), scope(workspace, a.approval.origin))
        .permissions(a.approval.device)
        .includes('approval')
    return observe(ws, a.selected, signal, !!allowed)
  }
  if (a.op === 'list') {
    need(!role, 'Only a user can list Runs')
    return listRuns(ws)
  }
  const dir = await locate(ws, { ...a, fleet })
  if (a.op === 'locate') return dir
  if (role) {
    need(text(turn) && text(fleet), 'Missing active turn')
    const { state } = loadRun(dir, 'none')
    if (role === 'review') {
      const audit = state.audits.at(-1)
      need(audit?.state === 'running' && audit.id === turn, 'Stale reviewer')
    } else callers.run({ role, turn }, () => actor(state))
  }
  if (a.dir) need(dir === a.dir, 'Conversation changed. Reopen the Run.')
  switch (a.op) {
    case 'history':
      return read(dir)
    case 'status': {
      const { state, next: data } = await pollView(dir, undefined, undefined, name)
      return { data, result: name ? outcome(state, name, data.head) : undefined }
    }
    case 'report': {
      const state = read(dir)
      requirePlan(state)
      return deliveryReport(state)
    }
    case 'brief': {
      const state = read(dir)
      return nativeBrief(state, name === 'review' ? undefined : task(state, name!))
    }
    case 'progress': {
      const state = loadRun(dir, 'none').state
      const run = state.leader?.runs.at(-1)
      const steps = run && Number.isSafeInteger(a.offset) ? progressSteps(run) : []
      const offset = run?.id === a.after && a.offset >= 0 && a.offset <= steps.length ? a.offset : 0
      return {
        name: state.name,
        pr: state.pr,
        state: state.leader?.state,
        tool: state.leader?.agent.tool,
        id: run?.id,
        steps: steps.slice(offset),
        total: steps.length,
      }
    }
    case 'session':
      return attachMode(loadRun(dir, 'none').state, name!)
    case 'logs':
    case 'diff':
      need(text(name), 'Missing task')
      if (a.op === 'diff') return diff(dir, name)
      if (a.follow) return follow(dir, name, a, emit, signal)
      return recent(dir, name, a)
    default:
      throw Error('Unknown inspection')
  }
}
