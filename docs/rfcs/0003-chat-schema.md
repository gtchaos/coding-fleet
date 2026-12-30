# RFC 0003 · Conversation storage and recovery

[RFC status](README.md) · [Product scope](0001-fleet-bots.md) · [RFC 0002 · Coordinator ownership](0002-conversations.md#who-coordinates) · [Storage study](0001-storage.md)

**B1 is the storage architecture.** Use one SQLite database plus private attempt logs. [Preliminary measurements](#offline-measurements) do not establish readiness for the default composer.

## Source and scope

**Keep everything needed to execute and settle a turn in `orchestration.db`.** This revises the [two-file proposal](https://github.com/gtchaos/coding-fleet/pull/240#issuecomment-8186455460). The [unread-input race](https://github.com/gtchaos/coding-fleet/pull/240#issuecomment-8188932508) is a reason to put the queue and the attempt in one transaction, not to introduce a second verdict on a worker's pass.

**Work modes in schema v7.** Store the profile preference and pin the expected Self or Workers mode in the transaction accepting the first input. Record a structured proposal with its reply. A proposal has no launch authority. Refuse older databases and snapshots without modifying them.

**Conversation settings in schema v6.** The first input pins its permission policy and timeout. Save an explicit change to the profile default in that transaction. Reject a stale default before accepting input. A title can change without changing the opening message or its receipt. Use a fresh profile and leave all older databases and snapshots untouched.

**Image inputs in schema v5.** Store each image with the input in the same profile transaction. Match retries by position, marker, media type and content digest. Read bytes only for the claimed turn, outside the writer transaction. History exposes marker numbers. Profile snapshots include the images. Start with a fresh profile and reject earlier schemas without writing to them.

**Implemented at [f871d0a](https://github.com/gtchaos/coding-fleet/commit/f871d0a).** [Schema v3](../../src/store/db/orchestration-connection.ts) includes [conversation tables](../../src/store/db/schema/create-conversation-tables-sql.ts) in ordinary profiles. A text input is its own receipt and queue entry. The [store](../../src/store/db/conversations.ts) records claims, complete replies, read positions and links to Runs. The tables below describe the target contract, including planned grants and events.

- **Host loss.** Recovery rechecks the exact attempt and dead controller. Release a pre-submit claim. Mark a possible submission uncertain; never retry on a timeout alone. The owner can explicitly abandon an uncertain or mismatched attempt. This does not undo an external effect or resend the input.
- **Profile recovery.** [Restore](../../src/store/db/backups.ts) treats Runs and Conversations as one snapshot. Active or uncertain turns prevent a restorable snapshot. Preserve spent request keys and sequence high-water marks, and fence inputs consumed after the snapshot. Restored Conversations are paused with native session bindings cleared. Reading history does not resume them. See [recovery tests](../../tests/conversations.test.ts).

| Fact | Owner |
| --- | --- |
| Conversation identity, bindings, grants, session ownership and generations | Orchestration |
| Accepted human input including its body, agent mail and required ACKs | Orchestration |
| Queue position, turn claim, submission state, consumption, retry, wake and caller receipts | Orchestration |
| Runs, attempts, reports needed for execution, decisions, evidence, results and tombstones | Orchestration |
| Final reply text, reader positions and item change events | Orchestration. Each is written once per turn or per read, and a reply must survive the loss of any display store. |
| Text of a reply in progress and its stream revisions | [Live host and private attempt log](#prototype-b) |

If a fact is needed to resume work, answer a delivery check or enforce a gate, it is not display data. For example, a leader's open question and its routing ID are durable execution state; the card is a view. Neither reading the card nor scrolling to the bottom acknowledges input. No scheduler, permission check or recovery job reads a UI cursor to decide what to execute.

## One queue per participant

Keep human input distinct from [agent mail](../../src/store/db/schema/create-core-tables-sql.ts#L21-L79) without a second delivery engine. Each addressable participant has one ordered input queue in orchestration. A queue entry references either a human instruction or agent mail, never both. **Answer** and **Follow up** address that queue directly. New human sends do not masquerade as agent mail.

| Operation | Transaction boundary in `orchestration.db` |
| --- | --- |
| Send | Recheck grants, expected binding and generation. Create the Conversation if absent. Commit input, queue entry, caller receipt and pending wake together. |
| Agent mail | Commit routing, ACK requirements and one queue reference per recipient. Provider acceptance is not an ACK. |
| Claim | Check eligibility and reserve one running turn per participant. Bind its inputs to the attempt and writer generation. Never mix incompatible grants, routes or trust levels. |
| Start work | Commit the approved objective, checked base, Run, origin link and receipt together. No extra chat turn. Start that Run’s fresh leader only after commit. |
| Settle | Check attempt, generation, unread input and required ACKs. Record outcome, input disposition, pending work and any execution-critical result together. Apply the same task checks when the leader implements. |
| [Merge](0002-conversations.md#publication-and-merge) | Before the request, reserve the bound attempt once. In a separate transaction record the reconciled outcome and any pending author notice. Retain delivery status separately. Restart must not replay the merge. |
| Delete a Run | After quiescence retire the link and affected request keys with removal. A stale card cannot revive work. |

Authenticate and recheck read scope before returning a receipt. Key by caller and request ID; compare method, target, generations, action, body, base and attachment digests. An identical authorized retry returns the original result even after Pause. Changed content conflicts. Keep definitive refusals, deleted keys and missing requests distinguishable.

Runtime derives provenance from the authenticated caller and typed action. Preserve [asked and the idle limit](../../src/store/rules.ts#L56-L63) for personal objectives, messages and explicit human decisions or publication permissions. A rule, agent, resume note or text claiming to be a person cannot earn another turn. Gate actions still use their own checks.

Keep model calls, file transfers and waits on other processes outside the write transaction. Recheck authorization before submission. Record rejection, acceptance or uncertainty against the exact claim. A crash after possible submission requires reconciliation, not automatic replay. Keep session `mismatch`; `modified` is a worktree check, not a chat outcome.

## A worker cannot pass over unread input

Serialize enqueue and [worker settlement](../../src/orchestration/workers.ts#L212-L216) on the same database writer. The unread check and the state change must use the same write transaction, not two calls on the same connection.

- **Enqueue first.** Stamp input with the current attempt at admission. If that attempt still owes a read, refuse the pass and preserve the input for recovery. A claim, display read or provider acknowledgment alone is not consumption. Keep the existing [owedMail](../../src/orchestration/protocol.ts#L323-L331) checks for agent instructions and replies.
- **Settlement first.** Later input for the participant cannot attach to the closed attempt. Queue it and persist a wake for the next eligible attempt. Reject an explicitly stale attempt target instead of redirecting it.
- **Crash on either side of commit.** Recover either the open attempt or the committed outcome and input dispositions. A duplicate completion cannot settle twice.

## Prototype B

### B1 · One database and private attempt logs

A normal text turn writes to SQLite at send, claim, submission and settlement. The [conversation host](../../src/orchestration/conversation.ts) streams deltas directly to viewers and keeps the text so far in memory for the current attempt. The private log keeps only the first [2,000 characters](../../src/orchestration/logs.ts#L62). Chunk size does not change the number of SQLite writes.

On reconnect, authorize the reader and prefer the committed reply. During submission the owning host can supply the full preview. Another host can read only the bounded prefix for that attempt. Label truncated previews in the UI. Never expose raw logs. Replace the preview with the complete final reply on settlement. Host loss can cost preview text. Never replay input to reconstruct it.

[Chat host tests](../../tests/live.test.ts) cover disconnect, log loss and failed writes. Retry only the pending state change. A Conversation saves the complete authorized answer even though today's [live](../../src/orchestration/live-leader.ts#L397) and [background](../../src/orchestration/leader.ts#L1136) Run leaders retain only the last 8,000 characters and [mail](../../src/orchestration/leader.ts#L786) caps the report again.

Publish committed changes by stable source ID and revision. Ignore stale updates. Filter before pagination. Use a stable insertion order and an opaque cursor scoped to audience and roster. Reauthorize on reconnect and refresh a bounded page on a gap. No projection grants access.

**B2 rejected.** A separate stream journal adds a writer and complicates recovery without relieving SQLite contention from deltas, which never enter SQLite. If full recovery of unfinished replies after host restart becomes mandatory, raise the log limit first and reopen B2 only if measurements isolate persistence of in-progress text as the bottleneck.

## Offline measurements

These historical B1 observations predate schema v3 and do not establish cutover readiness. Both local trials used simulated model streams. Each counted 2,336 turns including setup and found no missing or duplicate turns in the checked totals. The first trial (revision not recorded in the log) ran on the same host alongside the offline suite; its worst first-delta p95 was **509.15 ms**, above the 500 ms target.

The quieter [6816862](https://github.com/gtchaos/coding-fleet/commit/6816862) trial used Linux, Xeon Platinum 8124M, 8 CPUs, about 16 GB RAM, Node 24.24.0 and SQLite 3.54.1. Seed 1,000 turns, then compare before and after linking 24 Runs. For each case run 3 × 20 rounds with no concurrent stream, then four simulated streams in one host process with 1,024- or 16-character chunks. Replies had 8,192 characters. Each case also started 20 separate processes to read the latest reply and check pending work.

| Metric | Target p95 | Worst case p95 in quieter trial |
| --- | ---: | ---: |
| Send / claim / settle / history page | 100 ms each | 3.21 / 3.00 / 3.30 / 0.83 ms |
| Send to first stream callback | 500 ms | 49.26 ms |
| New process to verified history read | 2,000 ms | 160.46 ms |

A callback is not a rendered frame. A history read is not a full host restart. The loads differed. The cause of the first miss remains unknown.

### Long Run contention

In schema v4 the latest leader attempt stays in Run metadata for admission and recovery checks. Earlier attempts occupy ordered rows in the same database. [Prepare changed attempts](../../src/store/db/runs/leader-attempts.ts) and [compare mail](../../src/store/db/messages/message-insert.ts) before taking the SQLite writer. Check the Run revision and commit the entire edit together. Full Run reads can still load all attempts and mail.

Run `node scripts/long-run.ts` separately from the normal suite. The [diagnostic](../../scripts/long-run.ts) seeds a temporary profile with 1,024 leader attempts containing 4,096 ASCII characters each and 1,000 acknowledged messages. It measures 50 sends per case, retries every request and checks the receipts and total. For competing edits a second process signals after acquiring the writer. The script counts sends that start before that process returns from COMMIT.

Two Linux trials used the Xeon host and software above, first alongside the offline suite and then without it. Both revisions used B1. The leader case changed the latest attempt's token count and loaded all mail. All 50 sends per revision in each trial began before the writer returned from COMMIT in this case.

| Revision and load | Idle send p95 | Send p95 during leader edits | Writer held p95 | Mean writer process bytes per leader edit |
| --- | ---: | ---: | ---: | ---: |
| [aa65150](https://github.com/gtchaos/coding-fleet/commit/aa65150) · v3, suite running | 13.34 ms | 58.64 ms | 38.84 ms | 532,010 |
| v4, suite running | 7.63 ms | 21.41 ms | 15.24 ms | 16,224 |
| v3, suite stopped | 2.18 ms | 20.45 ms | 21.33 ms | 532,912 |
| v4, suite stopped | 2.38 ms | 6.21 ms | 2.44 ms | 12,866 |

Linux `wchar` includes IPC and other writes by the writer process. It does not measure physical disk traffic. The trials ran sequentially under changing load. Both met the 100 ms send target in this sample. Rendering, reconnect, Stop and sustained streams remain separate checks.

## Proof before enabling writes

**Remaining cutover checks.** Keep the [two-host regression](../../tests/conversations.test.ts): race a first send, settle, restart and retry with no Run. Require one input, one attempt, one final reply and the original receipt. Reject the same key with a different body.

1. **Publish the B1 workload before acceptance.** Record hardware, schema, profile size, concurrency, stream lengths, repetitions and thresholds for p95 latency, recovery time and history loss. Under the [coordinator rules](0002-conversations.md#who-coordinates), exercise a long chat without Runs, many linked Runs, concurrent streams from multiple processes, worker mail, Stop and reconnect. Include idle and competing load. Vary chunk size with identical final content. Record p95 send, dispatch, settlement, first visible text and reconnect times, writer waits, Runtime responsiveness, bytes written and missing or duplicated text.
2. **Measure long Run contention.** Report chat send p95 against the 100 ms target with a long engineering Run idle and while another process updates it. Record leader attempt and message counts, writer lock duration and bytes rewritten. If [Run metadata or mail](0001-fleet-bots.md#delivery-plan-and-exit-criteria) dominates, narrow the reads and writes within B1 and repeat. Hold cutover until the targets pass.
3. **Require correctness independently of speed.** With no Bot module, race both settlement orders, including outstanding ACKs. Interrupt around every commit, retry sends, fence stale completions and test genuine versus spoofed user input at the idle limit. Repeat on live and background paths. Disconnect during a long reply and reconnect to the same host. Remove the preview log and verify one complete settled reply, one receipt and no false pass or duplicate submission.
4. **Rehearse recovery.** Start from a fresh profile. Interrupt writes and test a corrupt snapshot, a deleted objective and a pending send. [Restore the profile](0001-storage.md#move-a-client-a-bot-or-a-host) and verify read positions, receipts, explicit resumption and no replay of settled input. A missing preview must not affect recovery.
