import { cleanEnv } from '../../agents/stream.ts'
import { callRuntime } from '../rpc/client.ts'
import type { HostRequest } from '../rpc/protocol.ts'
import { deliverNotice } from '../../orchestration/notify.ts'
import { background } from './client.ts'

export async function callHost(request: Exclude<HostRequest, { method: 'job' }>) {
  const result = await callRuntime(request.method === 'finishWorker' ? { ...request, wakeEnv: cleanEnv() } : request)
  const { notice, wake } = result
  if (notice) deliverNotice(notice, notice.run, notice.root)
  if (wake) background(wake, 'wake')
  return result
}
