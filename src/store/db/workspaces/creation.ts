import type { DatabaseSync } from 'node:sqlite'
import { need } from '../../../governance/git.ts'
import { generateId } from '../generated-id.ts'
import { query, transaction } from '../orchestration-connection.ts'
import {
  checkGeneration,
  checkAvailable,
  encoded,
  findRoot,
  insertRoot,
  rootId,
  overlap,
  singleWorkspace,
  type Location,
  type Checkout,
  type CatalogRequest,
} from './catalog.ts'

type Member = { id: string; revision: number; name: string }
export type Allocation = Member & { main: Checkout; ref: string; base: string; destination: string }
export type Folder = Member & { location: Extract<Location, { kind: 'folder' }> }
export type Plan = {
  generation: string
  project: string
  revision: number
  name: string
  primary: string
  parent: Location['root']
  repositories: Allocation[]
  folders: Folder[]
}

function validate(db: DatabaseSync, plan: Plan) {
  checkGeneration(db, plan.generation)
  need(
    db.prepare('SELECT 1 FROM projects WHERE id=? AND revision=?').get(plan.project, plan.revision),
    'Project changed. Preview again.',
  )
  const source = db.prepare('SELECT * FROM project_sources WHERE id=? AND project_id=? AND revision=?')
  for (const item of [...plan.repositories, ...plan.folders]) {
    const row = source.get(item.id, plan.project, item.revision)
    const location = 'main' in item ? item.main : item.location
    const physical = location.kind === 'git' ? location.commonDir : location.root
    need(
      row && row.kind === location.kind && row.path === physical.path && row.identity === physical.identity,
      'Source changed. Preview again.',
    )
    if (location.kind === 'git')
      need(
        row.main_path === location.root.path &&
          row.main_identity === location.root.identity &&
          row.main_git_path === location.gitDir.path &&
          row.main_git_identity === location.gitDir.identity,
        'Main checkout changed',
      )
  }
}

export function inspectCreation(id: string) {
  return query((db) => {
    const receipt = db
      .prepare(
        `SELECT c.*,r.generation,r.result FROM workspace_creations c JOIN catalog_requests r ON r.id=c.request_id WHERE request_id=?`,
      )
      .get(id)
    if (!receipt) return
    const allocations = db.prepare('SELECT * FROM workspace_allocations WHERE request_id=? ORDER BY rowid').all(id)
    return { receipt, allocations }
  })
}

export function reserve(request: CatalogRequest, plan: Plan) {
  const payload = encoded(plan)
  need(request.generation === plan.generation && request.id.trim(), 'Invalid workspace request')
  return transaction((db) => {
    checkGeneration(db, request.generation)
    const prior = db.prepare('SELECT * FROM catalog_requests WHERE id=?').get(request.id)
    if (prior) {
      const saved = db.prepare('SELECT * FROM workspace_creations WHERE request_id=?').get(request.id)
      need(
        prior.generation === request.generation && saved?.plan === payload && saved.caller === 'owner',
        'Catalog request already used',
      )
      if (saved.state === 'complete') return String(prior.result)
      need(saved.state === 'pending', 'Creation ended. Inspect its retained paths before retrying.')
      return
    }
    validate(db, plan)
    const targets = db
      .prepare('SELECT path FROM workspace_roots UNION SELECT coalesce(main_path,path) AS path FROM project_sources')
      .all()
    db.prepare("INSERT INTO catalog_requests VALUES(?,?,'creation',?)").run(
      request.id,
      request.generation,
      generateId('workspace'),
    )
    db.prepare("INSERT INTO workspace_creations VALUES(?,'owner',?,'pending')").run(request.id, payload)
    for (const repo of plan.repositories) {
      checkAvailable(db, repo.destination)
      need(
        targets.every((row) => !overlap(repo.destination, String(row.path))),
        'Overlapping workspace destination',
      )
      db.prepare('INSERT INTO workspace_allocations(id,request_id,source_id,destination,base) VALUES(?,?,?,?,?)').run(
        generateId('allocation'),
        request.id,
        repo.id,
        repo.destination,
        repo.base,
      )
    }
  })
}

export function startAllocation(request: CatalogRequest, plan: Plan, source: string) {
  transaction((db) => {
    validate(db, plan)
    need(
      db
        .prepare(
          "UPDATE workspace_allocations SET phase='started' WHERE request_id=? AND source_id=? AND phase='planned'",
        )
        .run(request.id, source).changes,
      'Allocation already started',
    )
  })
}

