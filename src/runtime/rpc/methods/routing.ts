import { inspect, screen } from './runs/inspect.ts'
import { scheduleJob } from '../../jobs/scheduler.ts'
import { hostRequest } from './jobs.ts'
import { dispatchWorker } from './worker/dispatch.ts'
import { dashboardRequest, workspaceRequest } from './runs/conversation.ts'
import { waitForAnswer, handleRequest } from './messaging/mailbox.ts'
import { withWriteSlot } from '../../../store/lock.ts'
import { need, text } from '../../../governance/git.ts'
import { savedRuns } from '../../../store/store.ts'
import { isMailboxMethod, type HostRequest, type RuntimeRequest, type RuntimeResult } from '../protocol.ts'

// Once a write commits the sender may have already disconnected. Submit the
// resulting wake here so the host's exit or a failed notification cannot lose it.
export async function dispatch(
  req: RuntimeRequest | HostRequest,
  signal: AbortSignal,
  emit: (line: string) => void | Promise<void> = () => {},
): Promise<RuntimeResult> {
  const wakeEnv = 'wakeEnv' in req ? req.wakeEnv : undefined
  if ('wakeEnv' in req) delete req.wakeEnv
  if (req.method === 'inspect') return { value: await inspect(req, signal, emit) }
  const result: RuntimeResult = await route(req, signal)
  if (result.wake && wakeEnv) {
    try {
      await scheduleJob(result.wake, { kind: 'wake' }, wakeEnv)
      delete result.wake
    } catch {
      // Keep the durable event and return its wake to the original caller.
    }
  }
  return result
}

function route(req: RuntimeRequest | HostRequest, signal: AbortSignal) {
  if ('dir' in req) return hostRequest(req, signal)
  const { method, workspace, role, turn, fleet } = req
  if (!isMailboxMethod(method) && method !== 'answer') {
    need(
      (role === undefined && !turn) || (method === 'dispatch' && role === 'leader'),
      'Only a user can control the dashboard',
    )
    if (method === 'catalog' || method === 'create' || method === 'list' || method === 'usage')
      return workspaceRequest(req)
  }
  need(role === undefined || (text(role) && text(turn) && text(fleet)), 'Invalid Fleet caller')
  const { list, runDir } = savedRuns(workspace)
  need(
    fleet || list.length === 1,
    list.length ? 'Select --run NAME from ' + list.join(', ') : 'No runs here. Use fleet run GOAL.',
  )
  const selected = fleet ?? list[0]
  need(list.includes(selected), 'Unknown fleet')
  const dir = runDir(selected)
  if (method === 'answer') return waitForAnswer(dir, req, signal)
  if (!isMailboxMethod(method)) {
    need(req.args.dir === dir, 'Conversation changed. Reopen the Run.')
    if (method === 'screen') return screen(dir, req.args.version, req.args.gitPath).then((value) => ({ value }))
    if (method === 'dispatch') return dispatchWorker(dir, req)
    const invoke = () => dashboardRequest(dir, req, signal)
    // Viewer activity has separate rows. Never wait for a worktree checkout.
    if (method === 'snapshot' || method === 'watch' || method === 'markRead') return invoke()
    return withWriteSlot(dir, invoke, signal)
  }
  const handle = () => handleRequest(req, dir)
  return (method === 'inbox' && !req.args.take) || (method === 'gates' && !req.args.sub)
    ? handle()
    : withWriteSlot(dir, handle, signal)
}
