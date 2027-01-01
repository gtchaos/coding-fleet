import { binding, boundId } from '../../../store/db/runs/binding.ts'
import { ensureWake } from '../../jobs/wake.ts'
import { remoteAction, type RemoteMethod } from '../../../shared/protocol/actions.ts'
import { withWriteSlot } from '../../../store/lock.ts'
import { need, text } from '../../../governance/git.ts'
import { selectRuns } from '../../../store/store.ts'
import {
  isMailboxMethod,
  type RpcRequest,
  type RuntimeRequest,
  type MailboxMethod,
  type RuntimeResult,
} from '../protocol.ts'

function isRemote(req: RpcRequest): req is RuntimeRequest<RemoteMethod> {
  return 'workspace' in req && !!remoteAction(req.method)
}
function isMailbox(req: RpcRequest): req is RuntimeRequest<MailboxMethod> {
  return isMailboxMethod(req.method)
}

// Once a write commits the sender may have already disconnected. Submit the
// resulting wake here so the host's exit or a failed notification cannot lose it.
export async function dispatch(
  req: RpcRequest,
  signal: AbortSignal,
  shutdown: AbortSignal,
  emit: (line: string) => void | Promise<void> = () => {},
): Promise<RuntimeResult> {
  if ('workspace' in req && req.role && req.turn) need(req.runId, 'Stale sender or inbox. Missing Run ID')
  if ('workspace' in req && req.role && req.runId) {
    need(
      req.method === 'inspect' || req.method === 'dispatch' || isMailbox(req) || req.method === 'answer',
      'Invalid participant operation',
    )
    const { participantRun } = await import('../../orchestration/participant.ts')
    const target = participantRun(req.runId, req.role, req.turn, req.workspace, req.run)
    return binding.run({ dir: target.dir, id: req.runId }, () =>
      dispatchResolved({ ...req, workspace: target.workspace, run: target.name }, signal, shutdown, emit),
    )
  }
  return dispatchResolved(req, signal, shutdown, emit)
}

async function dispatchResolved(
  req: RpcRequest,
  signal: AbortSignal,
  shutdown: AbortSignal,
  emit: (line: string) => void | Promise<void>,
): Promise<RuntimeResult> {
  const wakeEnv = 'wakeEnv' in req ? req.wakeEnv : undefined
  if ('wakeEnv' in req) delete req.wakeEnv
  need(!('role' in req) || req.role !== ':chat', 'Only a user or a Run participant may use this operation')
  if (req.method === 'shell') {
    need(
      req.role === undefined && !req.turn && !req.run && !req.runId && !req.name && !('dir' in req),
      'Only a user can use an independent terminal',
    )
    need(wakeEnv && !wakeEnv.FLEET_ROLE && !wakeEnv.FLEET_TURN, 'Missing user environment')
    const { terminal } = await import('../../terminal/service.ts')
    shutdown.throwIfAborted()
    return { value: await terminal(req.workspace.root, req.args, wakeEnv, req.grant) }
  }
  if (isRemote(req)) {
    const { remoteRequest } = await import('./runs/remote.ts')
    shutdown.throwIfAborted()
    const result = await remoteRequest(req, signal, wakeEnv)
    const id = result.runId ?? req.runId
    if (result.wake && id && wakeEnv) ensureWake(result.wake, id, wakeEnv, result.liveWake)
    return { value: result.value }
  }
  if (req.method === 'inspect') {
    const { inspect } = await import('./runs/inspect.ts')
    shutdown.throwIfAborted()
    return { value: await inspect(req, signal, emit) }
  }
  if (req.method === 'conversation') {
    need(req.role === undefined && !req.turn, 'Only a user can use a conversation')
    const { conversationRequest } = await import('./conversation.ts')
    shutdown.throwIfAborted()
    const result = await conversationRequest(req, shutdown, wakeEnv)
    if (result.wake && result.runId && wakeEnv) ensureWake(result.wake, result.runId, wakeEnv, true)
    return { value: result.value }
  }
  const result: RuntimeResult = await route(req, signal, shutdown)
  if (wakeEnv && (req.method === 'create' || req.method === 'chat' || req.method === 'decision')) {
    const dir =
      req.method === 'create'
        ? result.value
        : req.method === 'chat' && req.name === 'leader'
          ? req.args.dir
          : result.wake
    const id = result.runId ?? req.runId
    if (text(dir) && id) ensureWake(dir, id, wakeEnv)
    return result
  }
  if (result.wake && wakeEnv) {
    try {
      const { scheduleJob } = await import('../../jobs/scheduler.ts')
      await scheduleJob(result.wake, { kind: 'wake' }, wakeEnv)
      delete result.wake
    } catch {
      // Keep the durable event and return its wake to the original caller.
    }
  }
  return result
}

