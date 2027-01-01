import { origin, ensureOrigin, checkLaunch } from '../workspaces/access.ts'
import { rootId, findRoot, checkAvailable, type Location } from '../workspaces/catalog.ts'
import fs from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { insertTaskFolder } from './sources.ts'
import { findReceipt, type RequestIdentity } from '../mutation-receipts/mutation-receipt-store.ts'
import type { DatabaseSync } from 'node:sqlite'
import { prepareRun, runMetadata, type RunHistoryRow } from './leader-attempts.ts'
import { checkBinding, writeGuard } from './binding.ts'
import { directory, directoryId, homeKey, runPattern, dataPath, type RunLocation } from './home.ts'
import path from 'node:path'
import { need } from '../../../governance/git.ts'
import type { Run, NewRun } from '../../../types.ts'
import { query, transaction } from '../orchestration-connection.ts'
import {
  checkFollowUp,
  linkedConversation,
  workAutomation,
  linkWork,
  recordFollowUp,
  recordWorkResult,
} from '../conversations.ts'
import { loadTasks, saveTasks } from '../tasks/task-store.ts'
import { messageChanges, saveMessages } from '../messages/message-insert.ts'
import { loadMessages, type MailFilter } from '../messages/message-store.ts'

// Only a non-Git parent can authorize a task folder through a single
// pairing. A Git root cannot expose multi-repository work to its Device.
function deviceFilter(device: boolean) {
  return device
    ? " AND (task_folder IS NULL OR origin_root_id IN (SELECT id FROM workspace_roots WHERE kind='folder'))"
    : ''
}

function visibilityFilter(visibleOnly: boolean) {
  return visibleOnly ? ' AND id NOT IN (SELECT run_id FROM archived_runs)' : ''
}

export function runEntries(
  { home, root }: RunLocation,
  only?: string,
  { visibleOnly = false, includeUnavailable = false, device = false } = {},
) {
  return (
    query((db) => {
      const key = homeKey(home)
      const owner = rootId(origin({ home, root }))
      const selector = only === undefined ? '' : runPattern.test(only) ? ' AND id=?' : ' AND name=?'
      // A damaged Run is still visible to the local owner for diagnosis.
      const filter = includeUnavailable && only === undefined ? '' : ' AND json_valid(metadata)'
      const statement = db.prepare(
        'SELECT id,name FROM runs WHERE home=? AND origin_root_id=?' +
          filter +
          deviceFilter(device) +
          selector +
          visibilityFilter(visibleOnly),
      )
      const rows = statement.all(key, owner, ...(only === undefined ? [] : [only]))
      return rows.map((row) => [only ?? String(row.name), dataPath(home, String(row.id))] as const)
    }) ?? []
  )
}

// A linked action already has an ID. Resolve it within its original home
// before acquiring a write slot or scheduling a wake.
export function runDirectory(ws: RunLocation, run: string, visibleOnly = false) {
  return resolveDirectory(ws, run, visibleOnly, false)
}

export function deviceRunDirectory(ws: RunLocation, run: string) {
  return resolveDirectory(ws, run, true, true)
}

function resolveDirectory({ home, root }: RunLocation, run: string, visibleOnly: boolean, device: boolean) {
  need(fs.existsSync(home), 'Unknown Run')
  const row = query((db) =>
    db
      .prepare(
        `SELECT directory FROM runs WHERE home=? AND id=? AND origin_root_id=? AND json_valid(metadata)` +
          deviceFilter(device) +
          visibilityFilter(visibleOnly),
      )
      .get(homeKey(home), run, rootId(origin({ home, root }))),
  )
  need(row, 'Unknown Run')
  const dir = dataPath(home, run)
  // A missing or replaced directory is outside the Device's visible set.
  if (visibleOnly) need(directoryId(dir) === row.directory, 'Unknown Run')
  else need(directory(dir) === row.directory, 'Run directory changed')
  return dir
}

export function storedRun(run: string) {
  need(runPattern.test(run), 'Invalid Run ID')
  const result = query((db) => {
    const row = db.prepare('SELECT home FROM runs WHERE id=?').get(run)
    need(row, 'Unknown Run')
    const key = String(row.home)
    const [home] = JSON.parse(key)
    need(path.isAbsolute(home), 'Invalid Run location')
    const dir = dataPath(home, run)
    const saved = snapshot(db, dir, 'none')
    need(saved.id === run, 'Run replaced')
    return { dir, state: saved.state }
  })
  need(result, 'Unknown Run')
  return result
}

