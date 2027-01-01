import { localOwner } from '../../../conversations/actions.ts'
import { conversations } from '../../../../store/db/conversations.ts'
import { stateAccess, workspaceAccess } from '../../../../agents/doctor.ts'
import { settings, chatPermissions, update } from '../../../../store/settings.ts'
import { randomUUID } from 'node:crypto'
import { need, text } from '../../../../governance/git.ts'
import { runCatalog, createRun, chatSendLeader, send } from '../../../orchestration/leader.ts'
import { resolveGate } from '../../../orchestration/protocol.ts'
import { control } from '../../../orchestration/workers.ts'
import { changedRun, markRead } from '../../../../store/db/runs/activity.ts'
import { watch, leave } from '../../../../store/presence.ts'
import { runId } from '../../../../store/db/runs/run-store.ts'
import { renameRun, selectRuns } from '../../../../store/store.ts'
import { usageReport, listRuns, upgradeReport } from '../worker/dispatch.ts'
import type { RunArgs } from '../../arguments.ts'
import { images, type RuntimeRequest, type RuntimeResult } from '../../protocol.ts'

export async function workspaceRequest(
  { method, workspace: ws, args: a }: RuntimeRequest<'access' | 'create' | 'usage' | 'list' | 'catalog' | 'navigation'>,
  signal: AbortSignal,
): Promise<RuntimeResult> {
  if (method === 'access')
    return { value: { ...workspaceAccess(ws, a.committed), workspaceUpgrade: await upgradeReport() } }
  if (method === 'navigation') {
    const { localNavigation, validateDestination } = await import('../../../workspaces/navigation.ts')
    if (a.target) return { value: validateDestination(ws, a.target, a.run) }
    const { awaitingPermission } = await import('../conversation.ts')
    return { value: localNavigation(ws, awaitingPermission) }
  }
  if (method === 'catalog') {
    const profile = settings()
    return {
      value: {
        ...runCatalog({ ...selectRuns(ws, undefined, true), dir: null }),
        permissions: profile.chatPermissions,
        workMode: profile.workMode ?? 'self',
        hasConversations: conversations(ws, localOwner).exists(),
        access: stateAccess(ws.home),
      },
    }
  }
  if (method === 'usage') {
    const scope = a.scope ?? 'project'
    need(scope === 'global' || scope === 'project', 'Unknown usage scope')
    return { value: await usageReport(ws, scope) }
  }
  if (method === 'list') {
    const location = selectRuns(ws, undefined, true)
    return { value: (await listRuns(location)).map((row) => ({ ...row, dir: location.runDir(row.run) })) }
  }
  need(method === 'create' && ['auto', 'ask'].includes(a.permissions), 'Invalid conversation request')
  if (a.defaultPermissions) need(a.permissions === chatPermissions(), 'Permissions changed. Send again to review them.')
  const timeout = a.timeout ?? 900
  need(Number.isInteger(timeout) && timeout > 0 && timeout <= 3600, 'Timeout must be 1–3600 seconds')
  const access = stateAccess(ws.home)
  need(access === 'ok', access + '. Run fleet doctor.')
  if (a.remember)
    update((settings) => {
      settings.chatPermissions = a.permissions
    })
  const dir = await createRun(
    ws.root,
    {
      members: a.members,
      expectedOrigin: a.expectedOrigin,
      permissions: a.permissions,
      timeout,
      publish: a.publish,
      vendors: a.vendors,
      multiline: true,
    },
    a.message,
    a.agent,
    undefined,
    images(a.images),
    ws.home,
    () => signal.throwIfAborted(),
  )
  return { value: dir, runId: runId(dir) }
}

export function dashboardRequest(
  dir: string,
  { method, name, args: a }: RuntimeRequest<Exclude<keyof RunArgs, 'screen'>>,
  signal: AbortSignal,
): RuntimeResult {
  switch (method) {
    case 'snapshot':
      return { value: changedRun(dir, a.version) }
    case 'watch': {
      signal.throwIfAborted()
      const visit = randomUUID()
      const since = watch(dir, visit, process.pid)
      function release() {
        try {
          leave(dir, visit, process.pid)
        } catch (error) {
          // SQLite may still be busy when the socket closes. The visit ID
          // keeps a deferred cleanup from ever removing a different viewer.
          const code = (error as { errcode?: number }).errcode
          if (code === 5 || code === 6) setTimeout(release, 1000).unref()
        }
      }
      signal.addEventListener('abort', release, { once: true })
      return { value: since }
    }
    case 'markRead':
      need(text(name) && text(a.id), 'Missing read position')
      return { value: markRead(dir, name, a.id) }
    case 'decision': {
      let wake
      const value = resolveGate(dir, a.id, a.message, () => {
        wake = dir
      })
      return { value, wake }
    }
    case 'rename':
      return { value: renameRun(dir, a.title) }
    case 'stop':
      need(text(name) && text(a.attempt), 'Missing active attempt')
      return { value: control(dir, name, { attempt: a.attempt }, 'stop') }
    case 'chat': {
      need(text(name) && a.expected !== undefined, 'Missing chat recipient or attempt')
      const files = images(a.images)
      const value =
        name === 'leader'
          ? chatSendLeader(dir, a.message, { transferId: a.expected, images: files })
          : send(dir, name, a.message, { expected: a.expected, multiline: true, images: files })
      return { value }
    }
    default:
      throw Error('Unknown runtime method')
  }
}
