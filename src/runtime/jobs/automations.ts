import { tick, recoverSchedule, type TimerJob } from '../../orchestration/automation.ts'
import { beginTick, keepOnline } from './hold.ts'

// Only the Runtime that the owner enabled retains the launch environment.
// Never serialize credentials, resurrect an older activation or backfill a gap.
type Hosted = { generation: string; stop(): void }
const timers = new Map<string, Hosted>()

export function online(id: string, generation: string) {
  return timers.get(id)?.generation === generation
}
export function stopSchedule(id: string) {
  timers.get(id)?.stop()
}

export function hostSchedule(job: TimerJob, shutdown: AbortSignal) {
  const { id, schedule } = job
  stopSchedule(id)
  const controller = new AbortController()
  const signal = AbortSignal.any([shutdown, controller.signal])
  const release = keepOnline()
  let timer: NodeJS.Timeout | undefined
  const hosted = { generation: schedule.generation, stop: () => controller.abort() }
  timers.set(id, hosted)
  function close() {
    clearTimeout(timer)
    if (timers.get(id) === hosted) timers.delete(id)
    release()
  }
  if (signal.aborted) return close()
  signal.addEventListener('abort', close, { once: true })
  function arm(next: number) {
    if (signal.aborted) return
    // A restore or a different Runtime can retire this activation before its next slot.
    timer = setTimeout(
      async () => {
        try {
          if (Date.now() < next) {
            const active = job.store
              .automations(job.conversation)
              .some((rule) => rule.schedule?.generation === schedule.generation)
            if (!active) return hosted.stop()
            return arm(next)
          }
          const done = beginTick()
          const following = await tick(job, signal).finally(done)
          if (following === undefined) return hosted.stop()
          arm(following)
        } catch {
          hosted.stop()
        }
      },
      Math.max(0, Math.min(next - Date.now(), 60000)),
    )
  }
  try {
    recoverSchedule(job)
    arm(schedule.next)
  } catch (error) {
    hosted.stop()
    throw error
  }
}
