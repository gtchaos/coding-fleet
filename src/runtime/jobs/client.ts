import { cleanEnv } from '../../agents/stream.ts'
import { callRuntime } from '../rpc/client.ts'
import type { BackgroundJob } from '../rpc/protocol.ts'
import type { Fields } from '../../types.ts'

// Only launches carry a shell environment. Never install it on the server or
// put it in the Run, and never forward the invoking turn's Fleet identity.
export async function startWorker(request: Fields) {
  const { dir, ...worker } = request
  return runJob(dir, { kind: 'worker', worker })
}

export async function runJob(dir: string, job: BackgroundJob) {
  return (await callRuntime({ method: 'job', dir, job, env: cleanEnv() })).value as Fields
}

export function background(dir: string, kind: 'wake' | 'follow') {
  // Submission can fail after a successful commit. The event stays in the Run.
  void runJob(dir, { kind }).catch(() => {})
}
