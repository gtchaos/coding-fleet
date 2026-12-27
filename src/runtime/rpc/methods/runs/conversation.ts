import { need, text } from '../../../../governance/git.ts'
import { runCatalog, createRun, chatSendLeader, send } from '../../../../orchestration/leader.ts'
import { resolveGate } from '../../../../orchestration/protocol.ts'
import { control } from '../../../../orchestration/workers.ts'
import { changedRun } from '../../../../store/db/runs/run-store.ts'
import { renameRun, savedRuns } from '../../../../store/store.ts'
import { workspaceUsage } from '../../../../store/usage.ts'
import { summaries } from '../../../../store/view.ts'
import { images, type RuntimeRequest, type RuntimeResult } from '../../protocol.ts'

export function workspaceRequest({ method, workspace: ws, args: a }: RuntimeRequest): RuntimeResult {
  if (method === 'catalog') return { value: runCatalog(savedRuns(ws)) }
  if (method === 'usage') return { value: workspaceUsage(ws) }
  if (method === 'list') {
    const location = savedRuns(ws)
    return { value: summaries(location).map((row) => ({ ...row, dir: location.runDir(row.fleet) })) }
  }
  need(method === 'create' && ['auto', 'ask'].includes(a.permissions), 'Invalid conversation request')
  const dir = createRun(
    ws.root,
    { permissions: a.permissions, timeout: a.timeout, publish: a.publish, vendors: a.vendors, multiline: true },
    a.message,
    a.agent,
    undefined,
    images(a.images),
    ws.home,
  )
  return { value: dir }
}

export function dashboardRequest(dir: string, { method, name, args: a }: RuntimeRequest): RuntimeResult {
  switch (method) {
    case 'snapshot':
      return { value: changedRun(dir, a.version) }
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
