import { binding } from '../../store/db/runs/binding.ts'
import { once } from 'node:events'
import { attachRuntime, UncertainDelivery } from '../rpc/client.ts'
import type { BackgroundJob } from '../rpc/protocol.ts'
import { listen } from '../../orchestration/notify.ts'
import type { Fields } from '../../types.ts'
import { waitPatiently } from '../../store/lock.ts'

async function execute(dir: string, job: BackgroundJob) {
  await attachRuntime()
  listen()
  switch (job.kind) {
    case 'wake':
      if (job.live) {
        // Keep the native permission channel alive even without a dashboard.
        // The existing controller schedules an ordinary wake for older CLIs.
        const { createLiveLeader } = await import('../../orchestration/live-leader.ts')
        const leader = createLiveLeader(dir, () => {})
        try {
          await leader.drain()
        } finally {
          leader.close()
        }
      } else {
        const { wake } = await import('../../orchestration/leader.ts')
        await wake(dir)
      }
      break
    case 'resume': {
      const args = { attempt: job.attempt, session: job.session, timeout: 900 }
      if (job.name === 'leader') {
        const { wake } = await import('../../orchestration/leader.ts')
        const result = await wake(dir, args)
        return { failed: result.state === 'blocked' }
      }
      const { launch } = await import('../../orchestration/workers.ts')
      const result: Fields = await launch(dir, job.name, args, 'resume')
      return { failed: result.state !== 'passed' }
    }
    case 'follow': {
      const { followPR } = await import('../../orchestration/follow-pr.ts')
      await followPR(dir)
      break
    }
    case 'view':
    case 'open': {
      const { delivery } = await import('../../orchestration/delivery.ts')
      await delivery(dir, job.kind, {})
      break
    }
  }
  return {}
}

if (process.connected) {
  waitPatiently()
  const [request] = await once(process, 'message')
  const target = request.operation ?? request
  if (target.runId) binding.enterWith({ dir: target.dir, id: target.runId })
  let reply
  try {
    if (request.operation) {
      const lost = () => process.exit(1)
      const { op, sub, name } = request.operation
      const controlsAgent =
        ['wake', 'resume', 'dispatch', 'audit'].includes(op) ||
        (op === 'handoff' && name === 'leader') ||
        (op === 'pr' && ['follow', 'notify'].includes(sub))
      if (controlsAgent) process.once('disconnect', lost)
      try {
        listen()
        const { perform } = await import('./operations.ts')
        if (!process.connected) lost()
        const accept = (result: Fields) => {
          process.off('disconnect', lost)
          process.send?.({ result }, undefined, undefined, () => {})
          if (process.connected) process.disconnect()
          // The caller's request kept the Runtime alive until now.
          void attachRuntime().catch(() => {})
        }
        reply = { result: await perform(request.operation, accept) }
      } finally {
        process.off('disconnect', lost)
      }
    } else reply = await execute(request.dir, request.job)
  } catch (error) {
    reply = { error: (error as Error).message, uncertain: error instanceof UncertainDelivery }
    process.exitCode = 1
  }
  if (process.connected) {
    process.send?.(reply, undefined, undefined, () => {})
    process.disconnect()
  }
}
