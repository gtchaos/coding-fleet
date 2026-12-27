// The native host owns the request. A dashboard disconnect cannot strand an
// accepted assignment between the database commit and launch.
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import { dispatchedRun } from './dispatch.ts'
import { listen } from './notify.ts'
import { background } from './leader.ts'
import { locked, read } from '../store/store.ts'
import { attachRuntime, callRuntime, UncertainDelivery } from '../runtime/rpc/client.ts'
import type { Fields } from '../types.ts'

function notify(reply: Fields) {
  if (process.connected) process.send?.(reply, undefined, undefined, () => {})
}

async function start({ dir, name, workspace, ...args }: Fields) {
  const dispatchId = randomUUID()
  try {
    await attachRuntime()
    await callRuntime({
      method: 'dispatch',
      workspace,
      fleet: basename(dir),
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
  notify({ started: true })
  if (process.connected) process.disconnect()
  listen()
  const result = await dispatchedRun(dir, name, { timeout: args.timeout, dispatch: dispatchId })
  if ((!('userStopped' in result) || !result.userStopped) && read(dir).leader) background(dir, 'wake')
}

if (process.connected) {
  const [request] = await once(process, 'message')
  try {
    await start(request)
  } catch (error) {
    notify({ error: (error as Error).message, uncertain: error instanceof UncertainDelivery })
    process.exitCode = 1
  } finally {
    if (process.connected) process.disconnect()
  }
}
