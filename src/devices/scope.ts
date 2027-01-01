import { deviceRegistry } from './registry.ts'
import { scope, type Workspace } from './target.ts'
export { scope } from './target.ts'
export { remoteDirectory } from './location.ts'

export function deviceGrant(ws: Workspace, origin: string, id: string, revision = 1) {
  const key = scope(ws, origin)
  return deviceRegistry(ws)
    .list({ id })
    .find(
      (d) => d.id === id && d.origin === origin && d.page === origin && d.workspace === key && d.revision === revision,
    )
}

export function devicePermissions(...args: Parameters<typeof deviceGrant>) {
  return deviceGrant(...args)?.allow ?? []
}
