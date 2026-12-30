import { cleanEnv } from '../agents/stream.ts'
import { callRuntime, deviceActivity, UncertainDelivery } from '../runtime/rpc/client.ts'
import type { GrantRef } from '../store/grants/repository.ts'
import type { workspace } from '../store/workspace.ts'

// One pass per target, independent of the lifetime of the HTTP caller.
// Only startup and admitted (or uncertain) writes can arm this loop.
export function monitorRecovery(
  ws: ReturnType<typeof workspace>,
  grant: () => GrantRef | undefined,
  serving: () => boolean,
) {
  const controller = new AbortController()
  const { signal } = controller
  let timer: NodeJS.Timeout | undefined
  let busy = false,
    dirty = false,
    backoff = 500
  function schedule(ms: number) {
    if (!timer && !signal.aborted)
      timer = setTimeout(() => {
        timer = undefined
        void check(false)
      }, ms).unref()
  }
  async function check(start: boolean) {
    if (signal.aborted || !serving()) return
    if (busy) {
      dirty = true
      return
    }
    busy = true
    dirty = false
    let next = 0
    try {
      const ref = grant()
      if (!ref) return
      if (!start) {
        const state = await deviceActivity(ws, ref, signal).catch((error) => {
          if (['ECONNREFUSED', 'ENOENT'].includes(error.code) || error instanceof UncertainDelivery) return 'recover'
          throw error
        })
        if (state === 'idle') {
          backoff = 500
          return
        }
        if (state === 'active') {
          next = 1000
          backoff = 500
          return
        }
        if (state !== 'recover') throw Error('Unknown work state')
      }
      if (signal.aborted || !serving()) return
      const { value } = await callRuntime(
        { method: 'conversation', workspace: ws, args: { op: 'recoverDevices', grant: ref }, wakeEnv: cleanEnv() },
        undefined,
        signal,
      )
      const result = value as { started: number; live: number }
      if (result.started || result.live) next = 1000
      backoff = 500
    } catch {
      next = backoff
      backoff = Math.min(backoff * 2, 15000)
    } finally {
      busy = false
      if (dirty || next) schedule(dirty ? 500 : next)
    }
  }
  return {
    start() {
      void check(true)
    },
    track() {
      if (busy) dirty = true
      else schedule(500)
    },
    close() {
      controller.abort()
      clearTimeout(timer)
    },
  }
}
