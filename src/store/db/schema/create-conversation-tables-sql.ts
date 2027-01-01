import { archivedTable } from './optional.ts'

// A conversation runs one turn at a time. An uncertain or mismatched attempt
// stays active until its owner abandons it; nothing resubmits its input.
export const activeTurn = `phase NOT IN ('released','settled','abandoned')`

export const conversationTables = `
${archivedTable};
CREATE TABLE conversations (
  id TEXT PRIMARY KEY,
  origin_root_id TEXT NOT NULL REFERENCES workspace_roots(id),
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
  CHECK((route IS NULL)=(native_scope IS NULL)),
  CHECK(session IS NULL OR native_scope IS NOT NULL),
  UNIQUE(native_scope,session),
  UNIQUE(id,owner)
) STRICT;
CREATE INDEX conversations_by_owner ON conversations(origin_root_id,owner);

-- A manual rule is immutable. Replacing a revoked rule always gets a fresh ID.
CREATE TABLE automations (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  instruction TEXT NOT NULL,
  work_base TEXT,
  work_vendors TEXT,
  work_publication TEXT CHECK(work_publication IS NULL OR (work_base IS NOT NULL AND json_valid(work_publication))),
  result_chat TEXT REFERENCES conversations(id),
  destination TEXT NOT NULL CHECK(destination IN ('current','new')),
  revoked INTEGER NOT NULL DEFAULT 0 CHECK(revoked IN (0,1))
) STRICT;
CREATE UNIQUE INDEX active_automation ON automations(conversation_id,destination,ifnull(result_chat,''),ifnull(work_base,''),ifnull(work_vendors,''),ifnull(work_publication,''),instruction) WHERE revoked=0;

-- For one text recipient the input is also its queue entry and immutable send receipt.
-- The first send targets a blank chat; a retry targeting the resulting ID is not the same request.
CREATE TABLE conversation_items (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  kind TEXT NOT NULL CHECK(kind IN ('first','send','reply','work','follow','question','result','automation','report')),
  -- Deletion removes the destination, not the caller's spent request key.
  automation_id TEXT REFERENCES automations(id),
  message_id TEXT UNIQUE REFERENCES messages(id) ON DELETE SET NULL,
  run_id TEXT UNIQUE REFERENCES runs(id) ON DELETE SET NULL,
  body TEXT NOT NULL,
  proposal INTEGER NOT NULL DEFAULT 0 CHECK(proposal=0 OR (proposal=1 AND kind='reply')),
  image_count INTEGER NOT NULL DEFAULT 0 CHECK(image_count=0 OR (image_count>0 AND kind IN ('first','send'))),
  caller TEXT,
  request_id TEXT,
  attempt_id TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  remote_source TEXT CHECK(remote_source IS NULL OR json_valid(remote_source)),
  UNIQUE(caller,request_id),
  UNIQUE(conversation_id,id),
  CHECK(kind='work' OR (kind='automation')=(automation_id IS NOT NULL)),
  FOREIGN KEY(conversation_id,caller) REFERENCES conversations(id,owner),
  FOREIGN KEY(conversation_id,attempt_id) REFERENCES conversation_attempts(conversation_id,id),
  CHECK((kind IN ('reply','question','result','report'))=(caller IS NULL)),
  CHECK((kind IN ('reply','question','result','report'))=(request_id IS NULL)),
  CHECK(kind!='reply' OR attempt_id IS NOT NULL),
  CHECK(kind='work' OR run_id IS NULL),
  CHECK(kind IN ('follow','question') OR message_id IS NULL),
  CHECK(kind NOT IN ('work','follow','report') OR attempt_id IS NULL)
) STRICT;
CREATE INDEX conversation_history ON conversation_items(conversation_id,sequence);
CREATE INDEX pending_inputs ON conversation_items(conversation_id,sequence) WHERE attempt_id IS NULL AND kind IN ('first','send','question','result','automation');
CREATE INDEX report_history ON conversation_items(conversation_id,sequence) WHERE kind='report';
CREATE INDEX automation_history ON conversation_items(automation_id,sequence) WHERE automation_id IS NOT NULL;
CREATE UNIQUE INDEX one_reply ON conversation_items(attempt_id) WHERE kind='reply';

-- One immutable reply or gated result is one version. An absent card is a pending delivery.
CREATE TABLE automation_reports (
  source_id TEXT PRIMARY KEY REFERENCES conversation_items(id),
  automation_id TEXT NOT NULL REFERENCES automations(id),
  item_id TEXT UNIQUE REFERENCES conversation_items(id)
) STRICT;
CREATE INDEX pending_reports ON automation_reports(automation_id) WHERE item_id IS NULL;

-- Only the active Runtime knows the caller's launch environment. A replacement
-- must obtain a new generation before admitting a scheduled turn.
CREATE TABLE automation_schedules (
  automation_id TEXT PRIMARY KEY REFERENCES automations(id),
  minutes INTEGER NOT NULL CHECK(minutes BETWEEN 1 AND 10080),
  precheck TEXT CHECK(precheck IS NULL OR json_valid(precheck)),
  base TEXT,
  generation TEXT NOT NULL,
  paused INTEGER NOT NULL DEFAULT 0 CHECK(paused IN (0,1)),
  next_at INTEGER NOT NULL,
  CHECK((precheck IS NULL)=(base IS NULL))
) STRICT;

-- A gap is one row even after a long absence. Its first due time and slot
-- count identify the skipped interval. Never replay an interrupted check.
CREATE TABLE automation_occurrences (
  automation_id TEXT NOT NULL REFERENCES automation_schedules(automation_id),
  slot INTEGER NOT NULL,
  slots INTEGER NOT NULL DEFAULT 1 CHECK(slots>0),
  outcome TEXT NOT NULL CHECK(outcome IN ('checking','skipped','rejected','admitted')),
  detail TEXT,
  finished_at INTEGER,
  supervision TEXT CHECK(supervision IS NULL OR json_valid(supervision)),
  input_id TEXT UNIQUE REFERENCES conversation_items(id),
  PRIMARY KEY(automation_id,slot),
  CHECK(outcome!='admitted' OR input_id IS NOT NULL),
  CHECK(input_id IS NULL OR outcome IN ('admitted','rejected')),
  CHECK((outcome='checking')=(finished_at IS NULL))
) STRICT;

CREATE INDEX active_prechecks ON automation_occurrences(automation_id) WHERE supervision IS NOT NULL;
CREATE INDEX last_admission ON automation_occurrences(automation_id,slot) WHERE outcome='admitted';

-- Keep bytes out of history and receipt reads. Marker numbers need not be in paste order.
CREATE TABLE conversation_images (
  item_id TEXT NOT NULL REFERENCES conversation_items(id) ON DELETE CASCADE,
  position INTEGER NOT NULL CHECK(position>=0),
  marker INTEGER NOT NULL CHECK(marker>0),
  mime_type TEXT NOT NULL CHECK(mime_type IN ('image/png','image/jpeg','image/gif','image/webp')),
  digest TEXT NOT NULL,
  data BLOB NOT NULL CHECK(length(data)>0),
  PRIMARY KEY(item_id,position),
  UNIQUE(item_id,marker)
) STRICT;

-- Delete the Run-owned summary with its source, not the timeline position
-- or the record of a turn that already consumed it.
CREATE TABLE conversation_results (
  item_id TEXT PRIMARY KEY REFERENCES conversation_items(id),
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  audit_id TEXT NOT NULL,
  body TEXT NOT NULL,
  rationale TEXT,
  passive INTEGER NOT NULL CHECK(passive IN (0,1)),
  UNIQUE(run_id,audit_id)
) STRICT;

CREATE TABLE conversation_attempts (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  input_id TEXT NOT NULL,
  controller_pid INTEGER NOT NULL CHECK(controller_pid>0),
  phase TEXT NOT NULL CHECK(phase IN ('claimed','submitting','accepted','released','settled','uncertain','mismatch','abandoned')),
  tokens INTEGER CHECK(tokens>=0),
  created_at TEXT NOT NULL,
  UNIQUE(conversation_id,id),
  FOREIGN KEY(conversation_id,input_id) REFERENCES conversation_items(conversation_id,id)
) STRICT;
CREATE UNIQUE INDEX active_conversation_turn ON conversation_attempts(conversation_id) WHERE ${activeTurn};

-- A restore removes what a request created, never the fact that its key was used.
CREATE TABLE retired_chat_requests (
  caller TEXT NOT NULL,
  request_id TEXT NOT NULL,
  PRIMARY KEY(caller,request_id)
) STRICT;
`