export function recordCheckout(request: CatalogRequest, source: string, location: Checkout) {
  transaction((db) => {
    checkGeneration(db, request.generation)
    need(
      db
        .prepare(
          `UPDATE workspace_allocations SET phase='verified',evidence=? WHERE request_id=? AND source_id=? AND destination=? AND phase='started'`,
        )
        .run(encoded(location), request.id, source, location.root.path).changes,
      'Allocation changed',
    )
  })
}

export function endCreation(request: CatalogRequest, retained: ReadonlySet<string>) {
  transaction((db) => {
    checkGeneration(db, request.generation)
    const state = retained.size ? 'retained' : 'failed'
    for (const row of db.prepare('SELECT source_id FROM workspace_allocations WHERE request_id=?').all(request.id)) {
      if (!retained.has(String(row.source_id)))
        db.prepare("UPDATE workspace_allocations SET phase='released' WHERE request_id=? AND source_id=?").run(
          request.id,
          row.source_id,
        )
    }
    db.prepare("UPDATE workspace_creations SET state=? WHERE request_id=? AND state='pending'").run(state, request.id)
  })
}

export function publish(request: CatalogRequest, plan: Plan) {
  return transaction((db) => {
    validate(db, plan)
    const saved = db
      .prepare(`SELECT result FROM catalog_requests JOIN workspace_creations ON id=request_id
      WHERE request_id=? AND generation=? AND state='pending' AND plan=?`)
      .get(request.id, request.generation, encoded(plan))
    need(saved, 'Creation changed')
    const workspace = String(saved.result)
    const checkouts = plan.repositories.map((repo) => {
      const row = db
        .prepare('SELECT id,evidence FROM workspace_allocations WHERE request_id=? AND source_id=?')
        .get(request.id, repo.id)
      need(row?.evidence, 'Missing checkout')
      const location: Checkout = JSON.parse(String(row.evidence))
      return { repo, location, root: rootId(location), allocation: row.id }
    })
    const primary = checkouts.find(({ repo }) => repo.id === plan.primary)?.root
    need(primary, 'Missing primary checkout')
    db.prepare('INSERT INTO workspaces(id,project_id,name,primary_root) VALUES(?,?,?,?)').run(
      workspace,
      plan.project,
      plan.name,
      primary,
    )
    for (const { repo, location, root, allocation } of checkouts) {
      insertRoot(db, workspace, root, repo.id, location)
      db.prepare('UPDATE workspace_allocations SET root_id=? WHERE id=?').run(root, allocation)
    }
    for (const folder of plan.folders) {
      checkAvailable(db, folder.location.root.path)
      if (!findRoot(db, folder.location)) singleWorkspace(db, folder.id, folder.location, folder.name, null)
      const owner = findRoot(db, folder.location)!
      db.prepare('INSERT INTO workspace_folders(id,workspace_id,root_id) VALUES(?,?,?)').run(
        generateId('link'),
        workspace,
        owner.id,
      )
    }
    db.prepare('UPDATE projects SET revision=revision+1 WHERE id=?').run(plan.project)
    db.prepare("UPDATE workspace_creations SET state='complete' WHERE request_id=?").run(request.id)
    return workspace
  })
}

export function lastVisit(generation: string, project: string, client: string) {
  const id = query((db) => {
    checkGeneration(db, generation)
    return db
      .prepare(`SELECT workspace_id FROM workspace_visits v JOIN workspaces w
      ON w.id=v.workspace_id AND w.project_id=v.project_id WHERE v.client=? AND v.project_id=?`)
      .get(client, project)?.workspace_id
  })
  need(id, 'Last workspace unavailable')
  return String(id)
}

export function rememberVisit(generation: string, project: string, client: string, workspace: string) {
  transaction((db) => {
    checkGeneration(db, generation)
    need(
      client.trim() &&
        db
          .prepare(`INSERT INTO workspace_visits(client,project_id,workspace_id)
      SELECT ?,project_id,id FROM workspaces WHERE id=? AND project_id=?
      ON CONFLICT(client,project_id) DO UPDATE SET workspace_id=excluded.workspace_id`)
          .run(client, workspace, project).changes,
      'Workspace changed',
    )
  })
}
