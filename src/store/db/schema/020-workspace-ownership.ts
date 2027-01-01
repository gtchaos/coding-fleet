import type { DatabaseSync } from 'node:sqlite'
import { need } from '../../../governance/git.ts'
import { verifySources } from '../runs/sources.ts'
import { deletedTable } from './optional.ts'
import { version19, runDirectorySQL } from './019-run-directories.ts'

// This step stays outside the live upgrade plan until all callers enforce
// ownership. The original home and Conversation scope remain evidence.
const previous = version19.source + runDirectorySQL
const ownershipTables = `
DROP TABLE workspace_folders;
DROP TABLE workspace_roots;
DROP TABLE workspaces;
DROP TABLE runs;
DROP TABLE conversations;
DROP TABLE IF EXISTS deleted_launches;

-- Consumed keys survive restore even when their workspace no longer exists.
-- A legacy deletion has only a home. Never assign it to a guessed workspace.
CREATE TABLE deleted_launches (
  home TEXT NOT NULL,
  launch_key TEXT NOT NULL,
  workspace_id TEXT
) STRICT;
CREATE UNIQUE INDEX old_deleted_key ON deleted_launches(home,launch_key) WHERE workspace_id IS NULL;
CREATE UNIQUE INDEX workspace_deleted_key ON deleted_launches(workspace_id,launch_key) WHERE workspace_id IS NOT NULL;

CREATE TABLE workspaces (
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id),
  name TEXT NOT NULL CHECK(length(trim(name))>0),
  pinned INTEGER NOT NULL DEFAULT 0 CHECK(pinned IN (0,1)),
  hidden INTEGER NOT NULL DEFAULT 0 CHECK(hidden IN (0,1)),
  revision INTEGER NOT NULL DEFAULT 0,
  primary_root TEXT,
  primary_status TEXT GENERATED ALWAYS AS ('current') VIRTUAL,
  active INTEGER GENERATED ALWAYS AS (primary_root IS NOT NULL) VIRTUAL,
  UNIQUE(id,active),
  FOREIGN KEY(primary_root,id,primary_status) REFERENCES workspace_roots(id,workspace_id,status)
    DEFERRABLE INITIALLY DEFERRED
) STRICT;
CREATE TABLE workspace_roots (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  source_id TEXT,
  kind TEXT CHECK(kind IN ('git','folder')),
  path TEXT NOT NULL CHECK(length(path)>0),
  identity TEXT,
  git_path TEXT,
  git_identity TEXT,
  common_path TEXT,
  common_identity TEXT,
  source_path TEXT,
  source_identity TEXT,
  status TEXT NOT NULL DEFAULT 'current' CHECK(status IN ('unverified','current','retired')),
  revision INTEGER NOT NULL DEFAULT 0,
  reason TEXT,
  retired_at TEXT,
  requires_active INTEGER GENERATED ALWAYS AS (CASE WHEN status='current' THEN 1 END) VIRTUAL,
  FOREIGN KEY(workspace_id,requires_active) REFERENCES workspaces(id,active) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY(source_id,kind,source_path,source_identity) REFERENCES project_sources(id,kind,path,identity),
  UNIQUE(id,workspace_id),
  UNIQUE(id,workspace_id,status),
  UNIQUE(id,kind,status),
  CHECK((status='retired')=(retired_at IS NOT NULL)),
  CHECK(status='current' OR (reason IS NOT NULL AND length(reason)>0)),
  CHECK(status!='current' OR (
    source_id IS NOT NULL AND kind IS NOT NULL AND identity IS NOT NULL AND length(identity)>0
    AND source_path IS NOT NULL AND source_path=coalesce(common_path,path)
    AND source_identity IS NOT NULL AND source_identity=coalesce(common_identity,identity)
    AND ((kind='folder' AND git_path IS NULL AND git_identity IS NULL AND common_path IS NULL AND common_identity IS NULL)
      OR (kind='git' AND git_path IS NOT NULL AND git_identity IS NOT NULL
        AND common_path IS NOT NULL AND common_identity IS NOT NULL
        AND length(git_path)>0 AND length(git_identity)>0 AND length(common_path)>0 AND length(common_identity)>0))
  ))
) STRICT;
CREATE UNIQUE INDEX workspace_source ON workspace_roots(workspace_id,source_id) WHERE status='current';
CREATE UNIQUE INDEX folder_target ON workspace_roots(path,identity) WHERE status='current' AND kind='folder';
CREATE UNIQUE INDEX git_target ON workspace_roots(path,identity,git_path,git_identity,common_path,common_identity)
  WHERE status='current' AND kind='git';
CREATE INDEX pending_roots ON workspace_roots(path) WHERE status='unverified';
CREATE TRIGGER preserve_root BEFORE UPDATE ON workspace_roots
WHEN OLD.status='retired' OR (OLD.status='current' AND NEW.status!='retired')
  OR NEW.id!=OLD.id OR NEW.path!=OLD.path OR NEW.workspace_id!=OLD.workspace_id
  OR (OLD.identity IS NOT NULL AND NEW.identity IS NOT OLD.identity)
  OR (OLD.kind IS NOT NULL AND NEW.kind IS NOT OLD.kind)
  OR (OLD.source_id IS NOT NULL AND NEW.source_id IS NOT OLD.source_id)
  OR (OLD.git_path IS NOT NULL AND NEW.git_path IS NOT OLD.git_path)
  OR (OLD.git_identity IS NOT NULL AND NEW.git_identity IS NOT OLD.git_identity)
  OR (OLD.common_path IS NOT NULL AND NEW.common_path IS NOT OLD.common_path)
  OR (OLD.common_identity IS NOT NULL AND NEW.common_identity IS NOT OLD.common_identity)
  OR (OLD.source_path IS NOT NULL AND NEW.source_path IS NOT OLD.source_path)
  OR (OLD.source_identity IS NOT NULL AND NEW.source_identity IS NOT OLD.source_identity)
BEGIN SELECT RAISE(ABORT,'Workspace root evidence changed'); END;

CREATE TABLE workspace_folders (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  root_id TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'folder' CHECK(kind='folder'),
  required_status TEXT GENERATED ALWAYS AS ('current') VIRTUAL,
  FOREIGN KEY(root_id,kind,required_status) REFERENCES workspace_roots(id,kind,status),
  UNIQUE(workspace_id,root_id)
) STRICT;

CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  home TEXT NOT NULL,
  name TEXT NOT NULL,
  directory TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL,
  metadata TEXT NOT NULL,
  history_count INTEGER NOT NULL DEFAULT 0 CHECK(history_count>=0),
  launch_key TEXT,
  launch_request TEXT,
  task_folder TEXT REFERENCES run_task_folders(run_id)
    DEFERRABLE INITIALLY DEFERRED CHECK(task_folder IS NULL OR task_folder=id),
  data_key TEXT CHECK(data_key IS NULL OR data_key=id),
  workspace_id TEXT NOT NULL,
  origin_root_id TEXT NOT NULL,
  verified_home_identity TEXT,
  FOREIGN KEY(origin_root_id,workspace_id) REFERENCES workspace_roots(id,workspace_id),
  UNIQUE(workspace_id,name),
  UNIQUE(workspace_id,launch_key),
  CHECK((launch_key IS NULL)=(launch_request IS NULL))
) STRICT;
CREATE INDEX idx_runs_updated ON runs(updated_at,id);
CREATE INDEX runs_by_origin ON runs(origin_root_id);
CREATE INDEX runs_by_home ON runs(home);
CREATE UNIQUE INDEX legacy_run_path ON runs(home,name) WHERE data_key IS NULL;

CREATE TABLE conversations (
  id TEXT PRIMARY KEY,
  workspace TEXT NOT NULL,
  owner TEXT NOT NULL,
  title TEXT,
  work_mode TEXT NOT NULL DEFAULT 'self' CHECK(work_mode IN ('self','workers')),
  permissions TEXT NOT NULL DEFAULT 'ask' CHECK(permissions IN ('ask','auto')),
  timeout INTEGER NOT NULL DEFAULT 900 CHECK(timeout BETWEEN 1 AND 3600),
  route TEXT,
  native_scope TEXT,
  session TEXT,
  owner_read_through INTEGER NOT NULL DEFAULT 0 CHECK(owner_read_through>=0),
  paused INTEGER NOT NULL DEFAULT 0 CHECK(paused IN (0,1)),
  origin_root_id TEXT NOT NULL REFERENCES workspace_roots(id),
  CHECK((route IS NULL)=(native_scope IS NULL)),
  CHECK(session IS NULL OR native_scope IS NOT NULL),
  UNIQUE(native_scope,session),
  UNIQUE(id,owner)
) STRICT;
CREATE INDEX conversations_by_owner ON conversations(workspace,owner);
CREATE INDEX conversations_by_origin ON conversations(origin_root_id,owner);
`

