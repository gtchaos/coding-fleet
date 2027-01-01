import type { DatabaseSync } from 'node:sqlite'
import { need } from '../../../governance/git.ts'
import { version18, runSourcesSQL } from './018-run-sources.ts'

// NULL keeps the original name-based directory. Never locate a Run by trying both paths.
export const runDirectorySQL = `
ALTER TABLE runs ADD COLUMN data_key TEXT CHECK(data_key IS NULL OR data_key=id);
`

export const version19 = {
  version: 19,
  source: version18.source + runSourcesSQL,
  apply(db: DatabaseSync) {
    db.exec(runDirectorySQL)
  },
  verify(db: DatabaseSync) {
    version18.verify(db)
    need(
      db.prepare("SELECT 1 FROM pragma_table_info('runs') WHERE name='data_key'").get(),
      'Unexpected Fleet schema for Run directories',
    )
  },
}
