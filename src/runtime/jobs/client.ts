import { boundId } from '../../store/db/runs/binding.ts'
import { cleanEnv } from '../../agents/stream.ts'
import { callRuntime } from '../rpc/client.ts'
import { operations, type BackgroundJob } from '../rpc/protocol.ts'
import type { Fields } from '../../types.ts'

// Only launches carry a shell environment. Never install it on the server or
// put it in the Run, and never forward the invoking turn's Fleet identity.
export async function startWorker(request: Fields) {
  const { dir, runId, ...worker } = request
  return runJob(dir, { kind: 'worker', worker }, runId)
}

export async function runJob(dir: string, job: BackgroundJob, runId = boundId(dir)) {
  return (await callRuntime({ method: 'job', dir, runId, job, env: cleanEnv() })).value as Fields
}

export function background(dir: string, kind: 'wake' | 'follow', runId = boundId(dir)) {
  // Submission can fail after a successful commit. The event stays in the Run.
  void runJob(dir, { kind }, runId).catch(() => {})
}

// Foreground operations keep the caller identity in the isolated job process.
// The server never changes its own cwd or environment.
export async function operate<T = Fields>(
  op: string,
  dir: string,
  args: Fields,
  name?: string,
  sub?: string,
  runId = boundId(dir),
) {
  const kind = operations.find((k) => k === op)
  if (!kind) throw Error('Unknown runtime operation')
  return (
    await callRuntime({
      method: 'operation',
      op: kind,
      dir,
      runId,
      args,
      name,
      sub,
      cwd: process.cwd(),
      env: process.env,
    })
  ).value as T
}