export const ownershipSQL = previous + ownershipTables

function stage(db: DatabaseSync) {
  need(db.isTransaction && db.prepare('PRAGMA foreign_keys').get()?.foreign_keys === 0, 'Unsafe ownership rebuild')
  verifySources(db)
  const deletion = db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='deleted_launches'").get()
  need(!deletion || deletion.sql === deletedTable.replace(' IF NOT EXISTS', ''), 'Unexpected deleted launch schema')
  // Save the original column order, including legacy NULL data keys. No path
  // lookup belongs here, even for two Runs that recorded the same home.
  db.exec(`
    ${deletedTable};
    CREATE TEMP TABLE old_deletions AS SELECT * FROM deleted_launches;
    CREATE TEMP TABLE old_workspaces AS SELECT * FROM workspaces;
    CREATE TEMP TABLE old_links AS SELECT * FROM workspace_folders;
    CREATE TEMP TABLE old_roots AS SELECT * FROM workspace_roots;
    CREATE TEMP TABLE old_runs AS SELECT * FROM runs;
    CREATE TEMP TABLE old_chats AS SELECT * FROM conversations;
    CREATE TEMP TABLE origins (
      kind TEXT NOT NULL,
      locator TEXT NOT NULL,
      workspace_id TEXT NOT NULL UNIQUE DEFAULT ('workspace_'||lower(hex(randomblob(12)))),
      root_id TEXT NOT NULL UNIQUE DEFAULT ('root_'||lower(hex(randomblob(12)))),
      PRIMARY KEY(kind,locator)
    ) STRICT;
    INSERT INTO origins(kind,locator) SELECT 'chat',workspace FROM old_chats GROUP BY workspace;
    INSERT INTO origins(kind,locator) SELECT 'run',id FROM old_runs;
  `)
  need(
    !db
      .prepare(`SELECT 1 FROM origins WHERE kind='chat' AND (
      json_type(locator) IS NOT 'array' OR json_array_length(locator)!=4
      OR json_type(locator,'$[0]') IS NOT 'text' OR json_type(locator,'$[1]') IS NOT 'text'
      OR json_type(locator,'$[2]') IS NOT 'text' OR json_type(locator,'$[3]') NOT IN ('true','false')
      OR length(json_extract(locator,'$[1]'))=0 OR length(json_extract(locator,'$[2]'))=0
    ) LIMIT 1`)
      .get(),
    'Invalid Conversation workspace evidence',
  )
  need(
    !db
      .prepare(`SELECT 1 FROM old_runs WHERE json_type(metadata,'$.root') IS NOT 'text'
      OR length(directory)=0 OR length(home)=0 LIMIT 1`)
      .get(),
    'Invalid Run origin evidence',
  )
}