async function route(
  req: Exclude<RpcRequest, RuntimeRequest<RemoteMethod | 'inspect' | 'conversation' | 'shell'>>,
  signal: AbortSignal,
  shutdown: AbortSignal,
) {
  // Do not admit new work after shutdown, even if it began during a cold import.
  // A disconnected caller alone does not cancel mutations that own durable receipts.
  if ('dir' in req) {
    const { hostRequest } = await import('./jobs.ts')
    shutdown.throwIfAborted()
    return hostRequest(req, signal)
  }
  const { method, workspace, role, turn, run } = req
  if (!isMailboxMethod(method) && method !== 'answer') {
    need(
      (role === undefined && !turn) || (method === 'dispatch' && role === 'leader'),
      'Only a user can control the dashboard',
    )
  }
  if (method === 'storage') {
    const { storage } = await import('../../../store/storage.ts')
    shutdown.throwIfAborted()
    return { value: await storage(workspace, req.args, signal) }
  }
  if (
    method === 'access' ||
    method === 'catalog' ||
    method === 'navigation' ||
    method === 'create' ||
    method === 'list' ||
    method === 'usage'
  ) {
    const { workspaceRequest } = await import('./runs/dashboard.ts')
    shutdown.throwIfAborted()
    return workspaceRequest(req, signal)
  }
  need(role === undefined || (text(role) && text(turn) && text(run)), 'Invalid Fleet caller')
  const { list, runDir } = selectRuns(workspace, run)
  need(
    run || list.length === 1,
    list.length ? 'Select --run NAME from ' + list.join(', ') : 'No runs here. Use fleet run GOAL.',
  )
  const selected = run ?? list[0]
  need(list.includes(selected), 'Unknown fleet')
  const dir = runDir(selected)
  if (role) need(boundId(dir) === req.runId, 'Wrong Run')
  if (method === 'answer') {
    const { waitForAnswer } = await import('./messaging/mailbox.ts')
    shutdown.throwIfAborted()
    return waitForAnswer(dir, req, signal)
  }
  need(method !== 'runtimeStatus' && method !== 'restartIdle', 'Unknown runtime method')
  const mailbox = isMailbox(req)
  if (!mailbox) need(req.args.dir === dir, 'Conversation changed. Reopen the Run.')
  if (method === 'dispatch') {
    const { dispatchWorker } = await import('./worker/dispatch.ts')
    shutdown.throwIfAborted()
    return dispatchWorker(dir, req)
  }
  if (!mailbox) {
    if (method === 'screen') {
      const { screen } = await import('./runs/inspect.ts')
      shutdown.throwIfAborted()
      return { value: await screen(dir, req.args.version, req.args.gitPath) }
    }
    const { dashboardRequest } = await import('./runs/dashboard.ts')
    shutdown.throwIfAborted()
    const invoke = () => dashboardRequest(dir, req, signal)
    // Viewer activity has separate rows. Never wait for a worktree checkout.
    if (method === 'snapshot' || method === 'watch' || method === 'markRead') return invoke()
    return withWriteSlot(dir, invoke, signal)
  }
  const { handleRequest } = await import('./messaging/mailbox.ts')
  shutdown.throwIfAborted()
  const handle = () => handleRequest(req, dir)
  return (method === 'inbox' && !req.args.take) || (method === 'gates' && !req.args.sub)
    ? handle()
    : withWriteSlot(dir, handle, signal)
}
