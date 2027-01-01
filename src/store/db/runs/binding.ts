import { AsyncLocalStorage } from 'node:async_hooks'
import { need } from '../../../governance/git.ts'

// A Device request may wait for SQLite even after acquiring the Run slot.
export const writeGuard = new AsyncLocalStorage<() => void>()

// A path can be reused while a dashboard, host or queued writer is still
// alive. Check the database ID inside the read or write transaction.
export const binding = new AsyncLocalStorage<{ dir: string; id: string }>()
export function boundId(dir: string) {
  const pin = binding.getStore()
  return pin?.dir === dir ? pin.id : undefined
}
export function checkBinding(dir: string, id: unknown) {
  const expected = boundId(dir)
  need(!expected || expected === id, 'Run replaced. Reopen Fleet before continuing.')
}
