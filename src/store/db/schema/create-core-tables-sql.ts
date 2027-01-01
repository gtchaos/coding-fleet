import { MAIL_PRIORITY_ORDER_SQL } from '../messages/message-priority-order.ts'
// Adapted from stablyai/orca fe38095e, MIT (see ../ORCA-LICENSE).
export const coreTables = `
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
  workspace_id TEXT NOT NULL,
  origin_root_id TEXT NOT NULL,
  FOREIGN KEY(origin_root_id,workspace_id) REFERENCES workspace_roots(id,workspace_id),
  UNIQUE(workspace_id,name),
  UNIQUE(workspace_id,launch_key),
  CHECK((launch_key IS NULL)=(launch_request IS NULL))
) STRICT;
CREATE INDEX idx_runs_updated ON runs(updated_at,id);

CREATE INDEX runs_by_origin ON runs(origin_root_id);
CREATE INDEX runs_by_home ON runs(home);

-- A restore can remove the whole workspace. Keep the physical origin as a second replay fence.
CREATE TABLE deleted_launches (
  workspace_id TEXT NOT NULL,
  origin_root_id TEXT NOT NULL,
  launch_key TEXT NOT NULL,
  PRIMARY KEY(workspace_id,origin_root_id,launch_key)
) STRICT;
CREATE INDEX deleted_by_origin ON deleted_launches(origin_root_id,launch_key);

CREATE TABLE messages (
  id TEXT NOT NULL UNIQUE,
  run_id TEXT NOT NULL REFERENCES runs(id),
  from_handle TEXT NOT NULL,
  to_handle TEXT NOT NULL,
  subject TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  type TEXT NOT NULL,
  priority TEXT NOT NULL DEFAULT 'normal' CHECK(priority IN ('normal','high','urgent')),
  thread_id TEXT,
  reply_to TEXT UNIQUE,
  payload TEXT,
  runtime_fields TEXT NOT NULL,
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL,
  request_id TEXT,
  UNIQUE(run_id,id),
  FOREIGN KEY(run_id,reply_to) REFERENCES messages(run_id,id)
) STRICT;
CREATE INDEX idx_messages_run ON messages(run_id,sequence);
CREATE INDEX idx_inbox ON messages(to_handle,sequence DESC);
CREATE INDEX idx_run_inbox ON messages(run_id,to_handle,sequence DESC);
CREATE INDEX idx_run_priority ON messages(run_id,to_handle,${MAIL_PRIORITY_ORDER_SQL});
CREATE INDEX idx_messages_request ON messages(run_id,from_handle,request_id) WHERE request_id IS NOT NULL;
CREATE INDEX idx_thread ON messages(thread_id) WHERE thread_id IS NOT NULL;

CREATE TABLE deliveries (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  mailbox_handle TEXT NOT NULL,
  message_id TEXT NOT NULL,
  consumer_generation INTEGER NOT NULL,
  attempt TEXT,
  consumer TEXT,
  status TEXT NOT NULL DEFAULT 'outstanding' CHECK(status IN ('outstanding','acknowledged','fenced')),
  phase TEXT NOT NULL CHECK(phase IN ('queued','claimed','processed','cancelled','uncertain','unconfirmed')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  delivered_at TEXT,
  ack_by TEXT,
  acknowledged_at TEXT,
  FOREIGN KEY(run_id,message_id) REFERENCES messages(run_id,id),
  UNIQUE(message_id,consumer_generation),
  CHECK((ack_by IS NULL)=(acknowledged_at IS NULL)),
  CHECK((status='acknowledged')=(acknowledged_at IS NOT NULL)),
  CHECK(phase!='claimed' OR consumer IS NOT NULL)
) STRICT;
CREATE UNIQUE INDEX current_delivery ON deliveries(message_id) WHERE status!='fenced';
CREATE INDEX idx_deliveries_run_created ON deliveries(run_id,created_at);
CREATE INDEX pending_delivery ON deliveries(run_id,mailbox_handle,message_id) WHERE status='outstanding' AND phase!='cancelled';

CREATE TABLE mutation_receipts (
  caller_fingerprint TEXT NOT NULL,
  request_id TEXT NOT NULL,
  method TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  message_id TEXT NOT NULL UNIQUE REFERENCES messages(id),
  created_at TEXT NOT NULL,
  PRIMARY KEY(caller_fingerprint,request_id)
) STRICT;

CREATE TABLE leader_history (
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  position INTEGER NOT NULL CHECK(position>=0),
  data TEXT NOT NULL,
  PRIMARY KEY(run_id,position)
) STRICT;
CREATE INDEX latest_leader_handoff ON leader_history(run_id,position DESC)
  WHERE json_extract(data,'$.handoff') IS NOT NULL;
`
