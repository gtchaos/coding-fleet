import { Worker, workerData, parentPort } from 'node:worker_threads'
import { need, text } from '../../../../governance/git.ts'
import { dispatch } from '../../../../orchestration/dispatch.ts'
import { images, type RuntimeRequest, type RuntimeResult } from '../../protocol.ts'

// Worktree creation can run a repository's synchronous post-checkout hook.
// Keep its Run lock and Git work off the shared socket event loop.
export function dispatchWorker(dir: string, request: RuntimeRequest) {
  return new Promise<RuntimeResult>((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: { dir, request } })
    worker.once('message', ({ value, error }) => (error ? reject(Error(error)) : resolve({ value })))
    worker.once('error', reject)
    worker.once('exit', () => reject(Error('Worker dispatch interrupted')))
  })
}

function start(dir: string, { name, args: a }: RuntimeRequest) {
  need(text(name) && text(a.dispatchId) && Number.isSafeInteger(a.pid) && a.pid > 1, 'Missing worker host')
  process.kill(a.pid, 0)
  return dispatch(dir, name, a.timeout, false, false, {
    expected: a.assignment,
    body: a.message,
    images: images(a.images),
    hostPid: a.pid,
    dispatchId: a.dispatchId,
  })
}

if (parentPort && workerData?.request?.method === 'dispatch') {
  try {
    parentPort.postMessage({ value: start(workerData.dir, workerData.request) })
  } catch (error) {
    parentPort.postMessage({ error: (error as Error).message })
  }
}
