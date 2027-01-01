import type { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { need } from '../../../governance/git.ts'
import { runLifecycleWriteTransaction } from '../lifecycle-transition.ts'
import { runMetadata, type RunHistoryRow } from '../runs/leader-attempts.ts'
import { checkGeneration, ensureSource, findRoot, type Location, type Checkout } from './catalog.ts'

// Only the local upgrade report selects these. Discovery, Server and Jobs
// must never treat a matching path as permission to complete an origin.
export function pendingOrigins(db: DatabaseSync) {
  return db
    .prepare(`SELECT r.id,r.path,r.revision,c.generation,run.revision AS run_revision FROM workspace_roots r
    LEFT JOIN runs run ON run.origin_root_id=r.id
    CROSS JOIN catalog_state c WHERE r.status='unverified' ORDER BY r.path,r.id`)
    .all()
    .map((row) => ({
      id: String(row.id),
      path: String(row.path),
      revision: Number(row.revision),
      runRevision: row.run_revision === null ? null : Number(row.run_revision),
      generation: String(row.generation),
    }))
}
export type Selection = ReturnType<typeof pendingOrigins>[number]

function evidence(db: DatabaseSync, selection: Selection) {
  checkGeneration(db, selection.generation)
  const root = db
    .prepare(`SELECT workspace_id,identity,kind FROM workspace_roots
    WHERE id=? AND status='unverified' AND revision=? AND path=?`)
    .get(selection.id, selection.revision, selection.path)
  if (!root) return
  const runs = db
    .prepare(`SELECT id,revision,name,launch_key,home,directory,data_key,task_folder,metadata,history_count,
    json_extract(metadata,'$.root') AS path FROM runs WHERE origin_root_id=?`)
    .all(selection.id)
  const scopes = db.prepare('SELECT DISTINCT workspace FROM conversations WHERE origin_root_id=?').all(selection.id)
  need(runs.length + scopes.length === 1, 'Ambiguous workspace origin')
  if ((runs[0]?.revision ?? null) !== selection.runRevision) return
  const workspace = String(root.workspace_id)
  if (scopes.length) {
    const [recorded, identity, home, git] = JSON.parse(String(scopes[0].workspace))
    need(
      recorded === selection.path && identity === root.identity && (git ? 'git' : 'folder') === root.kind,
      'Conversation scope changed',
    )
    return { workspace, path: selection.path, home: String(home), identity: String(identity), kind: root.kind }
  }
  const row = runs[0]
  need(row.path === selection.path, 'Run origin changed')
  const state = runMetadata(db, row as RunHistoryRow)
  const linked = db
    .prepare(`SELECT c.workspace FROM conversation_items i JOIN conversations c ON c.id=i.conversation_id
    WHERE i.kind='work' AND i.run_id=?`)
    .get(row.id)
  const identities = (state.leader?.attempts ?? []).flatMap((a) => (a.worktreeIdentity ? [a.worktreeIdentity] : []))
  const stored = String(row.home)
  const [home, homeIdentity] = stored.startsWith('[') ? JSON.parse(stored) : [stored]
  need(
    typeof home === 'string' &&
      path.isAbsolute(home) &&
      (!stored.startsWith('[') ||
        (typeof homeIdentity === 'string' && homeIdentity && JSON.stringify([home, homeIdentity]) === stored)),
    'Invalid Run home',
  )
  return {
    workspace,
    path: selection.path,
    home,
    run: {
      id: String(row.id),
      revision: row.revision,
      key: String(row.data_key ?? row.name),
      name: String(row.name),
      launch: row.launch_key,
      stored,
      homeIdentity,
      identity: String(row.directory),
      task: state.project ? { root: state.root, project: state.project } : undefined,
      linked: linked?.workspace,
      identities,
    },
  }
}
export type Origin = NonNullable<ReturnType<typeof evidence>>
export type Inspection = {
  state: 'match' | 'mismatch'
  location: Location
  main?: Checkout
  homeIdentity?: string
  directory?: string
}

function complete(db: DatabaseSync, selection: Selection, original: Origin, result: Inspection) {
  const { location, main } = result
  need(location.root.path === original.path, 'Workspace path changed')
  const existing = findRoot(db, location, 'current')
  const workspace = existing?.workspace_id ?? original.workspace
  const id = existing?.id ?? selection.id
  const run = original.run
  if (run) {
    need(result.homeIdentity && result.directory === run.identity, 'Missing Run binding')
    const taken = db
      .prepare(`SELECT 1 FROM runs WHERE workspace_id=? AND id!=? AND (name=? OR launch_key=?)
      UNION ALL SELECT 1 FROM deleted_launches WHERE launch_key=? AND
      (workspace_id=? OR (workspace_id IS NULL AND home=?)) LIMIT 1`)
      .get(workspace, run.id, run.name, run.launch, run.launch, workspace, run.stored)
    if (taken) return 'conflict'
  }
  if (!existing) {
    const name = path.basename(original.path) || original.path
    const { sourceId, source } = ensureSource(db, { location, main, sourceName: name, project: null })
    const git = location.kind === 'git' ? location : undefined
    db.prepare(`UPDATE workspace_roots SET status='current',reason=NULL,revision=revision+1,
      source_id=?,kind=?,identity=?,git_path=?,git_identity=?,common_path=?,common_identity=?,source_path=?,source_identity=?
      WHERE id=?`).run(
      sourceId,
      location.kind,
      location.root.identity,
      git?.gitDir.path ?? null,
      git?.gitDir.identity ?? null,
      git?.commonDir.path ?? null,
      git?.commonDir.identity ?? null,
      source.path,
      source.identity,
      id,
    )
    db.prepare('UPDATE workspaces SET name=?,primary_root=?,revision=revision+1 WHERE id=?').run(name, id, workspace)
  }
  if (run) {
    db.prepare(`UPDATE runs SET origin_root_id=?,workspace_id=?,verified_home_identity=?,revision=revision+1
      WHERE id=?`).run(id, workspace, result.homeIdentity!, run.id)
  } else if (existing) {
    db.prepare('UPDATE conversations SET origin_root_id=? WHERE origin_root_id=?').run(id, selection.id)
  }
  if (existing) {
    db.prepare('DELETE FROM workspace_roots WHERE id=?').run(selection.id)
    db.prepare('DELETE FROM workspaces WHERE id=?').run(original.workspace)
  }
  return 'verified'
}

// Check the selection and all recorded bindings again under the writer.
// Neither discovery nor Git commands may run inside this transaction.
export function verifyOrigin(db: DatabaseSync, selection: Selection, inspect: (origin: Origin) => Inspection) {
  need(!db.isTransaction, 'Workspace verification needs an idle Store')
  const original = runLifecycleWriteTransaction(db, 'read_origin', () => evidence(db, selection), 'read')
  if (!original) return 'skipped'
  let observed: Inspection
  try {
    observed = inspect(original)
    if (!isDeepStrictEqual(observed, inspect(original))) return 'conflict'
  } catch {
    return 'unavailable'
  }
  // Never wait behind a writer with a stale filesystem observation.
  const sqliteBusy = 5
  const timeout = Number(db.prepare('PRAGMA busy_timeout').get()!.timeout)
  db.exec('PRAGMA busy_timeout=0')
  try {
    return runLifecycleWriteTransaction(db, 'verify_origin', () => {
      if (!isDeepStrictEqual(original, evidence(db, selection))) return 'skipped'
      if (observed.state === 'mismatch') {
        db.prepare(`UPDATE workspace_roots SET status='retired',retired_at=datetime('now'),reason='Origin changed',
        revision=revision+1 WHERE id=?`).run(selection.id)
        return 'retired'
      }
      return complete(db, selection, original, observed)
    })
  } catch (error) {
    if ((error as { errcode?: number }).errcode === sqliteBusy) return 'unavailable'
    throw error
  } finally {
    db.exec('PRAGMA busy_timeout=' + timeout)
  }
}
