import { findReceipt, type RequestIdentity } from '../mutation-receipts/mutation-receipt-store.ts'
import type { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
import path from 'node:path'
import { need } from '../../../governance/git.ts'
import type { Fields, Fleet } from '../../../types.ts'
import { query, transaction } from '../orchestration-connection.ts'
import { generateId } from '../generated-id.ts'
import { loadTasks, saveTasks } from '../tasks/task-store.ts'
import { saveMessages } from '../messages/message-insert.ts'
import { loadMessages, type MailFilter } from '../messages/message-store.ts'

export function runNames(home: string) {
  return (
    query((db) =>
      db
        .prepare('SELECT name FROM runs WHERE home=?')
        .all(fs.realpathSync(home))
        .map((r) => String(r.name)),
    ) ?? []
  )
}

// Recreating a directory must never restore an earlier checkout's publication authority.
function directory(dir: string) {
  const stat = fs.lstatSync(dir, { bigint: true })
  need(stat.isDirectory(), 'Invalid Run directory')
  return [stat.dev, stat.ino, stat.birthtimeNs].join(':')
}

// Polling a quiet Run should not deserialize its entire conversation.
export function changedRun(dir: string, known?: string) {
  const result = query((db) => {
    const row = db
      .prepare('SELECT id,revision,directory FROM runs WHERE home=? AND name=?')
      .get(fs.realpathSync(path.dirname(dir)), path.basename(dir))
    need(row && row.directory === directory(dir), 'Unknown or replaced Run')
    const version = String(row.id) + '/' + row.revision
    return version === known ? { version } : { version, state: snapshot(db, dir, 'all').state }
  })
  need(result, 'Unknown Run')
  return result
}

type Projection = 'all' | 'none' | MailFilter
export function snapshot(db: DatabaseSync, dir: string, mail: Projection, request?: RequestIdentity) {
  const row: Fields | undefined = db
    .prepare('SELECT * FROM runs WHERE home=? AND name=?')
    .get(fs.realpathSync(path.dirname(dir)), path.basename(dir))
  need(row, 'Unknown Run')
  need(row.directory === directory(dir), 'Run directory changed')
  const state: Fleet = {
    ...JSON.parse(row.metadata),
    name: row.name,
    updated: row.updated_at,
    tasks: loadTasks(db, row.id),
  }
  if (row.launch_key !== null) state.startRequest = { key: row.launch_key, request: row.launch_request }
  const replay = request && findReceipt(db, row.id, request)
  const filter = replay ? { id: replay } : mail === 'all' || mail === 'none' ? undefined : mail
  state.mail = mail === 'none' ? [] : loadMessages(db, row.id, filter)
  if (replay) need(state.mail.length === 1 && state.mail[0].key === request?.key, 'Receipt result unavailable')
  return { id: String(row.id), state, revision: Number(row.revision), replay }
}
export function loadRun(dir: string, mail: Projection = 'all', request?: RequestIdentity) {
  const result = query((db) => snapshot(db, dir, mail, request))
  need(result, 'Unknown Run')
  return result
}

export function writeRun(dir: string, state: Fields, previous?: ReturnType<typeof loadRun>) {
  const { name, tasks, mail, updated, startRequest, ...rest } = state
  need(name === path.basename(dir), 'Run identity changed')
  const metadata = JSON.stringify(rest)
  const run = previous?.id ?? generateId('run')
  const home = fs.realpathSync(path.dirname(dir))
  const binding = directory(dir)
  transaction((db) => {
    if (previous) {
      const result = db
        .prepare(`UPDATE runs SET metadata=?,updated_at=?,revision=revision+1
        WHERE id=? AND revision=? AND directory=?`)
        .run(metadata, updated, run, previous.revision, binding)
      need(result.changes === 1, 'Run changed during update. Refresh first.')
    } else {
      db.prepare(`INSERT INTO runs(id,home,name,directory,metadata,updated_at,launch_key,launch_request)
        VALUES(?,?,?,?,?,?,?,?)`).run(
        run,
        home,
        name,
        binding,
        metadata,
        updated,
        startRequest?.key ?? null,
        startRequest?.request ?? null,
      )
    }
    saveTasks(db, run, tasks, previous?.state.tasks ?? [])
    saveMessages(db, run, mail ?? [], previous?.state.mail ?? [])
  })
}
