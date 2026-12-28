import { UncertainDelivery } from '../../runtime/rpc/client.ts'
import { clean } from '../format.ts'
import type { DashboardState } from './state.ts'
import type { Host } from './host.ts'

/** Requests under way. Changes run one at a time in the order they were made, and quitting waits for them. */
export function pendingWork(ui: DashboardState, { draw }: Pick<Host, 'draw'>) {
  const activity = new Set<Promise<void>>()
  function track(request: Promise<void>) {
    activity.add(request)
    void request.finally(() => activity.delete(request))
  }
  let posting: Promise<void> | undefined
  const stops = new Set<Promise<void>>()
  function stopping(request: Promise<void>) {
    stops.add(request)
    void request.finally(() => stops.delete(request))
  }
  function queue(action: (committed: () => void) => Promise<void>, restore?: () => void) {
    let saved = false
    const pending = (posting ?? Promise.resolve())
      .then(() =>
        action(() => {
          saved = true
        }),
      )
      .catch((e) => {
        if (!saved && !(e instanceof UncertainDelivery)) restore?.()
        ui.notice = clean(e)
        draw()
      })
      .finally(() => {
        if (posting === pending) posting = undefined
      })
    posting = pending
  }
  return {
    queue,
    stopping,
    track,
    /** Requests that only record what the person has seen. */
    activity,
    /** Resolves when every change and stop asked for so far has an outcome. */
    settled: () => Promise.all([posting, ...stops]),
  }
}
