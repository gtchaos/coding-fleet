import path from 'node:path'
import { runPattern } from '../runs/home.ts'
import { runCheckoutParent, taskFolderHome } from '../../workspace.ts'
import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { need } from '../../../governance/git.ts'
import { generateId } from '../generated-id.ts'
import { query, transaction } from '../orchestration-connection.ts'

export type CatalogRequest = { generation: string; id: string }
type Directory = { path: string; identity: string }
export type Location = { root: Directory } & (
  | { kind: 'folder' }
  | { kind: 'git'; gitDir: Directory; commonDir: Directory }
)
export type Checkout = Extract<Location, { kind: 'git' }>

function generation(db: DatabaseSync) {
  return String(db.prepare('SELECT generation FROM catalog_state').get()!.generation)
}

// Initialize a profile only for an explicit edit, never on discovery.
export function beginCatalogEdit() {
  return query(generation) ?? transaction(generation)
}

export function checkGeneration(db: DatabaseSync, expected: string) {
  need(generation(db) === expected, 'Workspace catalog changed. Refresh and retry.')
}

// Request equality ignores object key order but preserves array order.
export function encoded(value: unknown) {
  return JSON.stringify(value, (_, item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item
    return Object.fromEntries(
      Object.keys(item)
        .sort()
        .map((key) => [key, item[key]]),
    )
  })
}

function change(request: CatalogRequest, action: unknown, commit: (db: DatabaseSync) => string) {
  need(request.id.trim(), 'Missing catalog request ID')
  const fingerprint = createHash('sha256').update(encoded(action)).digest('hex')
  return transaction((db) => {
    checkGeneration(db, request.generation)
    const prior = db.prepare('SELECT * FROM catalog_requests WHERE id=?').get(request.id)
    if (prior) {
      need(prior.generation === request.generation && prior.fingerprint === fingerprint, 'Catalog request already used')
      return String(prior.result)
    }
    const result = commit(db)
    db.prepare('INSERT INTO catalog_requests VALUES(?,?,?,?)').run(request.id, request.generation, fingerprint, result)
    return result
  })
}

export function catalog() {
  return query((db) => ({
    generation: generation(db),
    projects: db.prepare('SELECT * FROM projects ORDER BY id').all(),
    sources: db.prepare('SELECT * FROM project_sources ORDER BY id').all(),
    workspaces: db.prepare('SELECT * FROM workspaces ORDER BY id').all(),
    roots: db.prepare('SELECT * FROM workspace_roots ORDER BY id').all(),
    folders: db.prepare('SELECT * FROM workspace_folders ORDER BY id').all(),
  }))
}

export function createProject(request: CatalogRequest, name: string) {
  return change(request, ['create', name], (db) => {
    const id = generateId('project')
    db.prepare('INSERT INTO projects(id,name) VALUES(?,?)').run(id, name.trim())
    return id
  })
}

// Bind the same physical checkout across snapshot restores. Discovery also
// carries transient fields, so hash only the persisted identity.
export function rootId(location: Location) {
  const git = location.kind === 'git' ? location : undefined
  const key = encoded([location.kind, location.root, git?.gitDir, git?.commonDir])
  return 'root_' + createHash('sha256').update(key).digest('hex')
}

export function findRoot(db: DatabaseSync, location: Location) {
  const { root } = location
  const git = location.kind === 'git' ? location : undefined
  return db
    .prepare(`SELECT id,workspace_id FROM workspace_roots WHERE kind=? AND path=? AND identity=?
    AND git_path IS ? AND git_identity IS ? AND common_path IS ? AND common_identity IS ?`)
    .get(
      location.kind,
      root.path,
      root.identity,
      git?.gitDir.path ?? null,
      git?.gitDir.identity ?? null,
      git?.commonDir.path ?? null,
      git?.commonDir.identity ?? null,
    )
}

type Source = { location: Location; main?: Checkout; sourceName: string; project: string | null }

