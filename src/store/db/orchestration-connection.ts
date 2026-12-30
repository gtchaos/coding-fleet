import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { need } from '../../governance/git.ts'
import { activityTables } from './schema/create-activity-tables-sql.ts'
import { coreTables } from './schema/create-core-tables-sql.ts'
import {
  conversationTables,
  conversationVersion,
  replyIndex,
  turnIndex,
} from './schema/create-conversation-tables-sql.ts'
import { graphTables } from './schema/create-graph-tables-sql.ts'
import { runLifecycleWriteTransaction } from './lifecycle-transition.ts'
import { generateId } from './generated-id.ts'

export const databaseFile = () => path.join(os.homedir(), '.coding-fleet', 'orchestration.db')
const version = 2
const application = 0x464c4554

// Concurrent launches can race on a new profile. Publish a complete, closed
// database without replacing the winner or exposing an unversioned schema.
function initialize(file: string, chat: boolean) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = file + '.' + generateId('init')
  fs.closeSync(fs.openSync(tmp, 'wx', 0o600))
  try {
    const db = new DatabaseSync(tmp)
    try {
      db.exec(coreTables + graphTables + activityTables)
      db.exec('PRAGMA application_id=' + application + '; PRAGMA user_version=' + version)
      if (chat) db.exec(conversationTables)
      db.exec('PRAGMA journal_mode=WAL')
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
// A profile holds conversations from its first chat message on. That message
// creates the profile with their tables or adds them to an ordinary one in the
// same write. Until then there is no conversation to read or to change.
type Chat = 'first' | 'existing'
class NoConversations extends Error {
  constructor() {
    super('Unknown conversation')
  }
}
function withDatabase<T>(mode: 'read' | 'write', fn: (db: DatabaseSync) => T, chat?: Chat): T {
  const file = databaseFile()
  if (mode === 'write' && !fs.existsSync(file)) {
    if (chat === 'existing') throw new NoConversations()
    if (chat === 'first') {
      const orphaned = ['-wal', '-shm', '-journal'].some((suffix) =>
        fs.lstatSync(file + suffix, { throwIfNoEntry: false }),
      )
      need(!orphaned || fs.existsSync(file), 'Found orphaned Fleet database files. Check the selected profile.')
    }
    initialize(file, chat === 'first')
  }
  const stat = fs.lstatSync(file, { throwIfNoEntry: false })
  if (!stat?.isFile() || stat.mode & 0o077 || stat.uid !== process.getuid?.())
    throw Error('Missing or unsafe Fleet database. Check ' + file + ' and restore its private permissions (0600).')
  const previous = retained?.get(mode)
  if (previous && (previous.file !== file || previous.ino !== stat.ino || previous.dev !== stat.dev)) {
    previous.db.close()
    retained?.delete(mode)
  }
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
        const found = current(db, mode)
        // An ordinary initializer may have won the race for a new profile.
        if (chat && found !== conversationVersion) {
          if (chat === 'existing') throw new NoConversations()
          db.exec(conversationTables)
        }
        return fn(db)
      },
      mode,
    )
  } finally {
    if (!retained?.has(mode)) db.close()
  }
}

function read<T>(fn: (db: DatabaseSync) => T, chat?: Chat): T | undefined {
  if (!fs.existsSync(databaseFile())) return
  try {
    return withDatabase('read', fn, chat)
  } catch (error) {
    if (!(error instanceof Outdated)) throw error
    // A reader cannot change the file. Upgrade it once through a writer, then read.
    withDatabase('write', () => {})
    return withDatabase('read', fn, chat)
  }
}

export function query<T>(fn: (db: DatabaseSync) => T): T | undefined {
  return read(fn)
}

// A profile without conversations reads like one without a database.
export function chatQuery<T>(fn: (db: DatabaseSync) => T): T | undefined {
  try {
    return read(fn, 'existing')
  } catch (error) {
    if (!(error instanceof NoConversations)) throw error
  }
}

// Keep Git work, process startup and observers outside the global write lock.
export function transaction<T>(fn: (db: DatabaseSync) => T): T {
  return withDatabase('write', fn)
}

export function chatTransaction<T>(fn: (db: DatabaseSync) => T, first = false): T {
  return withDatabase('write', fn, first ? 'first' : 'existing')
}

class Outdated extends Error {}
// A version alone must not opt an ordinary database into the experiment,
// nor can the optional tables by themselves protect it from old writers.
function identity(db: DatabaseSync) {
  const { v, app, chat } = db
    .prepare(`SELECT user_version AS v, application_id AS app,
    (SELECT count(*) FROM sqlite_schema WHERE type='table' AND name IN
      ('conversations','conversation_items','conversation_attempts','conversation_results')) AS chat
    FROM pragma_user_version, pragma_application_id`)
    .get()!
  need(app === application, unknownVersion)
  if (v === conversationVersion) {
    need(
      chat === 4 &&
        db
          .prepare(`SELECT 1 FROM pragma_table_info('conversation_attempts') WHERE name='controller_pid'
      AND (SELECT count(*) FROM sqlite_schema WHERE type='index' AND sql IN (?,?))=2`)
          .get(replyIndex, turnIndex),
      unknownVersion,
    )
  } else need((v === version || v === 1) && chat === 0, unknownVersion)
  return v
}
const unknownVersion = 'Unknown Fleet database version. Check the selected profile and Fleet version.'

// Version 1 called a leader's turns `runs`, a review's attempt `run` and a task's extra attempt `runLimit`.
const renamed = (column: string, from: string, to: string) =>
  `json_remove(json_set(${column},'$.${to}',json(json_extract(${column},'$.${from}'))),'$.${from}')`
const fromVersion1 = `
UPDATE runs SET metadata=${renamed('metadata', 'leader.runs', 'leader.attempts')}
  WHERE json_type(metadata,'$.leader.runs') IS NOT NULL;
UPDATE runs SET metadata=json_set(metadata,'$.audits',json((
  SELECT json_group_array(json(CASE WHEN json_type(value,'$.run') IS NULL THEN value
    ELSE ${renamed('value', 'run', 'reviewAttempt')} END) ORDER BY key)
  FROM json_each(metadata,'$.audits'))))
  WHERE EXISTS(SELECT 1 FROM json_each(metadata,'$.audits') WHERE json_type(value,'$.run') IS NOT NULL);
UPDATE tasks SET data=${renamed('data', 'runLimit', 'attemptLimit')} WHERE json_type(data,'$.runLimit') IS NOT NULL;
PRAGMA user_version=2;
`
function current(db: DatabaseSync, mode: 'read' | 'write') {
  const found = identity(db)
  if (found !== 1) return found
  if (mode === 'read') throw new Outdated()
  db.exec(fromVersion1)
  return version
}

export function checkVersion(db: DatabaseSync) {
  need(identity(db) !== 1, unknownVersion)
}
