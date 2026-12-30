import { boundId } from '../../store/db/runs/binding.ts'
import { cleanEnv } from '../../agents/stream.ts'
import { setTimeout as delay } from 'node:timers/promises'
import { callRuntime, undelivered } from '../rpc/client.ts'
import type { HostRequest } from '../rpc/protocol.ts'
import { background, operate } from './client.ts'

export async function callHost(request: Exclude<HostRequest, { method: 'job' }>) {
  request = { ...request, runId: request.runId ?? boundId(request.dir) }
  const settles = request.method === 'finishWorker' || request.method === 'finishLeader'
  const result = await (settles ? deliver(request) : callRuntime(request))
  const { notice, wake } = result
  if (notice) await notifyUser(notice)
  if (wake) background(wake, 'wake')
  return result
}

// The outcome of an attempt exists nowhere else. Report it until the Runtime has it, as Orca does with worker_done. The
// Runtime answers a repeated report with the saved receipt, so a lost reply changes nothing.
async function deliver(request: Exclude<HostRequest, { method: 'job' }>) {
  const until = Date.now() + 120000
  for (let pause = 500; ; pause = Math.min(pause * 2, 5000)) {
    try {
      return await callRuntime(request.method === 'finishWorker' ? { ...request, wakeEnv: cleanEnv() } : request)
    } catch (error) {
      if (!undelivered(error) || Date.now() >= until) throw error
      await delay(pause)
    }
  }
}

export async function notifyUser(notice: NonNullable<import('../rpc/protocol.ts').RuntimeResult['notice']>) {
  if (process.env.FLEET_NOTIFY === 'off') return
  // The mutation has committed. A failed desktop notification cannot undo it.
  await operate({ op: 'notice', dir: '', args: notice }).catch(() => {})
}
