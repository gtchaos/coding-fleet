import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { need } from '../../governance/git.ts'
import { activityTables } from './schema/create-activity-tables-sql.ts'
import { coreTables } from './schema/create-core-tables-sql.ts'
import { conversationTables } from './schema/create-conversation-tables-sql.ts'
import { graphTables } from './schema/create-graph-tables-sql.ts'
import { runLifecycleWriteTransaction } from './lifecycle-transition.ts'
import { generateId } from './generated-id.ts'

export const databaseFile = () => path.join(os.homedir(), '.coding-fleet', 'orchestration.db')
export const schemaVersion = 10
const application = 0x464c4554

// Concurrent launches can race on a new profile. Publish a complete, closed
// database without replacing the winner or exposing an unversioned schema.
function initialize(file: string) {
  const orphaned = ['-wal', '-shm', '-journal'].some((suffix) => fs.lstatSync(file + suffix, { throwIfNoEntry: false }))
  need(!orphaned || fs.existsSync(file), 'Found orphaned Fleet database files. Move them aside with Fleet stopped.')
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = file + '.' + generateId('init')
  fs.closeSync(fs.openSync(tmp, 'wx', 0o600))
  try {
    const db = new DatabaseSync(tmp)
    try {
      db.exec(coreTables + graphTables + activityTables + conversationTables)
      db.exec(`PRAGMA application_id=${application}; PRAGMA user_version=${schemaVersion}; PRAGMA journal_mode=WAL`)
    } finally {
      db.close()
    }
    try {
      fs.linkSync(tmp, file)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  } finally {
    fs.unlinkSync(tmp)
  }
}

// Only the long-lived Runtime retains connections. Preserve read-only queries
// and reopen if a profile's database was replaced between calls.
let retained: Map<string, { file: string; ino: number; dev: number; db: DatabaseSync }> | undefined
export function retainConnections() {
  retained = new Map()
  return () => {
    if (retained) for (const entry of retained.values()) entry.db.close()
    retained = undefined
  }
}
function withDatabase<T>(mode: 'read' | 'write', fn: (db: DatabaseSync) => T): T {
  const file = databaseFile()
  if (mode === 'write' && !fs.existsSync(file)) initialize(file)
  const stat = fs.lstatSync(file, { throwIfNoEntry: false })
  if (!stat?.isFile() || stat.mode & 0o077 || stat.uid !== process.getuid?.())
    throw Error('Missing or unsafe Fleet database. Check ' + file + ' and restore its private permissions (0600).')
  const previous = retained?.get(mode)
  if (previous && (previous.file !== file || previous.ino !== stat.ino || previous.dev !== stat.dev)) {
    previous.db.close()
    retained?.delete(mode)
  }
  // Even a rolled-back writer can checkpoint an old WAL on close. Refuse
  // incompatible profiles read-only first, then recheck inside the edit.
  if (mode === 'write' && !retained?.has(mode)) withDatabase('read', () => {})
  const db =
    retained?.get(mode)?.db ?? new DatabaseSync(file, { readOnly: mode === 'read', enableForeignKeyConstraints: true })
  try {
    if (!retained?.has(mode)) {
      db.exec('PRAGMA busy_timeout=10000; PRAGMA trusted_schema=OFF')
      retained?.set(mode, { file, ino: stat.ino, dev: stat.dev, db })
    }
    return runLifecycleWriteTransaction(
      db,
      mode + '_run',
      () => {
        checkVersion(db)
        return fn(db)
      },
      mode,
    )
  } finally {
    if (!retained?.has(mode)) db.close()
  }
}

export function query<T>(fn: (db: DatabaseSync) => T): T | undefined {
  if (!fs.existsSync(databaseFile())) return
  return withDatabase('read', fn)
}

// Keep Git work, process startup and observers outside the global write lock.
export function transaction<T>(fn: (db: DatabaseSync) => T): T {
  return withDatabase('write', fn)
}

export function checkVersion(db: DatabaseSync) {
  const { v, app } = db
    .prepare('SELECT user_version AS v, application_id AS app FROM pragma_user_version, pragma_application_id')
    .get()!
  need(
    app === application && v === schemaVersion,
    `Unknown Fleet database version. Expected schema ${schemaVersion}. Open this profile with its matching Fleet version.`,
  )
}
