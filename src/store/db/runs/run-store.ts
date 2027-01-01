import fs from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { insertTaskFolder } from './sources.ts'
import { findReceipt, type RequestIdentity } from '../mutation-receipts/mutation-receipt-store.ts'
import type { DatabaseSync } from 'node:sqlite'
import { prepareRun, runMetadata, type RunHistoryRow } from './leader-attempts.ts'
import { checkBinding } from './binding.ts'
import { directory, directoryId, homeKey, runPattern, dataPath, storedRoot, type RunLocation } from './home.ts'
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

function visibilityFilter(db: DatabaseSync, visibleOnly: boolean) {
  const exclude = visibleOnly && db.prepare("SELECT 1 FROM sqlite_schema WHERE name='archived_runs'").get()
  return exclude ? ' AND id NOT IN (SELECT run_id FROM archived_runs)' : ''
}

export function runEntries(
  { home, root }: RunLocation,
  only?: string,
  { visibleOnly = false, includeUnavailable = false } = {},
) {
  return (
    query((db) => {
      const key = homeKey(db, home)
      // Dashboard requests carry the basename of the directory returned by Runtime.
      const byId = only !== undefined && runPattern.test(only)
      const selector = only === undefined ? '' : byId ? ' AND id=? AND data_key=id' : ' AND name=?'
      // A damaged Run can still be listed as unavailable in the original
      // local checkout. Its launch request never authorizes a direct lookup.
      const origin =
        includeUnavailable && only === undefined
          ? `CASE WHEN json_valid(metadata) THEN json_extract(metadata,'$.root')
          WHEN json_valid(launch_request) THEN json_extract(launch_request,'$[0]') END`
          : storedRoot
      const statement = db.prepare(
        `SELECT name,COALESCE(data_key,name) AS key FROM runs WHERE home=? AND ${origin}=?` +
          selector +
          visibilityFilter(db, visibleOnly),
      )
      const rows = only === undefined ? statement.all(key, root) : statement.all(key, root, only)
      return rows.map((row) => [only ?? String(row.name), dataPath(home, String(row.key))] as const)
    }) ?? []
  )
}

// A linked action already has an ID. Resolve it within its original home
// before acquiring a write slot or scheduling a wake.
export function runDirectory({ home, root }: RunLocation, run: string, visibleOnly = false) {
  need(fs.existsSync(home), 'Unknown Run')
  const row = query((db) =>
    db
      .prepare(
        `SELECT COALESCE(data_key,name) AS key,directory FROM runs WHERE home=? AND id=? AND ${storedRoot}=?` +
          visibilityFilter(db, visibleOnly),
      )
      .get(homeKey(db, home), run, root),
  )
  need(row, 'Unknown Run')
  const dir = dataPath(home, String(row.key))
  // A missing or replaced directory is outside the Device's visible set.
  if (visibleOnly) need(directoryId(dir) === row.directory, 'Unknown Run')
  else need(directory(dir) === row.directory, 'Run directory changed')
  return dir
}

export function storedRun(run: string) {
  need(runPattern.test(run), 'Invalid Run ID')
  const result = query((db) => {
    const row = db.prepare('SELECT home,COALESCE(data_key,name) AS key FROM runs WHERE id=?').get(run)
    need(row, 'Unknown Run')
    const key = String(row.home)
    const home = key.startsWith('[') ? JSON.parse(key)[0] : key
    need(path.isAbsolute(home), 'Invalid Run location')
    const dir = dataPath(home, String(row.key))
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

function byDirectory(db: DatabaseSync, dir: string, fields: '*' | 'id,revision,directory') {
  const key = path.basename(dir)
  const selector = runPattern.test(key) ? 'id=? AND data_key=id' : 'name=? AND data_key IS NULL'
  return db
    .prepare('SELECT ' + fields + ' FROM runs WHERE home=? AND ' + selector)
    .get(homeKey(db, path.dirname(dir)), key)
}

export function runIdentity(db: DatabaseSync, dir: string) {
  const row = byDirectory(db, dir, 'id,revision,directory')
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
  const row = byDirectory(db, dir, '*') as RunRow | undefined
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

// Names are still unique in the shared home until the workspace migration.
// Refuse a collision before init touches the integration branch.
export function checkNewRunName(home: string, name: string) {
  if (!fs.existsSync(home)) return
  const taken = query((db) => db.prepare('SELECT 1 FROM runs WHERE home=? AND name=?').get(homeKey(db, home), name))
  need(!taken, 'Run name unavailable. Choose a new name.')
}

function checkIntegrationOwner(db: DatabaseSync, home: string, run: string, ref: string) {
  const other = db
    .prepare(`
    SELECT 1 FROM runs
    WHERE home=? AND id<>? AND json_extract(metadata,'$.ref')=? LIMIT 1
  `)
    .get(homeKey(db, home), run, ref)
  need(!other, 'Integration branch belongs to another Run')
}

// Check before touching Git, then again in the write transaction for concurrent plans.
export function checkIntegrationBranch(home: string, run: string, ref: string) {
  if (fs.existsSync(home)) query((db) => checkIntegrationOwner(db, home, run, ref))
}

export function writeRun(
  dir: string,
  state: NewRun & { updated: string },
  source: { id: string } | ReturnType<typeof loadRun>,
) {
  const previous = 'state' in source ? source : undefined
  const { name, tasks, mail, updated, startRequest, project, ...rest } = state
  const dataKey = path.basename(dir) === source.id ? source.id : null
  need(previous ? previous.state.name === name : dataKey || name === path.basename(dir), 'Run identity changed')
  if (previous)
    need(previous.state.root === state.root && isDeepStrictEqual(previous.state.project, project), 'Run source changed')
  // The stored root is the origin. The execution path belongs to the task folder.
  if (project) rest.root = project.parent
  const changes = messageChanges(mail ?? [], previous?.state.mail ?? [])
  const { metadata, historyCount, saveHistory } = prepareRun(rest, previous?.state.leader?.attempts)
  const run = source.id
  const binding = directory(dir)
  transaction((db) => {
    if (state.ref && state.ref !== previous?.state.ref) checkIntegrationOwner(db, path.dirname(dir), run, state.ref)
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
        WHERE id=? AND revision=? AND directory=?`)
        .run(metadata, historyCount, updated, run, previous.revision, binding)
      need(result.changes === 1, 'Run changed during update. Refresh first.')
    } else {
      db.prepare(`INSERT INTO runs(id,home,name,directory,metadata,history_count,updated_at,launch_key,launch_request,task_folder,data_key)
        VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(
        run,
        homeKey(db, path.dirname(dir)),
        name,
        binding,
        metadata,
        historyCount,
        updated,
        startRequest?.key ?? null,
        startRequest?.request ?? null,
        project ? run : null,
        dataKey,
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
