import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { need } from '../../../governance/git.ts'
import { insertTaskFolder, verifySources } from '../runs/sources.ts'
import { version17, creationSQL } from './017-creations.ts'

export const runSourcesSQL = `
CREATE TABLE run_task_folders (
  run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  path TEXT NOT NULL CHECK(length(path)>0),
  identity TEXT NOT NULL CHECK(length(identity)>0),
  branch TEXT NOT NULL CHECK(length(branch)>0),
  member_count INTEGER NOT NULL CHECK(member_count BETWEEN 1 AND 16)
) STRICT;
CREATE TABLE run_sources (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES run_task_folders(run_id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL CHECK(ordinal>=0),
  name TEXT NOT NULL COLLATE NOCASE CHECK(length(name)>0),
  source TEXT NOT NULL CHECK(length(source)>0),
  base TEXT NOT NULL CHECK(length(base)>0),
  checkout TEXT NOT NULL CHECK(length(checkout)>0),
  identity TEXT NOT NULL CHECK(length(identity)>0),
  UNIQUE(run_id,ordinal), UNIQUE(run_id,source), UNIQUE(run_id,name)
) STRICT;
ALTER TABLE runs ADD COLUMN task_folder TEXT REFERENCES run_task_folders(run_id)
  DEFERRABLE INITIALLY DEFERRED CHECK(task_folder IS NULL OR task_folder=id);
`

export const version18 = {
  version: 18,
  rebuild: true as const,
  source: version17.source + creationSQL,
  apply(db: DatabaseSync) {
    db.exec(runSourcesSQL)
    const update =
      db.prepare(`UPDATE runs SET task_folder=id,metadata=json_set(json_remove(metadata,'$.project'),'$.root',?)
     WHERE id=? RETURNING metadata`)
    for (const row of db
      .prepare("SELECT id,metadata FROM runs WHERE json_type(metadata,'$.project') IS NOT NULL")
      .all()) {
      const { project, root, ...rest } = JSON.parse(String(row.metadata))
      insertTaskFolder(db, String(row.id), root, project)
      const saved = update.get(project.parent, row.id)
      need(
        saved && isDeepStrictEqual(JSON.parse(String(saved.metadata)), { ...rest, root: project.parent }),
        'Cannot preserve Run metadata',
      )
    }
    verifySources(db)
  },
  verify(db: DatabaseSync) {
    version17.verify(db)
    need(
      db.prepare("SELECT 1 FROM pragma_table_info('runs') WHERE name='task_folder'").get() &&
        db
          .prepare(
            "SELECT count(*) AS n FROM sqlite_schema WHERE type='table' AND name IN ('run_task_folders','run_sources')",
          )
          .get()?.n === 2,
      'Unexpected Fleet schema for Run sources',
    )
  },
}
