import { Worker, workerData, parentPort } from 'node:worker_threads'
import { need, text } from '../../../../governance/git.ts'
import type { UsageScope, workspaceUsage } from '../../../../store/usage.ts'
import type { summaries } from '../../../../store/view.ts'
import type { selectRuns } from '../../../../store/store.ts'
import { isRecord, type Route } from '../../../../types.ts'
import type { DispatchRequest, HostRequest, RuntimeRequest, RuntimeResult } from '../../protocol.ts'

type WorkerRequest = DispatchRequest | Extract<HostRequest, { method: 'finishWorker' | 'control' }>

// Worktree creation can run a repository's synchronous post-checkout hook.
// Keep its Run lock and Git work off the shared socket event loop.
export function dispatchWorker(dir: string, request: WorkerRequest) {
  return offload<RuntimeResult>({ dir, request })
}

// A list may need several Git ancestry checks per Run. Keep the shared
// socket responsive even if one repository has a slow filesystem.
export async function listRuns({ list, runDir }: ReturnType<typeof selectRuns>) {
  if (!list.length) return []
  return offload<ReturnType<typeof summaries>>({ dirs: new Map(list.map((name) => [name, runDir(name)])) })
}
// A local diagnostic can probe many repositories. Keep it off the shared socket.
export function upgradeReport() {
  return offload<Awaited<ReturnType<typeof import('../../../workspaces/preview.ts').workspaceUpgrade>>>({
    upgrade: true,
  })
}
export function usageReport(ws: RuntimeRequest['workspace'], scope: UsageScope) {
  return offload<ReturnType<typeof workspaceUsage>>({ usage: { ws, scope } })
}
// Catalog and sandbox probes can block. Use the Server's launch environment
// for this request without changing the Runtime process or its other users.
export async function resolveRunAgent(root: string, tool: string, vendors: string[], env?: NodeJS.ProcessEnv) {
  if (!env || env.FLEET_ROLE || env.FLEET_TURN) return
  return offload<Route | undefined>({ agent: { root, tool, vendors } }, env)
}
function offload<T>(data: object, env?: NodeJS.ProcessEnv) {
  return new Promise<T>((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: data, env })
    worker.once('message', ({ result, error }) => (error ? reject(Error(error)) : resolve(result)))
    worker.once('error', reject)
    worker.once('exit', () => reject(Error('Worker dispatch interrupted')))
  })
}

if (parentPort && workerData?.agent) {
  const { runAgent } = await import('../runs/agents.ts')
  const { root, tool, vendors } = workerData.agent
  parentPort.postMessage({ result: runAgent(root, tool, vendors) })
} else if (parentPort && workerData?.upgrade) {
  const { workspaceUpgrade } = await import('../../../workspaces/preview.ts')
  parentPort.postMessage({ result: await workspaceUpgrade() })
} else if (parentPort && workerData?.usage) {
  const { nativeUsage } = await import('../../../../store/native-usage.ts')
  const { workspaceUsage } = await import('../../../../store/usage.ts')
  const { ws, scope } = workerData.usage
  const since = new Date()
  since.setHours(0, 0, 0, 0)
  since.setDate(since.getDate() - 365)
  parentPort.postMessage({ result: workspaceUsage(ws, scope, since.getTime(), await nativeUsage()) })
} else if (parentPort && workerData?.dirs) {
  const { summaries } = await import('../../../../store/view.ts')
  const dirs: Map<string, string> = workerData.dirs
  parentPort.postMessage({ result: summaries({ list: [...dirs.keys()], runDir: (name) => dirs.get(name)! }) })
} else if (parentPort && workerData?.request) {
  try {
    const { binding } = await import('../../../../store/db/runs/binding.ts')
    const { callers } = await import('../../../orchestration/caller.ts')
    const { dispatch, failStart } = await import('../../../orchestration/dispatch.ts')
    const { control, finishWorker } = await import('../../../orchestration/workers.ts')
    const { captureNotice } = await import('../messaging/mailbox.ts')
    const { images } = await import('../../protocol.ts')
    const { dir, request: req }: { dir: string; request: WorkerRequest } = workerData
    if (req.runId) binding.enterWith({ dir, id: req.runId })
    const result = captureNotice(() => {
      if (req.method === 'finishWorker') {
        const { name, attempt, pid, result } = req
        return result.state === 'dispatch_failed'
          ? failStart(dir, name, attempt, pid, result.error)
          : finishWorker(dir, name, attempt, pid, result)
      }
      if (req.method === 'control') {
        const { role, turn, run } = req
        need((!role && !turn) || (role === 'leader' && text(run) && text(turn)), 'Invalid task controller')
        return callers.run({ role, turn }, () => ({ value: control(dir, req.name, req, req.command) }))
      }
      const { name, args: a, role, turn } = req
      need(text(name) && text(a.dispatchId) && Number.isSafeInteger(a.pid) && a.pid > 1, 'Missing worker host')
      need(
        (a.once === undefined || typeof a.once === 'boolean') &&
          (a['verify-only'] === undefined || typeof a['verify-only'] === 'boolean'),
        'Invalid dispatch options',
      )
      need(
        a.assignment
          ? typeof a.message === 'string' &&
              Array.isArray(a.assignment.attempts) &&
              a.assignment.attempts.length <= 1 &&
              a.assignment.attempts.every((entry) => text(entry?.id)) &&
              (a.assignment.transfer === undefined ||
                (isRecord(a.assignment.transfer) &&
                  (a.assignment.transfer.from === undefined || text(a.assignment.transfer.from))))
          : a.assignment === undefined && a.message === undefined && a.images === undefined,
        'Invalid worker instruction',
      )
      process.kill(a.pid, 0)
      const instruction = a.assignment
        ? { expected: a.assignment, body: a.message, images: images(a.images) }
        : undefined
      return callers.run({ role, turn }, () =>
        dispatch(dir, name, { id: a.dispatchId, pid: a.pid, verifyOnly: a['verify-only'], once: a.once }, instruction),
      )
    })
    parentPort.postMessage({ result })
  } catch (error) {
    parentPort.postMessage({ error: (error as Error).message })
  }
}
