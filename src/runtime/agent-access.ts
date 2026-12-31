import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import { paneOwners } from './agent-session/owners.ts'
import { runtimeDirectory } from './profile.ts'

// Use SQLite's shared and exclusive file locks across installations. This
// empty file never contains profile data or blocks the orchestration database.
// The process that launches the updater holds the exclusive lock so a
// Runtime restart cannot admit an agent before that command finishes.
export function acquireAgentAccess(mode: 'shared' | 'exclusive') {
  const db = new DatabaseSync(path.join(runtimeDirectory(['agents']), 'access.db'))
  const exclusive = mode === 'exclusive'
  try {
    db.exec(exclusive ? 'BEGIN EXCLUSIVE' : 'BEGIN; SELECT 1 FROM sqlite_schema')
    if (exclusive && paneOwners().length) throw Error('Resolve native reservations before agent maintenance')
    return () => db.close()
  } catch (error) {
    db.close()
    if ((error as { errcode?: number }).errcode === 5)
      throw Error(exclusive ? 'Runtime busy' : 'Agent maintenance in progress')
    throw error
  }
}
