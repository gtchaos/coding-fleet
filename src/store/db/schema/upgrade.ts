import { spawnSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { need } from '../../../governance/git.ts'
import { runLifecycleWriteTransaction } from '../lifecycle-transition.ts'
import { version14 } from './014-remote-source.ts'
import { version15 } from './015-native-attachments.ts'
import { version16 } from './016-workspaces.ts'
import { version17 } from './017-creations.ts'
import { version18 } from './018-run-sources.ts'
import { version19, runDirectorySQL } from './019-run-directories.ts'

export const application = 0x464c4554
export const minimumVersion = 13
export const createTables = version19.source + runDirectorySQL

// Keep each source definition until the corresponding step is retired.
// A fresh profile executes only the current definition.
export interface Upgrade {
  version: number
  rebuild?: true | 'parents'
  source: string
  apply(db: DatabaseSync): void
  verify?(db: DatabaseSync): void
}
export interface Schema {
  current: string
  steps: readonly Upgrade[]
}
const profile: Schema = {
  current: createTables,
  steps: [version14, version15, version16, version17, version18, version19],
}
export const schemaVersion = minimumVersion + profile.steps.length

// Known builds for readers of profiles that predate in-place upgrades.
const previous = [
  '',
  '7869b81',
  '7774774',
  'f871d0a',
  '5a6fd05',
  '30dc056',
  '4b247d9',
  '55c169a',
  'a8dfae3',
  '9acec2d',
  'f9f4786',
  'e87f46b',
  '13d98ef',
]

function version(db: DatabaseSync, expected: number, minimum: number) {
  const { v, app } = db
    .prepare('SELECT user_version AS v, application_id AS app FROM pragma_user_version, pragma_application_id')
    .get()!
  if (app !== application || typeof v !== 'number' || v < minimum || v > expected) {
    const build = app === application && typeof v === 'number' && previous[v]
    const help = build
      ? 'Open schema ' + v + ' with Fleet build ' + build + '.'
      : 'Open this profile with its matching Fleet version.'
    throw Error(`Unknown Fleet database version. Expected schema ${expected}. ${help}`)
  }
  return v
}

// Retained connections and snapshots never migrate. Check every transaction.
export function checkVersion(db: DatabaseSync) {
  version(db, schemaVersion, schemaVersion)
}

export function verifyCurrentLayout(db: DatabaseSync, schema: Schema = profile) {
  schema.steps.at(-1)?.verify?.(db)
}

function checkLayout(db: DatabaseSync, sql: string) {
  const reference = new DatabaseSync(':memory:')
  try {
    reference.exec(sql)
    const lookup = db.prepare('SELECT sql FROM sqlite_schema WHERE type=? AND name=?')
    // Optional tables may be created lazily. Compare the complete definition
    // of every required table and index, including constraints and predicates.
    for (const row of reference
      .prepare("SELECT type,name,sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'")
      .all()) {
      const actual = lookup.get(row.type, row.name)?.sql
      need(typeof actual === 'string' && actual === row.sql, 'Unexpected Fleet schema for ' + row.name)
    }
  } finally {
    reference.close()
  }
}

// A rebuild cannot coexist with an older writer. The read-only handle
// provides a positive check that the OS inventory includes this database.
function requireIdle(reader: DatabaseSync) {
  const file = reader.prepare('PRAGMA database_list').get()?.file
  need(typeof file === 'string' && file, 'Missing Store location')
  const result = spawnSync('lsof', ['-nP', '-t', '--', file], { encoding: 'utf8', timeout: 10000 })
  const owners = new Set(result.stdout?.trim().split(/\s+/))
  need(
    result.status === 0 && owners.delete(String(process.pid)),
    'Cannot verify open Fleet database handles. Check lsof and retry.',
  )
  need(
    owners.size === 0,
    'Close Fleet processes ' + [...owners].join(', ') + ' before rebuilding the database. Retry on next open.',
  )
}

// Probe with a read-only connection before opening a writer. Even closing
// an unused writable connection can checkpoint an unsupported profile's WAL.
export function upgradeOnOpen(reader: DatabaseSync, openWriter: () => DatabaseSync, schema: Schema = profile) {
  if (!schema.steps.length) return
  const latest = minimumVersion + schema.steps.length
  function pending(db: DatabaseSync) {
    const stored = version(db, latest, minimumVersion)
    if (stored === latest) {
      verifyCurrentLayout(db, schema)
      return []
    }
    const steps = schema.steps.slice(stored - minimumVersion)
    for (const [index, step] of steps.entries())
      need(step.version === stored + index + 1, 'Missing Fleet schema upgrade')
    checkLayout(db, steps[0].source)
    return steps
  }
  const plan = runLifecycleWriteTransaction(reader, 'inspect_version', () => pending(reader), 'read')
  if (!plan.length) return
  if (plan.some((step) => step.rebuild)) requireIdle(reader)
  const db = openWriter()
  try {
    // Dropping a parent table would cascade deletes even with deferred keys.
    // This private writer is closed after the rebuild. Check all references
    // before committing the version, including optional tables.
    const replaceParents = plan.some((step) => step.rebuild === 'parents')
    if (replaceParents) db.exec('PRAGMA foreign_keys=OFF')
    runLifecycleWriteTransaction(db, 'upgrade_profile', () => {
      const steps = pending(db)
      if (!steps.length) return
      if (steps.some((step) => step.rebuild === 'parents'))
        need(
          replaceParents && db.prepare('PRAGMA foreign_keys').get()?.foreign_keys === 0,
          'Retry the Fleet database rebuild',
        )
      for (const step of steps) step.apply(db)
      checkLayout(db, schema.current)
      verifyCurrentLayout(db, schema)
      need(!db.prepare('PRAGMA foreign_key_check').get(), 'Invalid Fleet foreign keys after upgrade')
      db.exec('PRAGMA user_version=' + latest)
    })
  } finally {
    db.close()
  }
}
