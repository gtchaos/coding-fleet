import { cleanEnv } from '../../agents/stream.ts'
import { callRuntime } from '../rpc/client.ts'
import { operations, type BackgroundJob } from '../rpc/protocol.ts'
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

// Foreground operations keep the caller identity in the isolated job process.
// The server never changes its own cwd or environment.
export async function operate<T = Fields>(op: string, dir: string, args: Fields, name?: string, sub?: string) {
  const kind = operations.find((k) => k === op)
  if (!kind) throw Error('Unknown runtime operation')
  return (
    await callRuntime({ method: 'operation', op: kind, dir, args, name, sub, cwd: process.cwd(), env: process.env })
  ).value as T
}
