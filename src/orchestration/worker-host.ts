// The native host owns the request. A dashboard disconnect cannot strand an
// accepted assignment between the database commit and launch.
import { binding } from '../store/db/runs/binding.ts'
import { once } from 'node:events'
import { cleanEnv } from '../agents/stream.ts'
import { randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import { dispatchedAttempt } from './dispatch.ts'
import { listen } from './notify.ts'
import { locked, read } from '../store/store.ts'
import { waitPatiently } from '../store/lock.ts'
import { attachRuntime, callRuntime, UncertainDelivery } from '../runtime/rpc/client.ts'
import type { WorkerLaunch } from '../runtime/rpc/protocol.ts'

function notify(
  reply: { started: true; task: string; pid: number; id: string } | { error: string; uncertain: boolean },
) {
  if (process.connected) process.send?.(reply, undefined, undefined, () => {})
}

async function start({
  dir,
  runId,
  name,
  workspace,
  role,
  turn,
  ...args
}: WorkerLaunch & { dir: string; runId: string }) {
  const dispatchId = randomUUID()
  try {
    await attachRuntime()
    await callRuntime({
      method: 'dispatch',
      runId,
      wakeEnv: cleanEnv(),
      role,
      turn,
      workspace,
      run: basename(dir),
      name,
      args: { ...args, dir, pid: process.pid, dispatchId },
    })
  } catch (error) {
    if (!(error instanceof UncertainDelivery)) throw error
    // Reconcile only our own start. Never replay the instruction or take over a different attempt.
    let saved
    try {
      saved = locked(dir, () => read(dir).tasks.find((t) => t.id === name)?.dispatch)
    } catch {
      throw error
    }
    if (saved?.id !== dispatchId || saved.pid !== process.pid) throw error
  }
  notify({ started: true, task: name, pid: process.pid, id: dispatchId })
  if (process.connected) process.disconnect()
  listen()
  await dispatchedAttempt(dir, name, {
    timeout: args.timeout,
    dispatch: dispatchId,
    'verify-only': args['verify-only'],
  })
}

if (process.connected) {
  waitPatiently()
  const [request] = await once(process, 'message')
  try {
    if (request.runId) binding.enterWith({ dir: request.dir, id: request.runId })
    await start(request)
  } catch (error) {
    notify({ error: (error as Error).message, uncertain: error instanceof UncertainDelivery })
    process.exitCode = 1
  } finally {
    if (process.connected) process.disconnect()
  }
}
