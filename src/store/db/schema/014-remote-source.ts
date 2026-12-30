import type { DatabaseSync } from 'node:sqlite'
import { need } from '../../../governance/git.ts'
import { activityTables } from './create-activity-tables-sql.ts'
import { coreTables } from './create-core-tables-sql.ts'
import { conversationTables } from './create-conversation-tables-sql.ts'
import { graphTables } from './create-graph-tables-sql.ts'

export const remoteColumn = 'remote_source TEXT CHECK(remote_source IS NULL OR json_valid(remote_source))'

// Retire when v14 is the minimum supported schema. NULL carries no authority.
export const version14 = {
  version: 14,
  source: coreTables + graphTables + activityTables + conversationTables(),
  apply(db: DatabaseSync) {
    if (db.prepare("SELECT 1 FROM pragma_table_info('conversation_items') WHERE name='remote_source'").get()) return
    db.exec('ALTER TABLE conversation_items ADD COLUMN ' + remoteColumn)
  },
  verify(db: DatabaseSync) {
    const sql = db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='conversation_items'").get()?.sql
    need(typeof sql === 'string' && sql.includes(remoteColumn), 'Unexpected Fleet schema for conversation_items')
  },
}
