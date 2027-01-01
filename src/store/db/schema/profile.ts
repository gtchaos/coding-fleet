import type { DatabaseSync } from 'node:sqlite'
import { need } from '../../../governance/git.ts'
import { activityTables } from './create-activity-tables-sql.ts'
import { coreTables } from './create-core-tables-sql.ts'
import { conversationTables } from './create-conversation-tables-sql.ts'
import { graphTables } from './create-graph-tables-sql.ts'
import { catalogSQL, creationSQL, runSourcesSQL, catalogTables, creationTables } from './create-workspace-tables-sql.ts'

export const application = 0x464c4554
export const schemaVersion = 20
export const createTables =
  catalogSQL + creationSQL + coreTables + runSourcesSQL + graphTables + activityTables + conversationTables

// Check retained handles on every transaction, including after a restore.
export function checkVersion(db: DatabaseSync) {
  const row = db.prepare('SELECT user_version,application_id FROM pragma_user_version, pragma_application_id').get()
  need(
    row?.application_id === application && row.user_version === schemaVersion,
    `Unknown Fleet database version. Expected schema ${schemaVersion}. Use a fresh profile or open this one with its matching Fleet build.`,
  )
}

const required = [
  ...catalogTables,
  ...creationTables,
  'run_sources',
  'run_task_folders',
  'deleted_launches',
  'run_visits',
  'run_viewers',
  'thread_read_positions',
]
export function verifyCurrentLayout(db: DatabaseSync) {
  const row = db
    .prepare(`SELECT count(*) AS n FROM sqlite_schema
    WHERE type='table' AND name IN (${required.map(() => '?').join(',')})`)
    .get(...required)
  need(
    row?.n === required.length &&
      db.prepare('SELECT generation FROM catalog_state WHERE singleton=1').get()?.generation,
    'Unexpected Fleet schema for workspace catalog',
  )
  db.prepare('SELECT workspace_id,origin_root_id,task_folder FROM runs LIMIT 0')
  db.prepare('SELECT origin_root_id,remote_source FROM conversations JOIN conversation_items LIMIT 0')
}
