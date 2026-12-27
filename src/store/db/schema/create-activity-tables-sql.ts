// Dashboard state has its own lifetime. A visit never changes Run revisions,
// delivery receipts or the order of the user's recently active Runs.
export const activityTables = `
CREATE TABLE run_visits (
  run_id TEXT PRIMARY KEY REFERENCES runs(id),
  last_seen INTEGER NOT NULL
) STRICT;
CREATE TABLE run_viewers (
  run_id TEXT NOT NULL REFERENCES runs(id),
  visit_id TEXT NOT NULL,
  pid INTEGER NOT NULL CHECK(pid > 1),
  opened_at INTEGER NOT NULL,
  PRIMARY KEY(run_id,visit_id)
) STRICT;
CREATE TABLE thread_read_positions (
  run_id TEXT NOT NULL REFERENCES runs(id),
  from_handle TEXT NOT NULL,
  sequence INTEGER NOT NULL REFERENCES messages(sequence),
  PRIMARY KEY(run_id,from_handle)
) STRICT;
`
