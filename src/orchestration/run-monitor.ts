import type { Fields, Fleet } from '../types.ts'
import { inProgress } from '../store/rules.ts'
import type { view } from '../store/view.ts'
import { background } from '../runtime/jobs/client.ts'
import { connectLeader, type LeaderConnection } from './leader-host.ts'

interface Listener {
  snapshot(dir: string): Promise<{ state: Fleet; next: ReturnType<typeof view> }>
  onStream(): void
  onState(): void
  onPoll(state: Fleet, next: ReturnType<typeof view>): void
  onError(error: unknown): void
  paused(): boolean
}

/** One subscription per dashboard. Watching an inspection view never starts an agent. */
export function monitorRun(listener: Listener) {
  let dir = '',
    runId: string | undefined,
    reported = '',
    active = false
  let leader: LeaderConnection | undefined
  let timer: NodeJS.Timeout | undefined

  function pause() {
    clearTimeout(timer)
    timer = undefined
  }

  function schedule(delay?: number) {
    pause()
    if (!dir) return
    // A local action or a Run switch replaces the timer. Discard any older Git result.
    const ticket = setTimeout(
      async () => {
        try {
          if (listener.paused()) return
          const { state, next } = await listener.snapshot(dir)
          if (timer === ticket && !listener.paused()) listener.onPoll(state, next)
        } catch (error) {
          if (timer === ticket) listener.onError(error)
        } finally {
          if (timer === ticket) schedule()
        }
      },
      delay ?? (active && !leader?.stream.streaming ? 400 : 2000),
    )
    timer = ticket
  }

  function wake() {
    if (leader?.connected) leader.pump()
    else if (dir) background(dir, 'wake', runId)
  }

  function close() {
    pause()
    leader?.detach()
    leader = undefined
    dir = reported = ''
    active = false
  }

  return {
    pause,
    schedule,
    wake,
    close,
    get leader() {
      return leader
    },
    open(next: string, root: string, managed: boolean, tasks: Fields[], id?: string) {
      close()
      dir = next
      runId = id
      active = tasks.some((row) => inProgress(row.state))
      if (managed && dir) leader = connectLeader(dir, root, listener.onStream, listener.onState, runId)
      schedule()
    },
    observed(tasks: Fields[]) {
      active = tasks.some((row) => inProgress(row.state))
      schedule()
      if (!leader) return
      const dead = tasks
        .filter((t) => t.stale && t.task !== 'leader')
        .map((t) => t.task + ':' + t.attempt)
        .join()
      if (dead && dead !== reported) wake()
      else leader.pump()
      reported = dead
    },
  }
}
