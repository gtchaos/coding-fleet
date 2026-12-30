import { archivedTable, savedTables } from './db/schema/optional.ts'
import fs from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import { need } from '../governance/git.ts'
import type { Fields } from '../types.ts'
import {
  backupStatus,
  backups,
  idle,
  maintenance,
  openSnapshot,
  rememberRemoved,
  restore,
  snapshot,
  checkChatIdle,
  table,
} from './db/backups.ts'
import { databaseFile, query, transaction } from './db/orchestration-connection.ts'
import { runIdentity } from './db/runs/run-store.ts'
import { directory } from './db/runs/home.ts'
import { selectRuns } from './store.ts'
import type { workspace } from './workspace.ts'
import { withWriteSlot } from './lock.ts'

type Workspace = ReturnType<typeof workspace>
const project = (ws: Workspace) => JSON.stringify([ws.root, directory(ws.root)])
// A foreign database is a source of text only. Never import permissions, paths, launch keys or sessions.
function importChats(ws: Workspace, file: string) {
  const source = openSnapshot(file)
  const key = project(ws)
  try {
    return transaction((db) => {
      db.exec(savedTables)
      const add = db.prepare('INSERT OR IGNORE INTO saved_chats VALUES(?,?,?,?,?)')
      const message = db.prepare('INSERT OR IGNORE INTO saved_messages VALUES(?,?,?,?,?,?,?)')
      let chats = 0,
        messages = 0
      const rows = source.prepare(`SELECT sequence,from_handle,to_handle,body,created_at FROM messages
        WHERE run_id=? AND type IN ('message','objective') AND (from_handle='user' OR to_handle='user') ORDER BY sequence`)
      for (const run of source
        .prepare("SELECT id,name,coalesce(json_extract(metadata,'$.title'),name) AS title,updated_at FROM runs")
        .iterate()) {
        need(/^run_[0-9a-f]{24}$/.test(String(run.id)), 'Invalid conversation ID')
        const id = 'saved_' + String(run.id).slice(4)
        chats += Number(add.run(key, id, run.name, run.title, run.updated_at).changes)
        for (const m of rows.iterate(run.id))
          messages += Number(message.run(key, id, m.sequence, m.from_handle, m.to_handle, m.body, m.created_at).changes)
      }
      return { chats, messages, readOnly: true }
    })
  } finally {
    source.close()
  }
}
function saved(ws: Workspace, id?: string) {
  return (
    query((db) => {
      if (!table(db, 'saved_chats')) return []
      const key = project(ws)
      if (id) {
        need(db.prepare('SELECT 1 FROM saved_chats WHERE project=? AND id=?').get(key, id), 'Unknown imported chat')
        return db
          .prepare('SELECT sender,recipient,body,created FROM saved_messages WHERE project=? AND chat=? ORDER BY seq')
          .all(key, id)
      }
      return db.prepare('SELECT id,name,title,updated FROM saved_chats WHERE project=? ORDER BY updated DESC').all(key)
    }) ?? []
  )
}

function archived(ws: Workspace) {
  const runs = selectRuns(ws)
  return (
    query((db) => {
      if (!table(db, 'archived_runs')) return []
      const lookup = db.prepare('SELECT archived_at FROM archived_runs WHERE run_id=?')
      return runs.list.flatMap((name) => {
        const { id } = runIdentity(db, runs.runDir(name))
        const entry = lookup.get(id)
        return entry ? [{ name, id, archived: entry.archived_at }] : []
      })
    }) ?? []
  )
}
function remove(db: DatabaseSync, id: string) {
  need(
    table(db, 'archived_runs') && db.prepare('SELECT 1 FROM archived_runs WHERE run_id=?').get(id),
    'Archive this conversation before deleting it',
  )
  idle(db, id)
  checkChatIdle(db, 'main', id)
  rememberRemoved(db, id)
  for (const name of ['archived_runs', 'run_visits', 'run_viewers', 'thread_read_positions', 'deliveries']) {
    if (table(db, name)) db.prepare('DELETE FROM ' + name + ' WHERE run_id=?').run(id)
  }
  db.prepare('DELETE FROM mutation_receipts WHERE message_id IN (SELECT id FROM messages WHERE run_id=?)').run(id)
  db.prepare('DELETE FROM messages WHERE run_id=?').run(id)
  for (const name of ['worker_dispatches', 'task_dependencies'])
    db.prepare('DELETE FROM ' + name + ' WHERE task_id IN (SELECT id FROM tasks WHERE run_id=?)').run(id)
  db.prepare('DELETE FROM tasks WHERE run_id=?').run(id)
  db.prepare('DELETE FROM runs WHERE id=?').run(id)
}