function copyOrigins(db: DatabaseSync) {
  db.exec(`
    INSERT INTO deleted_launches(home,launch_key) SELECT home,launch_key FROM old_deletions;
    INSERT INTO workspaces SELECT * FROM old_workspaces;
    INSERT INTO workspace_roots(id,workspace_id,source_id,kind,path,identity,git_path,git_identity,
      common_path,common_identity,source_path,source_identity) SELECT * FROM old_roots;
    INSERT INTO workspace_folders SELECT * FROM old_links;

    INSERT INTO workspaces(id,name) SELECT workspace_id,'Pending verification' FROM origins;
    INSERT INTO workspace_roots(id,workspace_id,status,reason,path,identity,kind)
      SELECT root_id,workspace_id,'unverified','Conversation scope',json_extract(locator,'$[0]'),
        json_extract(locator,'$[1]'),CASE json_extract(locator,'$[3]') WHEN 1 THEN 'git' ELSE 'folder' END
      FROM origins WHERE kind='chat';
    INSERT INTO workspace_roots(id,workspace_id,status,reason,path)
      SELECT o.root_id,o.workspace_id,'unverified','Run origin',json_extract(r.metadata,'$.root')
      FROM old_runs r JOIN origins o ON o.kind='run' AND o.locator=r.id;

    INSERT INTO conversations SELECT c.*,o.root_id FROM old_chats c
      JOIN origins o ON o.kind='chat' AND o.locator=c.workspace;
    INSERT INTO runs SELECT r.*,o.workspace_id,o.root_id,NULL FROM old_runs r
      JOIN origins o ON o.kind='run' AND o.locator=r.id;
  `)
  need(
    !db
      .prepare(`SELECT 1 WHERE (SELECT count(*) FROM old_runs)!=(SELECT count(*) FROM runs)
      OR (SELECT count(*) FROM old_chats)!=(SELECT count(*) FROM conversations)
      OR (SELECT count(*) FROM origins)!=(SELECT count(*) FROM workspace_roots WHERE status='unverified')`)
      .get(),
    'Incomplete workspace ownership migration',
  )
  db.exec(`
    DROP TABLE temp.old_deletions;
    DROP TABLE temp.old_workspaces;
    DROP TABLE temp.old_roots;
    DROP TABLE temp.old_links;
    DROP TABLE temp.old_runs;
    DROP TABLE temp.old_chats;
    DROP TABLE temp.origins;
  `)
}

export const version20 = {
  version: 20,
  rebuild: 'parents' as const,
  source: previous,
  apply(db: DatabaseSync) {
    stage(db)
    db.exec(ownershipTables)
    copyOrigins(db)
  },
  verify(db: DatabaseSync) {
    version19.verify(db)
    need(
      db.prepare("SELECT 1 FROM pragma_table_info('runs') WHERE name='origin_root_id' AND \"notnull\"=1").get() &&
        db
          .prepare("SELECT 1 FROM pragma_table_info('conversations') WHERE name='origin_root_id' AND \"notnull\"=1")
          .get(),
      'Unexpected Fleet workspace ownership schema',
    )
  },
}
