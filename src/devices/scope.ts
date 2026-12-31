import { deviceRegistry } from './registry.ts'
import { hash } from './location.ts'
export { remoteDirectory } from './location.ts'
import fs from 'node:fs'
import path from 'node:path'
import { need } from '../governance/git.ts'
import { directory } from '../store/db/runs/home.ts'
import { folderHome, type workspace } from '../store/workspace.ts'

export function scope(ws: ReturnType<typeof workspace>, origin: string) {
  for (const home of new Set([ws.home, folderHome(ws.root)])) {
    if (fs.lstatSync(home, { throwIfNoEntry: false }))
      need(fs.realpathSync(home) === home && fs.lstatSync(home).isDirectory(), 'Unsafe Run home')
  }
  return hash(
    JSON.stringify([
      origin,
      ws.root,
      directory(ws.root),
      ws.home,
      ws.repository ? directory(path.dirname(ws.home)) : null,
    ]),
  )
}

export function deviceGrant(ws: ReturnType<typeof workspace>, origin: string, id: string, revision = 1, page = origin) {
  const key = scope(ws, origin)
  return deviceRegistry()
    .list()
    .find(
      (d) => d.id === id && d.origin === origin && d.page === page && d.workspace === key && d.revision === revision,
    )
}

export function devicePermissions(...args: Parameters<typeof deviceGrant>) {
  return deviceGrant(...args)?.allow ?? []
}
