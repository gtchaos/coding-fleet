# RFC 0001 · Chat storage based on Orca's session journal

[Conversation lifecycle](0001-conversations.md) · [Profile and migration](0001-storage.md) · [Bot and room bindings](0001-fleet-bots.md#persistence-and-downgrade)

**Proposed for review.** Keep chat history, pending sends, provider submissions and caller receipts distinct. Use one Fleet profile transaction for the chat and its optional work reference. The SQL below is a testable design sketch for chat storage. It installs nothing on startup.

## Source and scope

This comparison uses Orca `de5bc7c` and its **domain** schema. The [database paths](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/main/native-chat/agent-session-journal/database/journal-host-database.ts#L17-L25) distinguish the original journal and the domain database. [Domain migration 001](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/main/native-chat/agent-session-journal/database/journal-domain-schema-001.ts) is the baseline here. The original [journal_rows format](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/main/native-chat/agent-session-journal/database/journal-database-schema.ts#L9-L23) and [queued_messages](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/main/native-chat/agent-session-journal/queued-messages/queued-message-schema.ts#L17-L39) describe a different layout. Fleet needs only one write path.

| Orca domain tables | Fleet adaptation |
| --- | --- |
| [agent_session_records and journal_chat_state](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/main/native-chat/agent-session-journal/database/journal-domain-schema-001.ts#L5-L86) | Use one small state row per Conversation. Its ID plays the role of Orca's structured session key. Keep the provider's native handle separate. Omit persistent tab layout. |
| [journal_items and journal_settlements](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/main/native-chat/agent-session-journal/database/journal-domain-schema-001.ts#L93-L153) | Store a turn as an item with a revision, status and writer fence. Settle it by conditional update. Many inputs may reference that one turn. |
| [journal_events and journal_queue_cards](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/main/native-chat/agent-session-journal/database/journal-domain-schema-001.ts#L249-L267) | Separate the change cursor from ordered transcript items and from pending execution. [Change payloads contain identities](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/main/native-chat/agent-session-journal/database/journal-domain-schema.ts#L6-L12). Store the body once. |
| [journal_submission_attempts and journal_send_receipts](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/main/native-chat/agent-session-journal/database/journal-domain-schema-001.ts#L194-L241) | Keep the partial unique index on current attempts per message. Fleet assigns a single attempt counter per message. Keep the provider acknowledgment on that attempt for this prototype. |
| [agent_session_command_receipts](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/main/native-chat/agent-session-journal/database/journal-domain-schema-001.ts#L41-L52) | Preserve caller, operation, method, fingerprint and accepted or rejected result. Fleet also retains a minimal tombstone to prevent replay after deletion. |
| Fleet-specific work links | Keep a separate link to [runs](../../src/store/db/schema/create-core-tables-sql.ts#L3-L18). An objective may create a Run. A normal chat message never needs one. |

Use `conversation_id` throughout. A fresh Home after reset gets a fresh ID, so it also partitions history. Fleet can omit the repeated journal epoch in this initial design. Never reuse an ID or rewind a sequence. Retain the binding generation to reject stale addresses even before first use. Increment the writer fence on ownership changes, including session replacement. A fence protects database commits. The separate [native writer claim](../../src/orchestration/session.ts#L82-L139) still protects the process.

## SQLite sketch

Run only in an empty test database with the existing Fleet `runs` table and foreign keys enabled. Times are UTC milliseconds. Sequence orders committed changes within a chat. The global event cursor orders changes across chats. An immutable, profile-wide item ordinal orders the visible timeline across room members. SQLite allocates it on insert.

```sql
CREATE TABLE journal_chat_state (
  conversation_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  recipient_id TEXT NOT NULL,
  lifecycle TEXT NOT NULL CHECK(lifecycle IN ('open','paused','retired')),
  last_sequence INTEGER NOT NULL DEFAULT 0 CHECK(last_sequence >= 0),
  highest_fence INTEGER NOT NULL DEFAULT 0 CHECK(highest_fence >= 0),
  queue_revision INTEGER NOT NULL DEFAULT 0,
  last_activity_at INTEGER NOT NULL,
  native_ref TEXT
) STRICT;
CREATE INDEX chat_list ON journal_chat_state(workspace_id, last_activity_at DESC, conversation_id);

CREATE TABLE journal_items (
  conversation_id TEXT NOT NULL REFERENCES journal_chat_state,
  item_id TEXT NOT NULL,
  ordinal INTEGER PRIMARY KEY AUTOINCREMENT,
  revision INTEGER NOT NULL DEFAULT 1,
  kind TEXT NOT NULL CHECK(kind IN ('message','turn','reply','work','result')),
  source_id TEXT NOT NULL,
  owner_fence INTEGER,
  turn_state TEXT CHECK(turn_state IN ('running','passed','failed','interrupted',
    'timed_out','no_output','inspection_required','modified','mismatch')),
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
  UNIQUE(conversation_id, item_id),
  UNIQUE(conversation_id, ordinal),
  CHECK((kind='turn') = (turn_state IS NOT NULL)),
  CHECK(kind!='turn' OR owner_fence IS NOT NULL)
) STRICT;
CREATE UNIQUE INDEX one_running_turn ON journal_items(conversation_id)
  WHERE turn_state='running';

CREATE TABLE journal_events (
  cursor INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id TEXT NOT NULL REFERENCES journal_chat_state,
  sequence INTEGER NOT NULL,
  saved_at INTEGER NOT NULL,
  changes_json TEXT NOT NULL CHECK(json_valid(changes_json)),
  UNIQUE(conversation_id, sequence)
) STRICT;

CREATE TABLE journal_queue_cards (
  conversation_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  state TEXT NOT NULL CHECK(state IN ('queued','held','claimed','cancelled','settled')),
  PRIMARY KEY(conversation_id, message_id),
  FOREIGN KEY(conversation_id, message_id) REFERENCES journal_items(conversation_id, item_id)
) STRICT;
CREATE INDEX ready_cards ON journal_queue_cards(conversation_id, position, message_id)
  WHERE state='queued';

CREATE TABLE journal_submission_attempts (
  conversation_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  attempt_no INTEGER NOT NULL CHECK(attempt_no > 0),
  turn_item_id TEXT NOT NULL,
  current INTEGER NOT NULL CHECK(current IN (0,1)),
  dispatch_state TEXT NOT NULL CHECK(dispatch_state IN ('pending','accepted','rejected','unknown')),
  dispatch_fence INTEGER NOT NULL,
  provider_receipt TEXT,
  PRIMARY KEY(conversation_id, message_id, attempt_no),
  FOREIGN KEY(conversation_id, message_id) REFERENCES journal_queue_cards,
  FOREIGN KEY(conversation_id, turn_item_id) REFERENCES journal_items(conversation_id, item_id)
) STRICT;
CREATE UNIQUE INDEX journal_submission_head ON journal_submission_attempts(conversation_id, message_id)
  WHERE current=1;
CREATE INDEX submission_recovery ON journal_submission_attempts(conversation_id, turn_item_id)
  WHERE current=1 AND dispatch_state IN ('pending','unknown');

CREATE TABLE agent_session_command_receipts (
  operation_id TEXT NOT NULL,
  caller_key TEXT NOT NULL,
  method TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  conversation_id TEXT REFERENCES journal_chat_state,
  status TEXT NOT NULL CHECK(status IN ('accepted','rejected','discarded')),
  result_json TEXT CHECK(json_valid(result_json)),
  rejection_json TEXT CHECK(json_valid(rejection_json)),
  recorded_at INTEGER NOT NULL,
  PRIMARY KEY(operation_id, caller_key),
  CHECK((status='accepted') = (result_json IS NOT NULL)),
  CHECK((status='rejected') = (rejection_json IS NOT NULL)),
  CHECK(status!='accepted' OR conversation_id IS NOT NULL)
) STRICT;
CREATE INDEX receipt_target ON agent_session_command_receipts(conversation_id, method, fingerprint);

CREATE TABLE conversation_runs (
  run_id TEXT PRIMARY KEY REFERENCES runs(id),
  conversation_id TEXT NOT NULL,
  objective_item_id TEXT NOT NULL,
  UNIQUE(conversation_id, objective_item_id),
  FOREIGN KEY(conversation_id, objective_item_id) REFERENCES journal_items(conversation_id, item_id)
) STRICT;
```

## Transaction boundaries

1. **Send.** Authenticate the caller and check read scope first. Derive the caller key from workspace, request namespace and actor. Compare method and fingerprint on replay. Recheck the binding, insert one message item and one queue card, advance the state row, append a change event and record the response atomically. A first send also creates the state row. Rejections can precede chat creation. Receipts contain references or safe error codes only.
2. **Claim.** In one write transaction verify lifecycle, grants, eligible message kinds, queue revision and ownership. Acquire the next fence for a new owner. Insert a running turn item, claim due cards and add their submission attempts. Recheck before provider delivery. A queue card holds ordering and eligibility. The submission records whether transport accepted the input. Neither confirms completion.
3. **Stream and settle.** Match the reply revision, exact running turn, stored owner fence and current chat highest fence in the same conditional write for each stream update and completion. Keep the [Fleet attempt outcomes](../../src/types.ts#L86-L89). Transport uncertainty belongs to the submission. Commit a change event containing IDs and revisions only. Settle the matching turn, update its cards and record the outcome together. A stale completion changes zero rows. After losing a writer, reconcile the exact attempt before assigning another. Never retry an unknown effect automatically.
4. **Retry.** After confirmed rejection or explicit reconciliation, clear the previous current flag and insert the next attempt in one transaction. Preserve the original caller receipt. A delayed acknowledgment must match the current attempt number, fence and pending state.
5. **Delegate.** Insert a work item, Run and link with the launch receipt in one transaction. Check item kind and workspace in Runtime. Keep the Run mailbox and [mutation receipts](../../src/store/db/schema/create-core-tables-sql.ts#L71-L79) unchanged. On authorized Run deletion replace the work item with a tombstone, discard affected receipts and remove the link before deleting the Run. Preserve unrelated chat items.
6. **Automate.** The rule occurrence pins an existing chat ID or allocates one on first admission. A chat action references the original message and tracks its attempts. A work action references its Run. A skipped occurrence needs neither. Use a separate stable operation key for result delivery. A passive result creates an item and change event without a queue card. Recheck audience before every delivery.
7. **Read and recover.** Read items by ordinal for initial display, then consume changes by sequence in a consistent snapshot. On a gap refresh a bounded page. Store a reader's position independently. A streaming revision must not reorder an item or count as another user message. Filter room membership before pagination. Recheck grants even for cached IDs.

The sketch covers chat tables only. Bindings, grants, read positions, attachments, rule occurrences, result delivery and backup manifests require their own integration tests. Preserve discarded request keys across backup restore. Extend the [Run-only idle check](../../src/store/db/backups.ts#L198-L200) to chat writers and uncertain attempts. Restore every journal table and link in foreign key order, preserve both cursor high-water marks and invalidate native ownership before resuming. Update [Run deletion](../../src/store/storage.ts) and [backup handling](../../src/store/db/backups.ts) together before rollout. Benchmark before adding Orca's [specialized indexes](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/main/native-chat/agent-session-journal/database/journal-domain-schema-001-indexes.ts).
