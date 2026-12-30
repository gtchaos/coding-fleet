import type { agentManager } from './agents.ts'
import { shells } from './terminal.ts'
import { projects } from './projects.ts'
import { operate } from '../runtime/jobs/client.ts'
import type { notifications } from './push.ts'
import { validHostFields } from './access.ts'
import type { maintenance } from './maintenance.ts'
import type { workspace } from '../store/workspace.ts'
import type { Fields } from '../types.ts'
import { need } from '../governance/git.ts'

export function hostActions(
  ws: ReturnType<typeof workspace>,
  origin: string,
  push: ReturnType<typeof notifications>,
  agents: ReturnType<typeof agentManager>,
  host?: ReturnType<typeof maintenance>,
) {
  const terminals = shells(ws, host?.trackTerminal, host?.busy)
  return {
    stop: terminals.stop,
    close: terminals.close,
    async execute(name: string, a: Fields, device: string, authorized: () => boolean) {
      need(validHostFields(name, a) && authorized(), 'Invalid request')
      switch (name) {
        case 'agents':
          return agents.list(ws)
        case 'agentAction':
          need(!host?.busy(), 'Busy')
          return agents.start(ws, a, () => !host?.busy() && authorized())
        case 'terminal':
          return terminals.terminal(device, a, authorized)
        case 'projects':
          return projects(ws, a.branch, authorized)
        case 'repository':
        case 'publish':
        case 'merge':
          return operate({ op: 'remoteCode', dir: '', args: { origin, device, ws, input: a, action: name } })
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