export function checkAvailable(db: DatabaseSync, target: string) {
  // Workers, handoffs, reviews and forks live below the Run's checkout
  // parent. A multi-repository task owns its whole isolated task directory.
  // Only inspect candidate IDs. An unrelated folder with the same basename
  // outside the recorded parent is still a valid workspace.
  for (let dir = target; dir !== path.dirname(dir); dir = path.dirname(dir)) {
    const id = path.basename(dir).toLowerCase()
    if (!runPattern.test(id)) continue
    // The first member is visible while later checkouts are still being
    // allocated. The Run row only exists once all members are ready.
    need(!overlap(path.join(taskFolderHome(), id), dir), 'Workspace reserved by a Run')
    const row = db
      .prepare(`SELECT o.path FROM runs r
      JOIN workspace_roots o ON o.id=r.origin_root_id WHERE r.id=?`)
      .get(id)
    if (!row) continue
    need(!overlap(runCheckoutParent(String(row.path), id), dir), 'Workspace reserved by a Run')
  }
  const reservations = db
    .prepare(`SELECT destination FROM workspace_allocations a JOIN workspace_creations c USING(request_id)
    WHERE c.state IN ('pending','retained') AND a.phase!='released'`)
    .all()
  for (const row of reservations) need(!overlap(target, String(row.destination)), 'Reserved workspace destination')
}

export function overlap(left: string, right: string) {
  const a = left.normalize().toLowerCase(),
    b = right.normalize().toLowerCase()
  return a === b || a.startsWith(b + path.sep) || b.startsWith(a + path.sep) || a === path.sep || b === path.sep
}

export function ensureSource(db: DatabaseSync, { location, main, sourceName, project }: Source) {
  checkAvailable(db, location.root.path)
  const source = location.kind === 'git' ? location.commonDir : location.root
  const existing = db
    .prepare('SELECT id FROM project_sources WHERE kind=? AND path=? AND identity=?')
    .get(location.kind, source.path, source.identity)
  const sourceId = existing ? String(existing.id) : generateId('source')
  if (!existing) {
    db.prepare(`INSERT INTO project_sources(id,project_id,name,kind,path,identity)
        VALUES(?,?,?,?,?,?)`).run(sourceId, project, sourceName, location.kind, source.path, source.identity)
  }
  if (main) {
    need(main.commonDir.path === source.path && main.commonDir.identity === source.identity, 'Main checkout changed')
    db.prepare(`UPDATE project_sources SET main_path=?,main_identity=?,main_git_path=?,main_git_identity=?
        WHERE id=? AND main_path IS NULL`).run(
      main.root.path,
      main.root.identity,
      main.gitDir.path,
      main.gitDir.identity,
      sourceId,
    )
  }

  return { source, sourceId, created: !existing }
}

export function registerSource(request: CatalogRequest, save: Source) {
  return change(request, ['source', save.location, save.sourceName, save.project], (db) => {
    const { sourceId, created } = ensureSource(db, save)
    if (created && save.project) db.prepare('UPDATE projects SET revision=revision+1 WHERE id=?').run(save.project)
    if (!created) {
      const current = db.prepare('SELECT project_id FROM project_sources WHERE id=?').get(sourceId)
      need(current?.project_id === save.project, 'Preview a source move first')
    }
    return sourceId
  })
}

export function keepWorkspace(request: CatalogRequest, save: Source & { name: string }) {
  const { location, name, project } = save
  return change(request, ['keep', location, name, project], (db) => {
    const found = findRoot(db, location)
    if (found) return String(found.workspace_id)
    const { sourceId } = ensureSource(db, save)
    return singleWorkspace(db, sourceId, location, name, project)
  })
}

export function singleWorkspace(
  db: DatabaseSync,
  sourceId: string,
  location: Location,
  name: string,
  project: string | null,
) {
  const workspace = generateId('workspace')
  const root = rootId(location)
  db.prepare('INSERT INTO workspaces(id,project_id,name,primary_root) VALUES(?,?,?,?)').run(
    workspace,
    project,
    name,
    root,
  )
  insertRoot(db, workspace, root, sourceId, location)
  if (project) db.prepare('UPDATE projects SET revision=revision+1 WHERE id=?').run(project)
  return workspace
}

