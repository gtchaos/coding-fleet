import { managedRunId } from '../orchestration/caller.ts'
import { boundId } from '../../store/db/runs/binding.ts'
import { cleanEnv } from '../../agents/stream.ts'
import { callRuntime, UncertainDelivery } from '../rpc/client.ts'
import type { Operation, BackgroundJob, WorkerLaunch } from '../rpc/protocol.ts'
import { isRecord, type Fields } from '../../types.ts'

// Only launches carry a shell environment. Never install it on the server or
// put it in the Run, and never forward the invoking turn's Fleet identity.
export async function startWorker(request: WorkerLaunch & { dir: string; runId?: string }) {
  const { dir, runId, ...worker } = request
  const reply = await runJob(dir, { kind: 'worker', worker }, runId)
  if (
    reply.started !== true ||
    reply.task !== worker.name ||
    typeof reply.id !== 'string' ||
    !reply.id ||
    typeof reply.pid !== 'number' ||
    !Number.isSafeInteger(reply.pid) ||
    reply.pid <= 1
  )
    throw new UncertainDelivery()
  return { task: worker.name, id: reply.id, pid: reply.pid }
}

export async function runJob(dir: string, job: BackgroundJob, runId = boundId(dir)) {
  const { value } = await callRuntime({ method: 'job', dir, runId, job, env: cleanEnv() })
  if (!isRecord(value) || (job.kind === 'resume' && typeof value.failed !== 'boolean')) throw new UncertainDelivery()
  return value
}

export function background(dir: string, kind: 'wake' | 'follow', runId = boundId(dir)) {
  // Submission can fail after a successful commit. The event stays in the Run.
  void runJob(dir, { kind }, runId).catch(() => {})
}

// Foreground operations keep the caller identity in the isolated job process.
// The server never changes its own cwd or environment.
export async function operate<T = Fields>(request: Operation, runId = boundId(request.dir) ?? managedRunId()) {
  return (
    await callRuntime({
      ...request,
      method: 'operation',
      runId,
      cwd: process.cwd(),
      env: process.env,
    })
  ).value as T
}
