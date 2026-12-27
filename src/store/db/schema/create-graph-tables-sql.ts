// Adapted from stablyai/orca fe38095e, MIT (see ../ORCA-LICENSE).
export const graphTables = `
CREATE TABLE tasks (
  id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id), name TEXT NOT NULL,
  position INTEGER NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL,
  UNIQUE(run_id,name)
) STRICT;
CREATE INDEX idx_tasks_status ON tasks(status);
CREATE TABLE task_dependencies (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  dependency TEXT NOT NULL REFERENCES tasks(id), position INTEGER NOT NULL,
  PRIMARY KEY(task_id,dependency), CHECK(task_id!=dependency)
) STRICT;
CREATE INDEX idx_dependents ON task_dependencies(dependency);
CREATE TABLE worker_dispatches (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id),
  position INTEGER NOT NULL, status TEXT, data TEXT NOT NULL,
  UNIQUE(task_id,position)
) STRICT;
CREATE TABLE task_claims (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id),
  pid INTEGER NOT NULL, started_at TEXT NOT NULL
) STRICT;
`