export function insertRoot(db: DatabaseSync, workspace: string, root: string, sourceId: string, location: Location) {
  const git = location.kind === 'git' ? location : undefined
  const source = git?.commonDir ?? location.root
  db.prepare(`INSERT INTO workspace_roots(id,workspace_id,source_id,kind,path,identity,git_path,git_identity,
      common_path,common_identity,source_path,source_identity) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    root,
    workspace,
    sourceId,
    location.kind,
    location.root.path,
    location.root.identity,
    git?.gitDir.path ?? null,
    git?.gitDir.identity ?? null,
    git?.commonDir.path ?? null,
    git?.commonDir.identity ?? null,
    source.path,
    source.identity,
  )
}

type Grouping = { action: 'move'; source: string; to: string | null } | { action: 'remove'; project: string }
function impact(db: DatabaseSync, edit: Grouping) {
  const source =
    edit.action === 'move'
      ? db.prepare('SELECT id,project_id,revision FROM project_sources WHERE id=?').get(edit.source)
      : undefined
  need(edit.action !== 'move' || source, 'Unknown source')
  const from = edit.action === 'remove' ? edit.project : source!.project_id
  const to = edit.action === 'move' ? edit.to : null
  const projects = [from, to]
    .filter((id): id is string => typeof id === 'string')
    .map((id) => {
      const project = db.prepare('SELECT id,revision FROM projects WHERE id=?').get(id)
      need(project, 'Unknown Project')
      return project
    })
  const sources = source
    ? [source]
    : db.prepare('SELECT id,project_id,revision FROM project_sources WHERE project_id=? ORDER BY id').all(from)
  const workspaces =
    edit.action === 'remove'
      ? db.prepare('SELECT id,revision FROM workspaces WHERE project_id=? ORDER BY id').all(edit.project)
      : db
          .prepare(
            'SELECT w.id,w.revision FROM workspace_roots r JOIN workspaces w ON w.id=r.workspace_id WHERE r.source_id=? ORDER BY w.id',
          )
          .all(edit.source)
  return { generation: generation(db), edit, projects, sources, workspaces }
}

export function previewGrouping(edit: Grouping) {
  const preview = query((db) => impact(db, edit))
  need(preview, 'Missing catalog')
  return preview
}

export function applyGrouping(request: CatalogRequest, preview: ReturnType<typeof impact>) {
  const { edit } = preview
  return change(request, ['group', preview], (db) => {
    need(encoded(preview) === encoded(impact(db, edit)), 'Grouping changed. Preview again.')
    if (edit.action === 'remove') {
      db.prepare('UPDATE project_sources SET project_id=NULL,revision=revision+1 WHERE project_id=?').run(edit.project)
      db.prepare('UPDATE workspaces SET project_id=NULL,revision=revision+1 WHERE project_id=?').run(edit.project)
      db.prepare('DELETE FROM projects WHERE id=?').run(edit.project)
      return edit.project
    }
    const from = preview.sources[0].project_id
    if (from !== edit.to) {
      db.prepare(`UPDATE projects SET revision=revision+1,
        default_source=CASE WHEN default_source=? THEN NULL ELSE default_source END WHERE id IN (?,?)`).run(
        edit.source,
        from,
        edit.to,
      )
      db.prepare('UPDATE project_sources SET project_id=?,revision=revision+1 WHERE id=?').run(edit.to, edit.source)
    }
    return edit.source
  })
}

export function updateProject(
  request: CatalogRequest,
  id: string,
  revision: number,
  name: string,
  defaultSource: string | null,
) {
  return change(request, ['project', id, revision, name, defaultSource], (db) => {
    need(
      db
        .prepare('UPDATE projects SET name=?,default_source=?,revision=revision+1 WHERE id=? AND revision=?')
        .run(name.trim(), defaultSource, id, revision).changes,
      'Project changed',
    )
    return id
  })
}

export function updateWorkspace(
  request: CatalogRequest,
  id: string,
  revision: number,
  settings: { name: string; pinned: boolean; hidden: boolean; project: string | null },
) {
  return change(request, ['workspace', id, revision, settings], (db) => {
    need(
      db
        .prepare(
          'UPDATE workspaces SET name=?,pinned=?,hidden=?,project_id=?,revision=revision+1 WHERE id=? AND revision=?',
        )
        .run(settings.name.trim(), Number(settings.pinned), Number(settings.hidden), settings.project, id, revision)
        .changes,
      'Workspace changed',
    )
    return id
  })
}

export function updateSource(
  request: CatalogRequest,
  id: string,
  revision: number,
  settings: { name: string; included: boolean; baseRef: string | null; remote: string | null },
) {
  // Store a remote name only. A URL could carry credentials into a profile snapshot.
  need(settings.remote === null || /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(settings.remote), 'Expected a Git remote name')
  return change(request, ['source-settings', id, revision, settings], (db) => {
    need(
      db
        .prepare(`UPDATE project_sources SET name=?,included=?,base_ref=?,remote=?,revision=revision+1
      WHERE id=? AND revision=?`)
        .run(settings.name.trim(), Number(settings.included), settings.baseRef, settings.remote, id, revision).changes,
      'Source changed',
    )
    db.prepare(
      'UPDATE projects SET revision=revision+1 WHERE id=(SELECT project_id FROM project_sources WHERE id=?)',
    ).run(id)
    return id
  })
}
