import { boundId } from '../../../../store/db/runs/binding.ts'
import { loadRun, runId as identity } from '../../../../store/db/runs/run-store.ts'
import type { Fields, Run, Attempt } from '../../../../types.ts'
import { need, text } from '../../../../governance/git.ts'
import {
  activity,
  follow,
  liveActivity,
  participantUsage,
  progressSteps,
  recent,
  record,
  recordedUsage,
} from '../../../orchestration/logs.ts'
import { changedRun } from '../../../../store/db/runs/activity.ts'
import { read, selectRuns, remoteRuns, task } from '../../../../store/store.ts'
import { listRuns } from '../worker/dispatch.ts'
import { pollView } from '../../../../store/view.ts'
import { requirePlan, requireProject } from '../../../../store/workspace.ts'
import type { RuntimeRequest } from '../../protocol.ts'

// Exact custom names take precedence over the generated short form.
export async function locate(ws: ReturnType<typeof selectRuns>, options: Fields) {
  const { list, runDir } = ws
  const { cmd, resume } = options
  let run = options.run
  if (resume) {
    run = !list.includes(resume) && /^[0-9a-f]{8}$/i.test(resume) ? 'run-' + resume.toLowerCase() : resume
    need(list.includes(run), 'Unknown Run. Use fleet list to find a saved Run in this workspace.')
  }
  if (cmd === 'tui' && !run) {
    if (options.chatFirst || !list.length) return ''
    if (list.length > 1) run = (await listRuns(ws)).find((r) => r.state !== 'unavailable')?.run
  }
  if (!list.length && ['audit', 'gate', 'pr', 'claim', 'dispatch', 'fork'].includes(cmd)) requireProject(ws)
  need(
    run || list.length === 1,
    list.length
      ? 'Select ' + (cmd === 'tui' ? '--resume ID' : '--run NAME') + ' from ' + list.join(', ')
      : 'No runs here. Use fleet run GOAL.',
  )
  const key = run ?? list[0]
  need(list.includes(key), 'Unknown fleet')
  return runDir(key)
}

export function participantDetails(s: Run, row: Fields) {
  const attempts: Attempt[] =
    (row.task === 'leader' ? s.leader : s.tasks.find((t) => t.id === row.task))?.attempts ?? []
  const attempt = attempts.at(-1)
  return {
    usage: participantUsage(s, row),
    lines: liveActivity(s, row.task, 6),
    current: attempt && row.state === 'running' ? activity(attempt) : { stats: recordedUsage(attempt), lines: [] },
    tools: attempt && row.state === 'running' ? activity(attempt, true).lines : [],
  }
}

// Reuse the immutable state while polling a busy log. A cache miss reads
// the saved Run, and a matching client revision never needs the mail again.
const screens = new Map<string, { state: Run; version: string }>()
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
  const version = saved!.version
  for (const row of next.tasks) {
    // Preserve the empty host field on the details page across JSON encoding.
    if ('originalHost' in row) row.originalHost ??= null
    row.details = participantDetails(state, row)
  }
  if (version === known) return { version, positions, next }
  const history = [...(state.leader?.attempts ?? []), ...state.tasks.flatMap((t) => t.attempts)]
    .filter((r: Attempt) => r.state !== 'running' && r.log)
    .map((r: Attempt) => [r.id, record(r)] as const)
  return { version, positions, next, state, history }
}

