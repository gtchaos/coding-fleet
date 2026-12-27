import { boundId } from '../../store/db/runs/binding.ts'
import { cleanEnv } from '../../agents/stream.ts'
import { callRuntime } from '../rpc/client.ts'
import type { HostRequest } from '../rpc/protocol.ts'
import { background, operate } from './client.ts'

export async function callHost(request: Exclude<HostRequest, { method: 'job' }>) {
  request = { ...request, runId: request.runId ?? boundId(request.dir) }
  const result = await callRuntime(request.method === 'finishWorker' ? { ...request, wakeEnv: cleanEnv() } : request)
  const { notice, wake } = result
  if (notice) await notifyUser(notice)
  if (wake) background(wake, 'wake')
  return result
}

export async function notifyUser(notice: NonNullable<import('../rpc/protocol.ts').RuntimeResult['notice']>) {
  if (process.env.FLEET_NOTIFY === 'off') return
  // The mutation has committed. A failed desktop notification cannot undo it.
  await operate('notice', '', notice).catch(() => {})
}
