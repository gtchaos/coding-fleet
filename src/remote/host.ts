import type { notifications } from './push.ts'
import type { Capability } from './access.ts'
import type { maintenance } from './maintenance.ts'
import type { workspace } from '../store/workspace.ts'
import type { Fields } from '../types.ts'
import { need } from '../governance/git.ts'

const routes: Record<string, [Capability | 'observe', ...string[]]> = {
  pushKey: ['observe'],
  push: ['observe', 'subscription'],
  status: ['maintain'],
  maintenance: ['maintain', 'action', 'revision', 'instance', 'wait'],
}

export function hostActions(
  ws: ReturnType<typeof workspace>,
  push: ReturnType<typeof notifications>,
  host?: ReturnType<typeof maintenance>,
) {
  return {
    permission(name: string) {
      return Object.hasOwn(routes, name) ? routes[name][0] : undefined
    },
    async execute(name: string, a: Fields, device: string, authorized: () => boolean) {
      const [, ...keys] = routes[name]
      need(
        a &&
          typeof a === 'object' &&
          !Array.isArray(a) &&
          Object.keys(a).length === keys.length &&
          keys.every((k) => Object.hasOwn(a, k)) &&
          authorized(),
        'Invalid request',
      )
      switch (name) {
        case 'pushKey':
          return push.key(device)
        case 'push':
          return push.set(device, a.subscription)
        case 'status':
          return host?.status()
        case 'maintenance':
          return host?.start(a.action, a.revision, a.instance, a.wait, authorized)
        default:
          throw Error('Unsupported operation')
      }
    },
  }
}