export function runId(dir: string) {
  const id = query((db) => runIdentity(db, dir).id)
  need(id, 'Unknown Run')
  return id
}

function byDirectory(db: DatabaseSync, dir: string, fields: 'r.*' | 'r.id,r.revision,r.directory,r.origin_root_id') {
  const home = path.dirname(dir)
  const row = db
    .prepare(`SELECT ${fields},o.path AS origin_path FROM runs r
    JOIN workspace_roots o ON o.id=r.origin_root_id WHERE r.home=? AND r.id=?`)
    .get(homeKey(home), path.basename(dir))
  if (row) {
    const root = row.origin_path
    need(typeof root === 'string' && rootId(origin({ home, root })) === row.origin_root_id, 'Workspace changed')
  }
  return row
}

export function runIdentity(db: DatabaseSync, dir: string) {
  const row = byDirectory(db, dir, 'r.id,r.revision,r.directory,r.origin_root_id')
  need(row && row.directory === directory(dir), 'Unknown or replaced Run')
  checkBinding(dir, row.id)
  return { id: String(row.id), version: String(row.id) + '/' + row.revision }
}

type RunRow = RunHistoryRow & {
  name: string
  directory: string
  updated_at: string
  revision: number
} & ({ launch_key: null; launch_request: null } | { launch_key: string; launch_request: string })

type Projection = 'all' | 'none' | MailFilter
export function snapshot(db: DatabaseSync, dir: string, mail: Projection, request?: RequestIdentity) {
  const row = byDirectory(db, dir, 'r.*') as RunRow | undefined
  need(row, 'Unknown Run')
  need(row.directory === directory(dir), 'Run directory changed')
  checkBinding(dir, row.id)
  const replay = request && findReceipt(db, row.id, request)
  if (request?.follow) checkFollowUp(db, request.follow, row.id, replay)
  const filter = replay ? { id: replay } : mail === 'all' || mail === 'none' ? undefined : mail
  const state: Run = {
    ...runMetadata(db, row),
    name: row.name,
    updated: row.updated_at,
    tasks: loadTasks(db, row.id),
    mail: mail === 'none' ? [] : loadMessages(db, row.id, filter),
  }
  if (row.launch_key !== null) {
    state.startRequest = { key: row.launch_key, request: row.launch_request }
    if (row.launch_key.startsWith('work:') && linkedConversation(db, row.id)) {
      state.startRequest.linked = true
      const automation = workAutomation(db, row.id)
      if (automation) state.startRequest.automation = automation
    }
  }
  if (replay) need(state.mail.length === 1 && state.mail[0].key === request?.key, 'Receipt result unavailable')
  return { id: String(row.id), state, revision: Number(row.revision), replay, follow: request?.follow }
}
export function loadRun(dir: string, mail: Projection = 'all', request?: RequestIdentity) {
  const result = query((db) => snapshot(db, dir, mail, request))
  need(result, 'Unknown Run')
  return result
}

// Names span the member roots of one workspace. Git refs span the common repository.
export function checkNewRunName(ws: RunLocation, name: string, expected?: string) {
  const location = origin(ws)
  const ownerId = rootId(location)
  need(expected === undefined || expected === ownerId, 'Workspace changed. Reopen Fleet before sending.')
  const taken = query((db) => {
    checkAvailable(db, ws.root)
    const owner = findRoot(db, location)
    return owner && db.prepare('SELECT 1 FROM runs WHERE workspace_id=? AND name=?').get(owner.workspace_id, name)
  })
  need(!taken, 'Run name unavailable. Choose a new name.')
  return ownerId
}

function checkIntegrationOwner(db: DatabaseSync, location: Location, run: string, ref: string) {
  need(location.kind === 'git', 'Integration requires a Git checkout')
  const other = db
    .prepare(`SELECT 1 FROM runs r JOIN workspace_roots o ON o.id=r.origin_root_id
    WHERE o.common_path=? AND o.common_identity=? AND r.id<>? AND json_extract(r.metadata,'$.ref')=? LIMIT 1`)
    .get(location.commonDir.path, location.commonDir.identity, run, ref)
  need(!other, 'Integration branch belongs to another Run')
}

