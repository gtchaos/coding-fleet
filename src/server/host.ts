import { type agentManager, deviceOperation } from '../runtime/rpc/client.ts'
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
  return {
    async execute(name: string, a: Fields, device: string, authorized: () => boolean, revision: number, page = origin) {
      need(validHostFields(name, a) && authorized(), 'Invalid request')
      switch (name) {
        case 'agents':
          return agents.list(ws, { origin, page, device, revision })
        case 'agentAction':
          need(!host?.busy(), 'Busy')
          return agents.start(ws, a, () => !host?.busy() && authorized(), { origin, page, device, revision })
        case 'projects':
          return deviceOperation({
            op: 'remoteProjects',
            args: { ws, origin, page, device, revision, branch: a.branch },
          })
        case 'repository':
        case 'publish':
        case 'merge':
          return deviceOperation({
            op: 'remoteCode',
            args: { origin, page, device, revision, ws, input: a, action: name },
          })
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
