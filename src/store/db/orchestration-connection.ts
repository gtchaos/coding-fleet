import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { need } from '../../governance/git.ts'
import { coreTables } from './schema/create-core-tables-sql.ts'
import { graphTables } from './schema/create-graph-tables-sql.ts'
import { runLifecycleWriteTransaction } from './lifecycle-transition.ts'
import { generateId } from './generated-id.ts'

export const databaseFile = () => path.join(os.homedir(), '.coding-fleet', 'orchestration.db')
const version = 1
const application = 0x464c4554

// Concurrent launches can race on a new profile. Publish a complete, closed
// database without replacing the winner or exposing an unversioned schema.
function initialize(file: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = file + '.' + generateId('init')
  fs.closeSync(fs.openSync(tmp, 'wx', 0o600))
  try {
    const db = new DatabaseSync(tmp)
    try {
      db.exec(coreTables + graphTables)
      db.exec('PRAGMA application_id=' + application + '; PRAGMA user_version=' + version + '; PRAGMA journal_mode=WAL')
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

function withDatabase<T>(mode: 'read' | 'write', fn: (db: DatabaseSync) => T): T {
  const file = databaseFile()
  if (mode === 'write' && !fs.existsSync(file)) initialize(file)
  const stat = fs.lstatSync(file, { throwIfNoEntry: false })
  need(
    stat?.isFile() && !(stat.mode & 0o077) && stat.uid === process.getuid?.(),
    'Missing or unsafe Fleet database. Check ' + file + ' and restore its private permissions (0600).',
  )
  const db = new DatabaseSync(file, { readOnly: mode === 'read', enableForeignKeyConstraints: true })
  try {
    db.exec('PRAGMA busy_timeout=10000; PRAGMA trusted_schema=OFF')
    return runLifecycleWriteTransaction(
      db,
      mode + '_run',
      () => {
        const { v, app } = db
          .prepare('SELECT user_version AS v, application_id AS app FROM pragma_user_version, pragma_application_id')
          .get()!
        need(
          v === version && app === application,
          'Unknown Fleet database version. Check the selected profile and Fleet version.',
        )
        return fn(db)
      },
      mode,
    )
  } finally {
    db.close()
  }
}

export function query<T>(fn: (db: DatabaseSync) => T): T | undefined {
  if (fs.existsSync(databaseFile())) return withDatabase('read', fn)
}

// Keep Git work, process startup and observers outside the global write lock.
export function transaction<T>(fn: (db: DatabaseSync) => T): T {
  return withDatabase('write', fn)
}
