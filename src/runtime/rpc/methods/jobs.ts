import { scheduleJob, foreground, startHost } from '../../jobs/scheduler.ts'
import { need, text } from '../../../governance/git.ts'
import { monitorAction } from '../../../orchestration/follow-pr.ts'
import { finishLeaderTurn } from '../../../orchestration/leader.ts'
import { edit } from '../../../store/store.ts'
import { withWriteSlot } from '../../../store/lock.ts'
import { dispatchWorker } from './worker/dispatch.ts'
import type { Attempt } from '../../../types.ts'
import { leaderResult, type HostRequest, type RuntimeResult } from '../protocol.ts'
import { captureNotice } from './messaging/mailbox.ts'

export function hostRequest(req: HostRequest, signal: AbortSignal): RuntimeResult | Promise<RuntimeResult> {
  if (req.method === 'operation') return foreground(req, signal)
  need(text(req.dir), 'Missing Run directory')
  if (req.method === 'terminal') {
    const { dir, name, attempt, env } = req
    need(!env.FLEET_ROLE && text(name) && (!attempt || text(attempt)), 'Invalid terminal request')
    const child = startHost('./terminal/host', dir, env, attempt ? [name, attempt] : [name])
    return new Promise<RuntimeResult>((resolve, reject) => {
      child.once('message', (value) => resolve({ value }))
      child.once('error', reject)
      child.once('disconnect', () => reject(Error('Terminal startup interrupted')))
      child.unref()
    })
  }
  if (req.method === 'job') return scheduleJob(req.dir, req.job, req.env)
  const { dir, pid } = req
  need(text(dir) && Number.isSafeInteger(pid) && pid > 1, 'Missing job host')
  process.kill(pid, 0)
  if (req.method === 'prMonitor')
    return withWriteSlot(dir, () => captureNotice(() => ({ value: monitorAction(dir, pid, req.action) })), signal)
  if (req.method === 'control') {
    need(text(req.name) && (req.command === 'stop' || req.command === 'recover'), 'Invalid task control')
    return dispatchWorker(dir, req)
  }
  if (req.method === 'finishWorker') return dispatchWorker(dir, req)
  need(req.method === 'finishLeader', 'Unknown host request')
  return withWriteSlot(
    dir,
    () =>
      captureNotice(() => {
        const value = edit(dir, (s) => {
          const current = s.leader?.attempts.at(-1)
          // A repeated report, after a reply was lost. The turn has ended once.
          const settled = s.leader?.attempts.find((r: Attempt) => r.id === req.attempt.id)
          if (settled?.owner === pid && settled.state !== 'running') return !req.attempt.live
          if (req.attempt.live && (current?.id !== req.attempt.id || current.state !== 'running')) return false
          need(
            current?.id === req.attempt.id && current.owner === pid && current.live === req.attempt.live,
            'Leader changed',
          )
          need(
            ['passed', 'failed', 'timed_out', 'interrupted'].includes(req.attempt.state ?? ''),
            'Invalid leader outcome',
          )
          finishLeaderTurn(s, { ...current, ...leaderResult(req.attempt) })
          return true
        })
        return { value }
      }),
    signal,
  )
}
