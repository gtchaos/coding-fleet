import { Worker, workerData, parentPort } from 'node:worker_threads'
import { need, text } from '../../../../governance/git.ts'
import { callers } from '../../../../orchestration/caller.ts'
import { dispatch, failStart } from '../../../../orchestration/dispatch.ts'
import { control, finishWorker } from '../../../../orchestration/workers.ts'
import { captureNotice } from '../messaging/mailbox.ts'
import { images, type HostRequest, type RuntimeRequest, type RuntimeResult } from '../../protocol.ts'

// Worktree creation can run a repository's synchronous post-checkout hook.
// Keep its Run lock and Git work off the shared socket event loop.
export function dispatchWorker(
  dir: string,
  request: RuntimeRequest | Extract<HostRequest, { method: 'finishWorker' | 'control' }>,
) {
  return new Promise<RuntimeResult>((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: { dir, request } })
    worker.once('message', ({ result, error }) => (error ? reject(Error(error)) : resolve(result)))
    worker.once('error', reject)
    worker.once('exit', () => reject(Error('Worker dispatch interrupted')))
  })
}

function start(dir: string, { name, args: a, role, turn }: RuntimeRequest) {
  need(text(name) && text(a.dispatchId) && Number.isSafeInteger(a.pid) && a.pid > 1, 'Missing worker host')
  process.kill(a.pid, 0)
  const instruction = a.assignment ? { expected: a.assignment, body: a.message, images: images(a.images) } : undefined
  return callers.run({ role, turn }, () =>
    dispatch(dir, name, { id: a.dispatchId, pid: a.pid, verifyOnly: a['verify-only'], once: a.once }, instruction),
  )
}

if (parentPort && workerData?.request) {
  try {
    const { dir, request: req } = workerData
    const result = captureNotice(() => {
      if (req.method === 'finishWorker') {
        const { name, attempt, pid, result } = req
        return result.state === 'dispatch_failed'
          ? failStart(dir, name, attempt, pid, result.error)
          : finishWorker(dir, name, attempt, pid, result)
      }
      if (req.method === 'control') return { value: control(dir, req.name, req, req.command) }
      return start(dir, req)
    })
    parentPort.postMessage({ result })
  } catch (error) {
    parentPort.postMessage({ error: (error as Error).message })
  }
}
