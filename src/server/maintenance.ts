import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { attachRuntime, callRuntime, releaseRuntime } from '../runtime/rpc/client.ts'
import type { workspace } from '../store/workspace.ts'
import { need } from '../governance/git.ts'
import { version } from '../paths.ts'
import { drainTerminals } from '../runtime/terminal/maintenance.ts'
import { compatibleTerminals, latestMain, prepare, type Manager } from './supervisor.ts'

export function maintenance(
  ws: ReturnType<typeof workspace>,
  manager: Manager | undefined,
  shutdown: () => void,
  signal: AbortSignal,
  agentBusy = () => false,
) {
  let revision = randomUUID()
  let latest: string | undefined
  let message = manager?.result ?? 'Ready'
  let switching = false
  let busy = false
  let cancel: AbortController | undefined
  async function runtime(instance?: string) {
    const { value } = await callRuntime({
      workspace: ws,
      ...(instance
        ? { method: 'restartIdle' as const, args: { instance } }
        : { method: 'runtimeStatus' as const, args: { inventory: true as const } }),
    })
    return value as {
      instance: string
      busy: boolean
      retiring: boolean
      inventory?: { active: number; present: boolean } | null
    }
  }
  async function status() {
    need(!switching, 'Switching')
    const state = await runtime()
    return {
      revision,
      version: version(),
      current: manager?.current,
      previous: manager?.previous,
      latest,
      message,
      busy,
      terminals: state.inventory?.active ?? null,
      occupied: state.busy,
      instance: state.instance,
    }
  }
  async function perform(action: string, instance: string, authorized: () => boolean, wait: boolean) {
    let releaseDrain: (() => void) | undefined
    const operation = AbortSignal.any([signal, cancel!.signal])
    const fence = setInterval(() => {
      if (!authorized()) cancel?.abort()
    }, 500)
    try {
      if (action === 'check') {
        const head = await latestMain(operation)
        need(authorized() && !operation.aborted, 'Cancelled')
        latest = head
        message = latest === manager?.current ? 'Up to date' : 'Main checked'
        return
      }
      const target = action === 'update' ? latest : manager?.previous
      // A long clone, typecheck or shell wait can outlive Runtime's idle
      // timeout while the phone sleeps. Pin the instance until admission.
      const lease = action === 'update' || action === 'rollback' ? await attachRuntime() : undefined
      try {
        if (action === 'update') await prepare(target!, operation)
        const until = Date.now() + 3600000
        if (
          target &&
          action !== 'restart' &&
          (!compatibleTerminals(target, manager?.launcher) || !(await runtime()).inventory)
        ) {
          releaseDrain = drainTerminals()
          while ((await runtime()).inventory?.present !== false) {
            need(wait && Date.now() < until, 'Shell active')
            message = 'Waiting for Terminal Daemon to drain'
            await sleep(2000, undefined, { signal: operation })
          }
        }
      } finally {
        if (lease) await releaseRuntime(lease)
      }
      const until = Date.now() + 3600000
      for (;;) {
        need(authorized() && !operation.aborted, 'Cancelled')
        switching = action !== 'restart'
        const result = await runtime(instance)
        if (result.retiring) break
        switching = false
        need(wait && result.instance === instance && Date.now() < until, 'Runtime changed or busy')
        message = 'Waiting for Runtime to be idle'
        await sleep(2500, undefined, { signal: operation })
      }
      if (action === 'restart') {
        need((await runtime()).instance !== instance, 'Restart not confirmed')
        message = 'Runtime restarted'
      } else {
        need(authorized() && !signal.aborted && !cancel?.signal.aborted, 'Cancelled')
        manager!.activate(target!)
        shutdown()
      }
    } catch {
      message = cancel?.signal.aborted ? 'Cancelled' : 'Could not complete maintenance. Check Runtime and refresh.'
    } finally {
      releaseDrain?.()
      clearInterval(fence)
      switching = signal.aborted
      busy = false
      revision = randomUUID()
      cancel = undefined
    }
  }
  return {
    status,
    switching: () => switching,
    busy: () => busy,
    start(action: string, token: string, instance: string, wait: boolean, authorized: () => boolean) {
      need(authorized(), 'Access revoked')
      if (action === 'cancel' && token === revision && busy) {
        cancel?.abort()
        return { status: 'requested' }
      }
      need(
        !agentBusy() && !busy && revision === token && typeof instance === 'string' && typeof wait === 'boolean',
        'Refresh first',
      )
      need(
        action === 'restart' ||
          (manager &&
            (action === 'check' ||
              (action === 'update' && latest && latest !== manager.current) ||
              (action === 'rollback' && manager.previous))),
        'Unavailable',
      )
      busy = true
      revision = randomUUID()
      cancel = new AbortController()
      message = action === 'update' ? 'Building and checking main' : action === 'check' ? 'Checking main' : 'Restarting'
      void perform(action, instance, authorized, wait)
      return { status: 'requested' }
    },
  }
}
