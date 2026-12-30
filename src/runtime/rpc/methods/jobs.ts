import { scheduleJob, foreground, startHost } from '../../jobs/scheduler.ts'
import { need, text } from '../../../governance/git.ts'
import { monitorAction } from '../../../orchestration/follow-pr.ts'
import { finishLeaderTurn } from '../../../orchestration/leader.ts'
import { edit } from '../../../store/store.ts'
import { withWriteSlot } from '../../../store/lock.ts'
import { dispatchWorker } from './worker/dispatch.ts'
import type { Attempt } from '../../../types.ts'
import { leaderResult, workerResult } from '../completion.ts'
import type { HostRequest, RuntimeResult } from '../protocol.ts'
import { captureNotice } from './messaging/mailbox.ts'

export function hostRequest(req: HostRequest, signal: AbortSignal): RuntimeResult | Promise<RuntimeResult> {
  need(!('env' in req) || req.env.FLEET_ROLE !== ':chat', 'Conversation agents cannot operate on Runs')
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
  if (req.method === 'finishWorker') {
    need(text(req.name) && text(req.attempt), 'Invalid worker completion')
    return dispatchWorker(dir, { ...req, result: workerResult(req.result) })
  }
  need(req.method === 'finishLeader', 'Unknown host request')
  const attempt = leaderResult(req.attempt)
  return withWriteSlot(
    dir,
    () =>
      captureNotice(() => {
        const value = edit(dir, (s) => {
          const current = s.leader?.attempts.at(-1)
          // A repeated report, after a reply was lost. The turn has ended once.
          const settled = s.leader?.attempts.find((r: Attempt) => r.id === attempt.id)
          if (settled?.owner === pid && settled.state !== 'running') return !attempt.live
          if (attempt.live && (current?.id !== attempt.id || current.state !== 'running')) return false
          need(current?.id === attempt.id && current.owner === pid && current.live === attempt.live, 'Leader changed')
          const expected = current.requested ?? current.session
          need(
            !expected || attempt.session === expected || (attempt.state !== 'passed' && !attempt.session),
            'Leader session changed',
          )
          need(attempt.state !== 'passed' || attempt.evidence !== 'mismatch', 'Leader session changed')
          finishLeaderTurn(s, { ...current, ...attempt, session: attempt.session ?? current.session })
          return true
        })
        return { value }
      }),
    signal,
  )
}
