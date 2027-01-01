import fs from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { insertTaskFolder } from './sources.ts'
import { findReceipt, type RequestIdentity } from '../mutation-receipts/mutation-receipt-store.ts'
import type { DatabaseSync } from 'node:sqlite'
import { prepareRun, runMetadata, type RunHistoryRow } from './leader-attempts.ts'
import { checkBinding } from './binding.ts'
import { directory, homeKey } from './home.ts'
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

export function runNames(home: string, only?: string, visibleOnly = false) {
  return (
    query((db) => {
      const key = homeKey(db, home)
      if (only !== undefined)
        return db.prepare('SELECT 1 FROM runs WHERE home=? AND name=?').get(key, only) ? [only] : []
      const exclude = visibleOnly && db.prepare("SELECT 1 FROM sqlite_schema WHERE name='archived_runs'").get()
      return db
        .prepare(
          'SELECT name FROM runs WHERE home=?' + (exclude ? ' AND id NOT IN (SELECT run_id FROM archived_runs)' : ''),
        )
        .all(key)
        .map((row) => String(row.name))
    }) ?? []
  )
}

export function storedRun(run: string) {
  need(/^run_[0-9a-f]{24}$/.test(run), 'Invalid Run ID')
  const result = query((db) => {
    const row = db.prepare('SELECT home,name FROM runs WHERE id=?').get(run)
    need(row, 'Unknown Run')
    const key = String(row.home)
    const home = key.startsWith('[') ? JSON.parse(key)[0] : key
    const name = String(row.name)
    need(path.isAbsolute(home) && /^[a-z0-9][a-z0-9-]{0,47}$/.test(name), 'Invalid Run location')
    const dir = path.join(home, name)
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

export function runIdentity(db: DatabaseSync, dir: string) {
  const row = db
    .prepare('SELECT id,revision,directory FROM runs WHERE home=? AND name=?')
    .get(homeKey(db, path.dirname(dir)), path.basename(dir))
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
  const row = db
    .prepare('SELECT * FROM runs WHERE home=? AND name=?')
    .get(homeKey(db, path.dirname(dir)), path.basename(dir)) as RunRow | undefined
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
  need(name === path.basename(dir), 'Run identity changed')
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
      db.prepare(`INSERT INTO runs(id,home,name,directory,metadata,history_count,updated_at,launch_key,launch_request,task_folder)
        VALUES(?,?,?,?,?,?,?,?,?,?)`).run(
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
