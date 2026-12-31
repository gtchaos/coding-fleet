import type { DatabaseSync } from 'node:sqlite'
import { need } from '../../../governance/git.ts'
import { catalogSQL, version16 } from './016-workspaces.ts'

export const creationTables = ['workspace_creations', 'workspace_allocations', 'workspace_visits']

// The catalog request holds the generation and consumes the key even across a restore.
// Plans must remain inspectable when their Project no longer exists.
export const creationSQL = `
CREATE TABLE workspace_creations (
  request_id TEXT PRIMARY KEY REFERENCES catalog_requests(id),
  caller TEXT NOT NULL,
  plan TEXT NOT NULL CHECK(json_valid(plan)),
  state TEXT NOT NULL CHECK(state IN ('pending','complete','failed','retained'))
) STRICT;
CREATE TABLE workspace_allocations (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL REFERENCES workspace_creations(request_id),
  source_id TEXT NOT NULL,
  destination TEXT NOT NULL,
  base TEXT NOT NULL,
  phase TEXT NOT NULL DEFAULT 'planned' CHECK(phase IN ('planned','started','verified','released')),
  evidence TEXT CHECK(evidence IS NULL OR json_valid(evidence)),
  root_id TEXT UNIQUE REFERENCES workspace_roots(id),
  UNIQUE(request_id,source_id)
) STRICT;
CREATE INDEX allocation_paths ON workspace_allocations(destination);
CREATE TABLE workspace_visits (
  client TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  PRIMARY KEY(client,project_id)
) STRICT;
`

export const version17 = {
  version: 17,
  source: version16.source + catalogSQL,
  apply(db: DatabaseSync) {
    db.exec(creationSQL)
  },
  verify(db: DatabaseSync) {
    version16.verify(db)
    need(
      db
        .prepare(
          "SELECT count(*) AS n FROM sqlite_schema WHERE type='table' AND name IN ('workspace_creations','workspace_allocations','workspace_visits')",
        )
        .get()?.n === creationTables.length,
      'Unexpected Fleet workspace creation schema',
    )
  },
}
