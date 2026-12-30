import { AsyncLocalStorage } from 'node:async_hooks'

// Never install an RPC caller's identity into the shared process environment.
export const callers = new AsyncLocalStorage<{ role?: string; turn?: string }>()
export function caller() {
  return callers.getStore() ?? { role: process.env.FLEET_ROLE, turn: process.env.FLEET_TURN }
}