export async function inspect(
  { workspace, args: a, name, run, runId, role, turn }: RuntimeRequest<'inspect'>,
  signal: AbortSignal,
  emit: (line: string) => void | Promise<void>,
) {
  if (a.op === 'observe' || a.op === 'chatHistory') {
    need(!role, 'Only a user can observe Runs')
    const { deviceGrant } = await import('../../../../devices/scope.ts')
    const { permits } = await import('../../../../devices/registry.ts')
    const { observe, chatHistory } = await import('./observe.ts')
    const observer = a.approval
    function authorize() {
      // Local observers include the Host's notification monitor.
      if (!observer) return []
      const grant = deviceGrant(workspace, observer.origin, observer.device, observer.revision)
      need(grant && permits(grant, 'read'), 'Access revoked')
      return grant.allow
    }
    const permissions = authorize()
    const ws = remoteRuns(workspace)
    const result =
      a.op === 'chatHistory'
        ? chatHistory(ws, a.selected, a.mode, a.cursor)
        : await observe(
            ws,
            a.selected,
            signal,
            permissions.includes('approval'),
            permissions.includes('code'),
            permissions.includes('projects'),
            { checkHead: a.checkHead, toolPath: permissions.includes('create') ? a.toolPath : undefined },
          )
    authorize()
    return result
  }
  const ws = selectRuns(
    workspace,
    a.op === 'list' || (a.op === 'locate' && a.resume) ? undefined : run,
    a.op === 'list',
  )
  if (a.op === 'session') need(!role, 'Only a user can attach interactively')
  if (role) need(role === 'leader' || ['status', 'diff', 'locate'].includes(a.op), 'Worker cannot inspect this Run')
  if (a.op === 'list') {
    need(!role, 'Only a user can list Runs')
    return listRuns(ws)
  }
  const dir = await locate(ws, { ...a, run })
  if (role && runId) need(boundId(dir) === runId, 'Wrong Run')
  if (a.op === 'locate') {
    if (runId) need(identity(dir) === runId, 'Run replaced. Reopen Fleet before continuing.')
    return dir
  }
  if (role) {
    need(text(turn) && text(run), 'Missing active turn')
    if (role === 'review') {
      const audit = loadRun(dir, 'none').state.audits.at(-1)
      need(audit?.state === 'running' && audit.id === turn, 'Stale reviewer')
    } else {
      const { actor } = await import('../../../orchestration/protocol.ts')
      const { callers } = await import('../../../orchestration/caller.ts')
      const { state } = loadRun(dir, 'none')
      callers.run({ role, turn }, () => actor(state))
    }
  }
  if ('dir' in a && a.dir) need(dir === a.dir, 'Conversation changed. Reopen the Run.')
  switch (a.op) {
    case 'history':
      return read(dir)
    case 'status': {
      const { state, next: data } = await pollView(dir, undefined, undefined, name)
      if (!name) return { data }
      const { outcome } = await import('../../../../tui/thread.ts')
      return { data, result: outcome(state, name, data.head) }
    }
    case 'report': {
      const { deliveryReport } = await import('../../../../store/report.ts')
      const state = read(dir)
      requirePlan(state)
      return deliveryReport(state)
    }
    case 'brief': {
      const { nativeBrief } = await import('../../../../governance/brief.ts')
      const state = read(dir)
      return nativeBrief(state, name === 'review' ? undefined : task(state, name!))
    }
    case 'progress': {
      const state = loadRun(dir, 'none').state
      const turn = state.leader?.attempts.at(-1)
      const steps = turn && Number.isSafeInteger(a.offset) ? progressSteps(turn) : []
      const offset =
        turn?.id === a.after && a.offset !== undefined && a.offset >= 0 && a.offset <= steps.length ? a.offset : 0
      return {
        name: state.name,
        pr: state.pr,
        state: state.leader?.state,
        tool: state.leader?.agent.tool,
        id: turn?.id,
        steps: steps.slice(offset),
        total: steps.length,
      }
    }
    case 'session': {
      const { attachMode } = await import('../../../orchestration/attach.ts')
      return attachMode(loadRun(dir, 'none').state, name!)
    }
    case 'diff': {
      need(text(name), 'Missing task')
      const { diff } = await import('../../../orchestration/workers.ts')
      return diff(dir, name)
    }
    case 'logs':
      need(text(name), 'Missing task')
      if (a.follow) return follow(dir, name, a, emit, signal)
      return recent(dir, name, a)
    default:
      throw Error('Unknown inspection')
  }
}