async function change(ws: Workspace, action: string, name: string, signal: AbortSignal) {
  const runs = selectRuns(ws)
  need(runs.list.includes(name), 'Choose a conversation name in this workspace')
  const dir = runs.runDir(name)
  const initial = query((db) => runIdentity(db, dir))!
  if (action === 'delete')
    query((db) => {
      need(
        table(db, 'archived_runs') && db.prepare('SELECT 1 FROM archived_runs WHERE run_id=?').get(initial.id),
        'Archive this conversation before deleting it',
      )
      idle(db, initial.id)
    })
  const safety = action === 'delete' ? await snapshot('safety') : undefined
  return withWriteSlot(
    dir,
    () =>
      transaction((db) => {
        const { id, version } = runIdentity(db, dir)
        need(initial.version === version, 'Conversation changed. Refresh first.')
        if (action === 'delete') remove(db, id)
        else {
          db.exec(archivedTable)
          if (action === 'archive') {
            idle(db, id)
            db.prepare("INSERT OR IGNORE INTO archived_runs VALUES(?,datetime('now'))").run(id)
          } else db.prepare('DELETE FROM archived_runs WHERE run_id=?').run(id)
        }
        return { action, name, safety: safety?.id }
      }),
    signal,
  )
}

function stats(db: DatabaseSync) {
  return {
    runs: db.prepare('SELECT count(*) AS n FROM runs').get()!.n,
    messages: db.prepare('SELECT count(*) AS n FROM messages').get()!.n,
    reusableBytes:
      Number(db.prepare('PRAGMA freelist_count').get()!.freelist_count) *
      Number(db.prepare('PRAGMA page_size').get()!.page_size),
  }
}
function cleanHistory(apply: boolean) {
  const cutoff = Date.now() - 30 * 86400000
  const clean = (db: DatabaseSync) => {
    if (!table(db, 'notification_history')) return 0
    const where = " FROM notification_history WHERE time<? AND outcome!='unconfirmed'"
    return apply
      ? db.prepare('DELETE' + where).run(cutoff).changes
      : db.prepare('SELECT count(*) AS n' + where).get(cutoff)!.n
  }
  return { apply, notifications: (apply ? transaction(clean) : query(clean)) ?? 0 }
}
export async function storage(ws: Workspace, args: Fields, signal: AbortSignal) {
  const { action = 'status', target, confirm } = args
  if (['restore', 'delete'].includes(action)) need(confirm === true, 'Review the target and add --confirm')
  signal.throwIfAborted()
  switch (action) {
    case 'status':
      return {
        file: databaseFile(),
        bytes: fs.statSync(databaseFile(), { throwIfNoEntry: false })?.size ?? 0,
        ...(query(stats) ?? { runs: 0, messages: 0, reusableBytes: 0 }),
        ...backupStatus(),
      }
    case 'backup':
      return snapshot('manual', signal)
    case 'backups':
      return backups()
    case 'restore':
      return restore(target, signal)
    case 'archived':
      return archived(ws)
    case 'archive':
    case 'unarchive':
    case 'delete':
      if (action === 'delete' && target?.startsWith('saved_')) {
        const safety = await snapshot('safety')
        signal.throwIfAborted()
        return transaction((db) => {
          need(
            table(db, 'saved_chats') &&
              db.prepare('DELETE FROM saved_chats WHERE project=? AND id=?').run(project(ws), target).changes,
            'Unknown imported chat',
          )
          return { action, id: target, safety: safety?.id }
        })
      }
      return change(ws, action, target, signal)
    case 'import':
      return importChats(ws, target)
    case 'imported':
      return saved(ws)
    case 'read':
      return saved(ws, target)
    case 'clean':
      return cleanHistory(confirm === true)
    case 'compact': {
      const db = maintenance()
      try {
        const before = stats(db)
        db.exec('VACUUM')
        db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
        return { before, after: stats(db) }
      } finally {
        db.close()
      }
    }
    default:
      throw Error('Unknown storage action')
  }
}
