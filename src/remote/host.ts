import { shells } from './terminal.ts'
import { projects } from './projects.ts'
import { operate } from '../runtime/jobs/client.ts'
import type { notifications } from './push.ts'
import type { Capability } from './access.ts'
import type { maintenance } from './maintenance.ts'
import type { workspace } from '../store/workspace.ts'
import type { Fields } from '../types.ts'
import { need } from '../governance/git.ts'

const routes: Record<string, [Capability | 'observe', ...string[]]> = {
  projects: ['projects', 'branch'],
  terminal: ['terminal', 'op', 'id', 'seq', 'input', 'tree'],
  repository: ['code', 'kind', 'runId', 'head', 'path'],
  publish: ['publish', 'runId', 'target'],
  merge: ['publish', 'runId', 'target'],
  pushKey: ['observe'],
  push: ['observe', 'subscription'],
  status: ['maintain'],
  maintenance: ['maintain', 'action', 'revision', 'instance', 'wait'],
}

export function hostActions(
  ws: ReturnType<typeof workspace>,
  origin: string,
  push: ReturnType<typeof notifications>,
  host?: ReturnType<typeof maintenance>,
) {
  const terminals = shells(ws)
  return {
    stop: terminals.stop,
    close: terminals.close,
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
        case 'terminal':
          return terminals.terminal(device, a, authorized)
        case 'projects':
          return projects(ws, a.branch, authorized)
        case 'repository':
        case 'publish':
        case 'merge':
          return operate('remoteCode', '', { origin, device, ws, input: a, action: name })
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