// Check before touching Git, then again in the write transaction for concurrent plans.
export function checkIntegrationBranch(ws: RunLocation, run: string, ref: string) {
  query((db) => checkIntegrationOwner(db, origin(ws), run, ref))
}

export function writeRun(
  dir: string,
  state: NewRun & { updated: string },
  source: { id: string; expectedOrigin?: string } | ReturnType<typeof loadRun>,
) {
  const previous = 'state' in source ? source : undefined
  const { name, tasks, mail, updated, startRequest, project, root, ...rest } = state
  need(
    runPattern.test(source.id) && path.basename(dir) === source.id && (!previous || previous.state.name === name),
    'Run identity changed',
  )
  if (previous)
    need(previous.state.root === state.root && isDeepStrictEqual(previous.state.project, project), 'Run source changed')
  const originPath = project?.parent ?? root
  const changes = messageChanges(mail ?? [], previous?.state.mail ?? [])
  const { metadata, historyCount, saveHistory } = prepareRun(rest, previous?.state.leader?.attempts)
  const run = source.id
  const binding = directory(dir)
  const home = path.dirname(dir)
  const ws = { root: originPath, home }
  const location = origin(ws)
  const owner = rootId(location)
  if ('expectedOrigin' in source && source.expectedOrigin !== undefined)
    need(source.expectedOrigin === owner, 'Workspace changed')
  const key = homeKey(home)
  transaction((db) => {
    writeGuard.getStore()?.()
    need(rootId(origin(ws)) === owner && homeKey(home) === key && directory(dir) === binding, 'Workspace changed')
    if (state.ref && state.ref !== previous?.state.ref) checkIntegrationOwner(db, location, run, state.ref)
    if (previous) {
      // A rule can be revoked without advancing the Run revision. Check
      // authority inside the same transaction that claims the external action.
      if (
        previous.state.startRequest?.automation &&
        state.follow?.phase === 'merging' &&
        previous.state.follow?.phase !== 'merging'
      ) {
        const rule = workAutomation(db, run)
        need(
          rule?.active &&
            rule.publication?.mode === 'merge' &&
            rule.publication.repo === state.follow.repo &&
            state.autoPublish === 'merge',
          'Automation merge authorization changed',
        )
      }
      if (
        previous.state.startRequest?.automation &&
        !previous.state.leader?.attempts.length &&
        state.leader?.attempts.length
      )
        need(workAutomation(db, run)?.active, 'Automation stopped before launch')
      const result = db
        .prepare(`UPDATE runs SET metadata=?,history_count=?,updated_at=?,revision=revision+1
        WHERE id=? AND revision=? AND directory=? AND origin_root_id=? AND home=?`)
        .run(metadata, historyCount, updated, run, previous.revision, binding, owner, key)
      need(result.changes === 1, 'Run changed during update. Refresh first.')
    } else {
      const workspace = ensureOrigin(db, location)
      if (startRequest) checkLaunch(db, workspace, location, startRequest.key)
      if (startRequest?.origin) {
        need(!project, 'A multi-repository Run cannot join a Conversation')
        need(startRequest.origin.scope === owner, 'Conversation workspace changed')
      }
      db.prepare(`INSERT INTO runs(id,home,name,directory,metadata,history_count,updated_at,launch_key,launch_request,task_folder,workspace_id,origin_root_id)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        run,
        key,
        name,
        binding,
        metadata,
        historyCount,
        updated,
        startRequest?.key ?? null,
        startRequest?.request ?? null,
        project ? run : null,
        workspace,
        owner,
      )
      if (project) insertTaskFolder(db, run, state.root, project)
      if (startRequest?.origin) linkWork(db, startRequest.origin, run, state)
    }
    saveHistory(db, run)
    saveTasks(db, run, tasks, previous?.state.tasks ?? [])
    saveMessages(db, run, changes)
    if (previous && state.gated && state.gated !== previous.state.gated) recordWorkResult(db, run, state)
    if (previous?.follow) {
      const next = mail[previous.state.mail.length]
      need(
        next?.to === 'leader' && next.from === 'user' && (next.kind === 'message' || next.kind === 'reply') && next.key,
        'Missing follow-up',
      )
      recordFollowUp(db, previous.follow, run, next.id)
    }
  })
}
