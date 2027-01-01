import fs from 'node:fs'
import path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { need } from '../../../governance/git.ts'
import { query } from '../orchestration-connection.ts'
import { directory, type RunLocation } from '../runs/home.ts'
import { ensureSource, findRoot, rootId, singleWorkspace, type Location } from './catalog.ts'

function physical(dir: string) {
  const canonical = fs.realpathSync(dir)
  return { path: canonical, identity: directory(canonical) }
}

// Runtime has already resolved the checkout. Recheck the Git links on each
// access without starting a process inside a Store transaction.
function link(file: string, prefix: string) {
  const stat = fs.lstatSync(file)
  need(stat.isFile() && stat.size < 65536, 'Invalid Git link')
  const line = new TextDecoder('utf8', { fatal: true }).decode(fs.readFileSync(file)).replace(/\r?\n$/, '')
  need(line.startsWith(prefix) && line.length > prefix.length, 'Invalid Git link')
  return path.resolve(path.dirname(file), line.slice(prefix.length))
}

export function origin({ root, home }: RunLocation): Location {
  const location = physical(root)
  need(location.path === root, 'Workspace changed')
  if (path.basename(home) !== 'fleet-node') return { kind: 'folder', root: location }
  const marker = path.join(root, '.git')
  const gitDir = physical(fs.statSync(marker).isDirectory() ? marker : link(marker, 'gitdir: '))
  const shared = path.join(gitDir.path, 'commondir')
  const commonDir = fs.lstatSync(shared, { throwIfNoEntry: false }) ? physical(link(shared, '')) : gitDir
  need(commonDir.path === path.dirname(home), 'Workspace changed')
  return { kind: 'git', root: location, gitDir, commonDir }
}

export function originId(ws: RunLocation, expected?: string) {
  const current = rootId(origin(ws))
  need(expected === undefined || expected === current, 'Workspace changed. Reopen Fleet before sending.')
  return current
}

export function ensureOrigin(db: DatabaseSync, location: Location) {
  const found = findRoot(db, location)
  if (found) return String(found.workspace_id)
  const name = path.basename(location.root.path) || location.root.path
  const main = location.kind === 'git' && location.gitDir.path === location.commonDir.path ? location : undefined
  const { sourceId } = ensureSource(db, { location, main, sourceName: name, project: null })
  return singleWorkspace(db, sourceId, location, name, null)
}

export function checkLaunch(db: DatabaseSync, workspace: string | null, location: Location, key: string) {
  const deleted = db
    .prepare(`SELECT 1 FROM deleted_launches
    WHERE (workspace_id=? OR origin_root_id=?) AND launch_key=?`)
    .get(workspace, rootId(location), key)
  need(!deleted, 'Conversation deleted')
}

// Resolve just the paired root. A shared folder retains its original label.
export function workspaceName(ws: RunLocation) {
  return query((db) => {
    const row = db
      .prepare(`SELECT w.name FROM workspace_roots o
      JOIN workspaces w ON w.id=o.workspace_id WHERE o.id=?`)
      .get(originId(ws))
    return row ? String(row.name) : undefined
  })
}

// A linked folder keeps its own root. Project membership does not widen file access.
export function registeredRoots() {
  return (
    query((db) =>
      db
        .prepare('SELECT DISTINCT path,identity FROM workspace_roots ORDER BY path,identity')
        .all()
        .map((row) => ({ path: String(row.path), identity: String(row.identity) })),
    ) ?? []
  )
}
