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
  CHECK(length(path)>0 AND length(identity)>0),
  FOREIGN KEY(source_id,kind,source_path,source_identity) REFERENCES project_sources(id,kind,path,identity),
  UNIQUE(id,workspace_id),
  UNIQUE(id,kind),
  UNIQUE(workspace_id,source_id),
  CHECK((kind='folder' AND git_path IS NULL AND git_identity IS NULL AND common_path IS NULL AND common_identity IS NULL)
    OR (kind='git' AND git_path IS NOT NULL AND git_identity IS NOT NULL AND common_path IS NOT NULL AND common_identity IS NOT NULL
      AND length(git_path)>0 AND length(git_identity)>0 AND length(common_path)>0 AND length(common_identity)>0))
) STRICT;
CREATE TRIGGER preserve_root BEFORE UPDATE ON workspace_roots
BEGIN SELECT RAISE(ABORT,'Workspace root evidence changed'); END;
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
`
