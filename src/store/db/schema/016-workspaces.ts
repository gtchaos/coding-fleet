import type { DatabaseSync } from 'node:sqlite'
import { need } from '../../../governance/git.ts'
import { version15 } from './015-native-attachments.ts'

export const catalogTables = [
  'catalog_state',
  'catalog_requests',
  'projects',
  'project_sources',
  'workspaces',
  'workspace_roots',
  'workspace_folders',
]

export const catalogSQL = `
CREATE TABLE catalog_state (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  generation TEXT NOT NULL
) STRICT;
INSERT INTO catalog_state VALUES(1,lower(hex(randomblob(16))));
CREATE TABLE catalog_requests (
  id TEXT PRIMARY KEY,
  generation TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  result TEXT NOT NULL
) STRICT;
CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL CHECK(length(trim(name))>0),
  revision INTEGER NOT NULL DEFAULT 0,
  default_source TEXT,
  FOREIGN KEY(default_source,id) REFERENCES project_sources(id,project_id) DEFERRABLE INITIALLY DEFERRED
) STRICT;
CREATE TABLE project_sources (
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id),
  name TEXT NOT NULL CHECK(length(trim(name))>0),
  kind TEXT NOT NULL CHECK(kind IN ('git','folder')),
  path TEXT NOT NULL,
  identity TEXT NOT NULL,
  main_path TEXT,
  main_identity TEXT,
  main_git_path TEXT,
  main_git_identity TEXT,
  remote TEXT,
  base_ref TEXT,
  included INTEGER NOT NULL DEFAULT 1 CHECK(included IN (0,1)),
  revision INTEGER NOT NULL DEFAULT 0,
  UNIQUE(kind,path,identity),
  UNIQUE(id,project_id),
  UNIQUE(id,kind,path,identity),
  CHECK((main_path IS NULL AND main_identity IS NULL AND main_git_path IS NULL AND main_git_identity IS NULL)
    OR (kind='git' AND main_path IS NOT NULL AND main_identity IS NOT NULL AND main_git_path IS NOT NULL AND main_git_identity IS NOT NULL)),
  CHECK(kind='git' OR (remote IS NULL AND base_ref IS NULL))
) STRICT;
CREATE TABLE workspaces (
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id),
  name TEXT NOT NULL CHECK(length(trim(name))>0),
  pinned INTEGER NOT NULL DEFAULT 0 CHECK(pinned IN (0,1)),
  hidden INTEGER NOT NULL DEFAULT 0 CHECK(hidden IN (0,1)),
  revision INTEGER NOT NULL DEFAULT 0,
  primary_root TEXT NOT NULL,
  FOREIGN KEY(primary_root,id) REFERENCES workspace_roots(id,workspace_id) DEFERRABLE INITIALLY DEFERRED
) STRICT;
CREATE TABLE workspace_roots (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  source_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('git','folder')),
  path TEXT NOT NULL,
  identity TEXT NOT NULL,
  git_path TEXT,
  git_identity TEXT,
  common_path TEXT,
  common_identity TEXT,
  source_path TEXT NOT NULL CHECK(source_path=coalesce(common_path,path)),
  source_identity TEXT NOT NULL CHECK(source_identity=coalesce(common_identity,identity)),
  FOREIGN KEY(source_id,kind,source_path,source_identity) REFERENCES project_sources(id,kind,path,identity),
  UNIQUE(id,workspace_id),
  UNIQUE(id,kind),
  UNIQUE(workspace_id,source_id),
  CHECK((kind='folder' AND git_path IS NULL AND git_identity IS NULL AND common_path IS NULL AND common_identity IS NULL)
    OR (kind='git' AND git_path IS NOT NULL AND git_identity IS NOT NULL AND common_path IS NOT NULL AND common_identity IS NOT NULL))
) STRICT;
CREATE UNIQUE INDEX folder_target ON workspace_roots(path,identity) WHERE kind='folder';
CREATE UNIQUE INDEX git_target ON workspace_roots(path,identity,git_path,git_identity,common_path,common_identity) WHERE kind='git';
CREATE TABLE workspace_folders (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  root_id TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'folder' CHECK(kind='folder'),
  FOREIGN KEY(root_id,kind) REFERENCES workspace_roots(id,kind),
  UNIQUE(workspace_id,root_id)
) STRICT;
`

// P1 only admits verified roots. The primary reference is also the single primary marker.
export const version16 = {
  version: 16,
  source: version15.source,
  apply(db: DatabaseSync) {
    db.exec(catalogSQL)
  },
  verify(db: DatabaseSync) {
    version15.verify(db)
    const count = db
      .prepare(
        "SELECT count(*) AS n FROM sqlite_schema WHERE type='table' AND name IN (" +
          catalogTables.map(() => '?').join(',') +
          ')',
      )
      .get(...catalogTables)
    need(
      count?.n === catalogTables.length &&
        db.prepare('SELECT generation FROM catalog_state WHERE singleton=1').get()?.generation,
      'Unexpected Fleet schema for workspace catalog',
    )
  },
}
