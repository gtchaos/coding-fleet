import * as optional from './schema/optional.ts'
import { activityTables } from './schema/create-activity-tables-sql.ts'
import { activeTurn } from './schema/create-conversation-tables-sql.ts'
import fs from 'node:fs'
import path from 'node:path'
import { backup, DatabaseSync } from 'node:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { need } from '../../governance/git.ts'
import { databaseFile, query, checkVersion, transaction } from './orchestration-connection.ts'
import { directory } from './runs/home.ts'
import { acquire } from '../lock.ts'
import { runLifecycleWriteTransaction } from './lifecycle-transition.ts'
import { alive } from '../../agents/agents.ts'

const root = () => path.join(path.dirname(databaseFile()), 'backups')
const pattern = /^(auto|manual|safety)-\d{13}-[0-9a-f]{8}$/
function checkPrivate(file: string, folder = false) {
  const stat = fs.lstatSync(file)
  need(
    (folder ? stat.isDirectory() : stat.isFile()) && stat.uid === process.getuid?.() && !(stat.mode & 0o077),
    'Unsafe Fleet backup permissions',
  )
  return stat
}
export function backups() {
  if (!fs.existsSync(root())) return []
  checkPrivate(root(), true)
  return fs
    .readdirSync(root())
    .filter((id) => pattern.test(id))
    .flatMap((id) => {
      const dir = path.join(root(), id)
      const file = path.join(dir, 'orchestration.db')
      const manifest = path.join(dir, 'manifest.json')
      try {
        checkPrivate(dir, true)
        checkPrivate(manifest)
        const { historyOnly, sha256 } = JSON.parse(fs.readFileSync(manifest, 'utf8'))
        if (typeof historyOnly !== 'boolean' || !/^[0-9a-f]{64}$/.test(sha256)) return []
        return [
          {
            id,
            file,
            historyOnly,
            bytes: checkPrivate(file).size,
            created: new Date(Number(id.split('-')[1])).toISOString(),
          },
        ]
      } catch {
        // An incomplete generation must not block recovery from another snapshot.
        return []
      }
    })
    .sort((a, b) => b.created.localeCompare(a.created))
}
function verify(db: DatabaseSync) {
  db.exec('PRAGMA trusted_schema=OFF')
  checkVersion(db)
  for (const name of [
    'runs',
    'tasks',
    'messages',
    'deliveries',
    'mutation_receipts',
    'task_claims',
    'worker_dispatches',
    'task_dependencies',
  ])
    need(table(db, name), 'Incomplete Fleet snapshot')
  need(
    db.prepare('PRAGMA integrity_check').get()?.integrity_check === 'ok' &&
      !db.prepare('PRAGMA foreign_key_check').get(),
    'Invalid Fleet snapshot',
  )
}
async function digest(file: string) {
  const hash = createHash('sha256')
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}
export function openSnapshot(file: string) {
  need(fs.lstatSync(file).isFile(), 'Choose a Fleet SQLite snapshot')
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    verify(db)
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

const day = 86400000
export async function snapshot(kind: 'auto' | 'manual' | 'safety') {
  need(
    query(() => true),
    'No Fleet database yet',
  )
  fs.mkdirSync(root(), { recursive: true, mode: 0o700 })
  checkPrivate(root(), true)
  const release = acquire(root(), 'saving', false)
  need(release, 'A backup is already in progress. Retry shortly.')
  let temp
  try {
    if (kind === 'auto' && !due()) return
    const id = kind + '-' + Date.now() + '-' + randomUUID().slice(0, 8)
    temp = fs.mkdtempSync(path.join(root(), '.saving-'))
    const file = path.join(temp, 'orchestration.db')
    const db = new DatabaseSync(databaseFile(), { readOnly: true })
    try {
      await backup(db, file, { rate: 128 })
    } finally {
      db.close()
    }
    fs.chmodSync(file, 0o600)
    let historyOnly = false
    let schemaVersion
    const copy = new DatabaseSync(file)
    try {
      copy.exec('PRAGMA journal_mode=DELETE')
      verify(copy)
      schemaVersion = copy.prepare('PRAGMA user_version').get()!.user_version
      try {
        checkSettled(copy)
      } catch (error) {
        if (kind === 'safety') throw error
        historyOnly = true
      }
    } finally {
      copy.close()
    }
    fs.writeFileSync(
      path.join(temp, 'manifest.json'),
      JSON.stringify({
        profile: directory(path.dirname(root())),
        schemaVersion,
        historyOnly,
        sha256: await digest(file),
      }),
      { mode: 0o600 },
    )
    fs.renameSync(temp, path.join(root(), id))
    temp = undefined
    if (kind === 'auto') {
      const generations = backups().filter((b) => b.id.startsWith('auto-'))
      const keep = generations.slice(0, 7)
      const lastRestorable = generations.find((b) => !b.historyOnly)
      if (lastRestorable && !keep.includes(lastRestorable)) keep[6] = lastRestorable
      for (const old of generations) {
        if (keep.includes(old)) continue
        const folder = path.dirname(old.file)
        if (fs.readdirSync(folder).length !== 2) continue
        fs.unlinkSync(old.file)
        fs.unlinkSync(path.join(folder, 'manifest.json'))
        fs.rmdirSync(folder)
      }
    }
    return { id, file: path.join(root(), id, 'orchestration.db'), historyOnly }
  } finally {
    release()
    if (temp) fs.rmSync(temp, { recursive: true, force: true })
  }
}
function due() {
  const last = backups().find((b) => b.id.startsWith('auto-'))
  if (!last || Date.now() - Date.parse(last.created) >= day) return true
  // A snapshot taken during a turn is useful for reading. Add a restorable one when work settles.
  if (last.historyOnly) {
    try {
      query(checkSettled)
      return true
    } catch {
      return false
    }
  }
  return false
}
let nextCheck = 0
let lastError = ''
export function automaticBackup() {
  if (Date.now() < nextCheck || !fs.existsSync(databaseFile())) return
  nextCheck = Date.now() + 60000
  void snapshot('auto').then(
    () => {
      lastError = ''
    },
    (e) => {
      lastError = String(e)
    },
  )
}
export function backupStatus() {
  const list = backups()
  return {
    backups: list.length,
    lastBackup: list[0]?.created,
    automatic: 'daily',
    keep: 7,
    error: lastError || undefined,
  }
}
export function table(db: DatabaseSync, name: string, schema = 'main') {
  return db.prepare('SELECT sql FROM ' + schema + ".sqlite_schema WHERE type='table' AND name=?").get(name)?.sql
}
function checkSettled(db: DatabaseSync) {
  for (const row of db.prepare('SELECT id FROM runs').all()) idle(db, String(row.id), 'main', false)
  checkChatIdle(db, 'main')
}

// A snapshot is a recovery point only when no chat turn is active anywhere.
// Deleting one Run needs less: no active turn may be reading that Run.
export function checkChatIdle(db: DatabaseSync, schema: 'main' | 'saved', run?: string) {
  if (!table(db, 'conversation_attempts', schema)) return
  const reads = `EXISTS (SELECT 1 FROM ${schema}.conversation_items i
    LEFT JOIN ${schema}.conversation_results x ON x.item_id=i.id
    LEFT JOIN ${schema}.messages m ON m.id=i.message_id
    WHERE i.id=a.input_id AND ? IN (x.run_id,m.run_id))`
  const busy = db
    .prepare(`SELECT 1 FROM ${schema}.conversation_attempts a WHERE ${activeTurn} AND (? IS NULL OR ${reads})`)
    .get(run ?? null, run ?? null)
  need(!busy, 'Finish or abandon active chat turns first')
}

// Phase 0: restore only into an explicitly provisioned, empty staging profile.
// Never let an older snapshot rewind receipts, revive a Run or resume a session.
function stageConversations(db: DatabaseSync) {
  if (!table(db, 'conversations') && !table(db, 'conversations', 'saved')) return []
  const names = ['conversations', 'conversation_items', 'conversation_attempts', 'conversation_results']
  for (const name of names) {
    const schema = table(db, name)
    need(schema && schema === table(db, name, 'saved'), 'Restore requires matching conversation schemas')
    need(!db.prepare('SELECT 1 FROM main.' + name).get(), 'Restore requires empty conversation storage')
  }
  checkChatIdle(db, 'saved')
  const indexes = (schema: string) =>
    db
      .prepare(
        `SELECT name,sql FROM ${schema}.sqlite_schema WHERE type='index' AND tbl_name IN (?,?,?,?) ORDER BY name`,
      )
      .all(...names)
  need(isDeepStrictEqual(indexes('main'), indexes('saved')), 'Conversation indexes changed')
  for (const schema of ['main', 'saved']) {
    need(
      !db.prepare(`SELECT 1 FROM ${schema}.sqlite_schema WHERE type='trigger'`).get(),
      'Unexpected trigger in conversation staging',
    )
    need(!db.prepare('SELECT 1 FROM ' + schema + '.runs').get(), 'Linked work requires offline reconciliation')
  }
  return names
}
export function idle(db: DatabaseSync, id: string, schema = 'main', checkViewers = true) {
  const row = db.prepare('SELECT metadata FROM ' + schema + '.runs WHERE id=?').get(id)
  need(row, 'Unknown Run')
  const state = JSON.parse(String(row.metadata))
  const leader = state.leader
  need(
    !state.follow || ['failed', 'exhausted', 'closed', 'merged'].includes(state.follow.phase),
    'Stop PR monitoring first',
  )
  need(
    !leader?.gate &&
      leader?.state !== 'running' &&
      !leader?.attempts?.at(-1)?.live &&
      state.audits?.at(-1)?.state !== 'running',
    'Finish active work and decisions first',
  )
  need(
    !db
      .prepare(
        'SELECT 1 FROM ' +
          schema +
          '.tasks t LEFT JOIN ' +
          schema +
          ".task_claims c ON t.id=c.task_id WHERE t.run_id=? AND (c.id IS NOT NULL OR t.status='running' OR json_extract(t.data,'$.gate') IS NOT NULL OR json_extract(t.data,'$.checking') IS NOT NULL)",
      )
      .get(id),
    'Finish workers and decisions first',
  )
  need(
    leader?.state !== 'idle' ||
      !db
        .prepare(
          'SELECT 1 FROM ' +
            schema +
            ".deliveries WHERE run_id=? AND mailbox_handle='leader' AND status='outstanding' AND phase='queued'",
        )
        .get(id),
    'Let the leader take its events first',
  )
  if (checkViewers && schema === 'main' && table(db, 'run_viewers')) {
    for (const v of db.prepare('SELECT pid,opened_at FROM run_viewers WHERE run_id=?').all(id))
      need(!alive(Number(v.pid), new Date(Number(v.opened_at)).toISOString()), 'Close the active dashboard first')
  }
}
export function maintenance() {
  need(
    query(() => true),
    'No Fleet database yet',
  )
  const db = new DatabaseSync(databaseFile())
  db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=5000')
  return db
}

// Never discard the identity of a request that a disconnected client can still retry.
export function rememberRemoved(db: DatabaseSync, id?: string) {
  db.exec(optional.deletedTable)
  db.exec(optional.discardedRequests)
  db.exec(optional.retiredRevisions)
  db.prepare(`INSERT OR IGNORE INTO deleted_launches SELECT home,launch_key FROM runs
    WHERE launch_key IS NOT NULL AND (? IS NULL OR id=?)`).run(id ?? null, id ?? null)
  db.prepare(`INSERT OR IGNORE INTO discarded_requests SELECT r.caller_fingerprint,r.request_id
    FROM mutation_receipts r JOIN messages m ON m.id=r.message_id WHERE ? IS NULL OR m.run_id=?`).run(
    id ?? null,
    id ?? null,
  )
  db.exec(`INSERT OR IGNORE INTO retired_revisions SELECT max(revision) FROM runs HAVING count(*)>0;
    DELETE FROM retired_revisions WHERE revision < (SELECT max(revision) FROM retired_revisions)`)
}

// Keep the database inode and WAL. Replacing the file would leave attached clients writing to a detached database.
export async function restore(id: string, signal: AbortSignal) {
  const item = backups().find((b) => b.id === id)
  need(item, 'Choose a local backup ID from fleet storage backups')
  const manifest = JSON.parse(fs.readFileSync(path.join(path.dirname(item.file), 'manifest.json'), 'utf8'))
  need(
    manifest.profile === directory(path.dirname(root())) && manifest.sha256 === (await digest(item.file)),
    'Invalid or foreign backup. Use storage import for portable history.',
  )
  need(!manifest.historyOnly, 'This snapshot contains active work. Use fleet storage import with its file path.')
  const source = openSnapshot(item.file)
  try {
    if (manifest.schemaVersion !== undefined || table(source, 'conversations'))
      need(
        manifest.schemaVersion === source.prepare('PRAGMA user_version').get()!.user_version,
        'Backup schema version changed',
      )
    if (table(source, 'conversations'))
      need(fs.existsSync(databaseFile()), 'Restore requires matching conversation schemas')
    checkSettled(source)
  } finally {
    source.close()
  }
  if (!fs.existsSync(databaseFile())) {
    need(
      !fs.existsSync(databaseFile() + '-wal') && !fs.existsSync(databaseFile() + '-shm'),
      'Move orphaned WAL and SHM files aside with Fleet stopped',
    )
    transaction(() => {})
  }
  const db = maintenance()
  try {
    const version = () => db.prepare('PRAGMA data_version').get()!.data_version
    const before = version()
    const safety = await snapshot('safety')
    db.prepare('ATTACH DATABASE ? AS saved').run(item.file)
    signal.throwIfAborted()
    return runLifecycleWriteTransaction(db, 'restore', () => {
      need(before === version(), 'Profile changed during backup. Retry when idle.')
      for (const schema of ['main', 'saved']) {
        for (const row of db.prepare('SELECT id FROM ' + schema + '.runs').all()) idle(db, String(row.id), schema)
      }
      const chat = stageConversations(db)
      const names = [
        'runs',
        'messages',
        'deliveries',
        'mutation_receipts',
        'tasks',
        'task_dependencies',
        'worker_dispatches',
        'task_claims',
        'run_visits',
        'run_viewers',
        'thread_read_positions',
        'user_settings',
        'notification_channels',
        'notification_contacts',
        'notification_credentials',
        'notification_history',
        'archived_runs',
        'saved_chats',
        'saved_messages',
        'deleted_launches',
        'discarded_requests',
        'retired_revisions',
        ...chat,
      ]
      const merge = new Set(['deleted_launches', 'discarded_requests', 'retired_revisions'])
      for (const schema of ['main', 'saved']) {
        for (const row of db
          .prepare('SELECT name FROM ' + schema + ".sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'")
          .all()) {
          const name = String(row.name)
          need(names.includes(name), 'Unknown profile table. Restore with the matching version.')
          if (chat.length && !chat.includes(name) && !merge.has(name))
            need(
              !db.prepare(`SELECT 1 FROM ${schema}.${name}`).get(),
              'Conversation staging requires a text-only profile',
            )
        }
      }
      db.exec('PRAGMA defer_foreign_keys=ON')
      if (!table(db, 'run_visits')) db.exec(activityTables)
      for (const sql of Object.values(optional)) db.exec(sql)
      rememberRemoved(db)
      for (const name of names.slice().reverse()) if (!merge.has(name)) db.exec('DELETE FROM main.' + name)
      for (const name of names) {
        if (!table(db, name, 'saved') || name === 'run_viewers') continue
        db.exec(
          (merge.has(name) ? 'INSERT OR IGNORE' : 'INSERT') + ' INTO main.' + name + ' SELECT * FROM saved.' + name,
        )
      }
      if (chat.length) {
        // Keep the original route for receipt matching, never its native session.
        db.exec(`UPDATE conversations SET paused=1,session=NULL;
          INSERT INTO main.sqlite_sequence(name,seq)
            SELECT name,seq FROM saved.sqlite_sequence WHERE name='conversation_items'
            AND NOT EXISTS (SELECT 1 FROM main.sqlite_sequence WHERE name='conversation_items');
          UPDATE main.sqlite_sequence SET seq=max(seq,coalesce((SELECT seq FROM saved.sqlite_sequence
            WHERE name='conversation_items'),0)) WHERE name='conversation_items'`)
        need(!db.prepare('PRAGMA main.foreign_key_check').get(), 'Invalid restored conversation references')
      }
      db.exec(`DELETE FROM deleted_launches WHERE (home,launch_key) IN (SELECT home,launch_key FROM runs WHERE launch_key IS NOT NULL);
        DELETE FROM discarded_requests WHERE (caller_fingerprint,request_id) IN (SELECT caller_fingerprint,request_id FROM mutation_receipts)`)
      db.exec('UPDATE runs SET revision=max(revision,coalesce((SELECT max(revision) FROM retired_revisions),0))+1')
      // Staging has no previous conversation history to roll back to. Failed
      // imports roll back here; discard a successful rehearsal offline, never
      // erase newly restored receipts by applying the empty safety snapshot.
      if (chat.length) return { restored: id, staged: true }
      return { restored: id, safety: safety?.id }
    })
  } finally {
    db.close()
  }
}
