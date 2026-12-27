import { dispatchWorker } from './worker/dispatch.ts'
import { dashboardRequest, workspaceRequest } from './runs/conversation.ts'
import { handleRequest } from './messaging/mailbox.ts'
import { withWriteSlot } from '../../../store/lock.ts'
import { need, text } from '../../../governance/git.ts'
import { savedRuns } from '../../../store/store.ts'
import { isMailboxMethod, type RuntimeRequest } from '../protocol.ts'

export function dispatch(req: RuntimeRequest, signal: AbortSignal) {
  const { method, workspace, role, turn, fleet } = req
  if (!isMailboxMethod(method)) {
    need(role === undefined && !turn, 'Only a user can control the dashboard')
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
  if (!isMailboxMethod(method)) {
    need(req.args.dir === dir, 'Conversation changed. Reopen the Run.')
    if (method === 'dispatch') return dispatchWorker(dir, req)
    const invoke = () => dashboardRequest(dir, req)
    return method === 'snapshot' ? invoke() : withWriteSlot(dir, invoke, signal)
  }
  const handle = () => handleRequest(req, dir)
  return method === 'inbox' && !req.args.take ? handle() : withWriteSlot(dir, handle, signal)
}
