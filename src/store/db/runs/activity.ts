import type { DatabaseSync } from 'node:sqlite'
import { need } from '../../../governance/git.ts'
import { query, transaction } from '../orchestration-connection.ts'
import { activityTables } from '../schema/create-activity-tables-sql.ts'
import { runIdentity, snapshot } from './run-store.ts'

// A profile created before activity tracking gets the additive tables on
// its first dashboard write. Polling and notification checks stay read-only.
function installed(db: DatabaseSync) {
  return db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='run_visits'").get()
}
export function updateActivity<T>(dir: string, write: (db: DatabaseSync, run: string) => T) {
  return transaction((db) => {
    const { id } = runIdentity(db, dir)
    if (!installed(db)) db.exec(activityTables)
    return write(db, id)
  })
}
export function readActivity<T>(dir: string, read: (db: DatabaseSync, run: string) => T) {
  return query((db) => (installed(db) ? read(db, runIdentity(db, dir).id) : undefined))
}

// A second window can move one cursor while the Run itself is unchanged.
// Return these small rows alongside the cached conversation version.
export function changedRun(dir: string, known?: string) {
  const result = query((db) => {
    const { id, version } = runIdentity(db, dir)
    const positions = installed(db)
      ? db
          .prepare(`SELECT p.from_handle, m.id FROM thread_read_positions p
      JOIN messages m ON m.sequence=p.sequence WHERE p.run_id=?`)
          .all(id)
          .map((r) => [String(r.from_handle), String(r.id)] as const)
      : []
    return { version, positions, state: version === known ? undefined : snapshot(db, dir, 'all').state }
  })
  need(result, 'Unknown Run')
  return result
}

export function markRead(dir: string, sender: string, message: string) {
  return updateActivity(dir, (db, run) => {
    const row = db
      .prepare(`SELECT sequence FROM messages WHERE run_id=? AND id=? AND from_handle=?
      AND to_handle='user' AND type='message'`)
      .get(run, message, sender)
    need(row, 'Not a user message in this conversation')
    // A delayed window must never move a newer read position backwards.
    db.prepare(`INSERT INTO thread_read_positions(run_id,from_handle,sequence) VALUES(?,?,?)
      ON CONFLICT(run_id,from_handle) DO UPDATE SET sequence=excluded.sequence
      WHERE excluded.sequence > thread_read_positions.sequence`).run(run, sender, row.sequence)
  })
}
