# RFC 0003 · Conversation storage and recovery

[RFC status](README.md) · [Product scope](0001-fleet-bots.md) · [RFC 0002 · Coordinator ownership](0002-conversations.md#who-coordinates) · [Storage study](0001-storage.md)

**B1 is the storage architecture.** Use one SQLite database plus private attempt logs. See the [schema v7 workload](#schema-v7-workload) for measured costs and remaining checks.

## Source and scope

**Keep everything needed to execute and settle a turn in `orchestration.db`.** This revises the [two-file proposal](https://github.com/gtchaos/coding-fleet/pull/240#issuecomment-8186455460). The [unread-input race](https://github.com/gtchaos/coding-fleet/pull/240#issuecomment-8188932508) is a reason to put the queue and the attempt in one transaction, not to introduce a second verdict on a worker's pass.

**Publication in schema v13.** Store the optional repository and publication mode on the rule. Resolve each Run through its immutable work link. Check the grant again in the transaction that claims a merge because revocation does not change the Run revision. Restoring a snapshot revokes the rule. Earlier profiles require their matching binary.

**Automated work in schema v12.** The work card can reference an Automation. Commit its Run, request receipt, optional fresh destination and any timer admission in the Run creation transaction. A crash before the wake can leave one queued leader. Reuse that Run. On a passing gate, keep the result passive and use the audit result item as the version for authorized delivery.

**Automation results in schema v11.** A rule may pin a second Conversation. The reply commits with one delivery record keyed by the immutable source item. A card references that source without copying its text. A missing card means delivery is pending. Recheck access on retry. Passive cards participate in history and read positions only.

**Scheduled automation in schema v10.** Use a fresh profile. The schedule stores its interval, optional check and commit, next slot and activation generation. Each `automation_occurrences` row records one reserved slot or a contiguous gap. Reservation advances the next slot in the same transaction. An interrupted check is never replayed. Admission links its exact input to the slot in the transaction that queues it. A lost wake reuses that input. Pause, revoke or reconnect fences an earlier activation. Keep process supervision until a check exits so a restore cannot race its writes. Restore revokes every rule.

**Manual automation in schema v9.** Use a fresh profile. Refuse earlier databases before writing and keep snapshots with their matching version. The `automations` table stores each immutable instruction once with its Conversation and revocation flag. One `conversation_items` row records an admitted occurrence, its request key and its position in the ordinary queue. The rule pins the originating Conversation and the destination policy. A fresh destination and its opening input commit together. The receipt identifies that exact destination on retry, even after a rename. Claim and submission check the rule, workspace, owner, native binding and Workers restrictions. A new-chat occurrence must be the first item in a distinct Conversation without a bound native session. The existing attempt and reply record the outcome. Restore pauses Conversations and revokes every saved rule in the same transaction, so an older snapshot cannot reauthorize a rule.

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

Serialize enqueue and [worker settlement](../../src/runtime/orchestration/workers.ts#L212-L216) on the same database writer. The unread check and the state change must use the same write transaction, not two calls on the same connection.

- **Enqueue first.** Stamp input with the current attempt at admission. If that attempt still owes a read, refuse the pass and preserve the input for recovery. A claim, display read or provider acknowledgment alone is not consumption. Keep the existing [owedMail](../../src/runtime/orchestration/protocol.ts#L323-L331) checks for agent instructions and replies.
- **Settlement first.** Later input for the participant cannot attach to the closed attempt. Queue it and persist a wake for the next eligible attempt. Reject an explicitly stale attempt target instead of redirecting it.
- **Crash on either side of commit.** Recover either the open attempt or the committed outcome and input dispositions. A duplicate completion cannot settle twice.

## Prototype B

### B1 · One database and private attempt logs

A normal text turn writes to SQLite at send, claim, submission and settlement. The [conversation host](../../src/runtime/orchestration/conversation.ts) streams deltas directly to viewers and keeps the text so far in memory for the current attempt. The private log keeps only the first [2,000 characters](../../src/runtime/orchestration/logs.ts#L62). Chunk size does not change the number of SQLite writes.

On reconnect, authorize the reader and prefer the committed reply. During submission the owning host can supply the full preview. Another host can read only the bounded prefix for that attempt. Label truncated previews in the UI. Never expose raw logs. Replace the preview with the complete final reply on settlement. Host loss can cost preview text. Never replay input to reconstruct it.

[Chat host tests](../../tests/live.test.ts) cover disconnect, log loss and failed writes. Retry only the pending state change. A Conversation saves the complete authorized answer even though today's [live](../../src/runtime/orchestration/live-leader.ts#L397) and [background](../../src/runtime/orchestration/leader.ts#L1136) Run leaders retain only the last 8,000 characters and [mail](../../src/runtime/orchestration/leader.ts#L786) caps the report again.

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
| [55c169a](https://github.com/gtchaos/coding-fleet/commit/55c169a) · v7, suite stopped | 2.38 ms | 10.31 ms | 4.14 ms | 15,242 |
| v8, suite stopped | 2.30 ms | 6.13 ms | 2.44 ms | 12,866 |

Linux `wchar` includes IPC and other writes by the writer process. It does not measure physical disk traffic. The trials ran sequentially under changing load. In both v7 and v8, all 50 sends overlapped a leader edit. For task edits with pending mail and all mail respectively, send p95 was 9.72 ms and 10.91 ms on v7, then 7.91 ms and 6.09 ms on v8. All cases met the 100 ms target.

### Schema v7 workload

Run the [Conversation diagnostic](../../scripts/conversation-load.ts) [separately from other tests](../development.md#test-locally). These local trials used the Linux Xeon host described above, Node 24.24.0 and SQLite 3.54.1. The baseline used the Runtime at `55c169a`. Only the agent protocol peer is simulated.

- Seed one Conversation with 1,000 turns and three with one turn each. Before and after linking 24 Runs to the long Conversation, run 20 rounds each with one host and 1,024-character chunks, then four hosts and either 1,024- or 16-character chunks. With links, post and acknowledge worker mail in a separate Run during each round.
- Each 8,192-character reply pauses at 4,096. Drop the viewer, open a new socket, verify the prefix beyond the 2,000-character preview, then verify the entire stream, saved text and retry receipt. Require exactly 1,363 settled attempts and replies, followed by 20 successful Stops. With `--reopen`, wait for the host process to exit after each reply. The Runtime stays up.
- Measure from send until receipt, input at the simulated agent and first nonempty client callback. Measure settlement from the final agent event batch to the client's settlement notice. Time a 20-item history page, an unchanged linked-Run poll, a reconnect through prefix verification and a fresh client process verifying the last reply. The script checks both the long Conversation alone and all hosts together. The poll runs only on the long Conversation.

Each cell gives the highest p95 in milliseconds across the six cases and both sample groups.

| Trial | Send | Dispatch | First callback | Reconnect | Settle | History | Poll | Stop | New client |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Diagnostic target | 100 | 500 | 500 | 2,000 | 100 | 100 | 100 | 500 | 2,000 |
| Continuous | 36.60 | 106.98 | 137.90 | 13.15 | 18.19 | 12.81 | 11.05 | 26.53 | 251.46 |
| Reopen, TypeScript | 30.99 | **525.02** | **566.10** | 23.80 | 30.27 | 21.62 | 11.73 | 27.04 | 253.49 |
| Reopen, temporary Node compile cache | 29.37 | 273.79 | 305.36 | 13.52 | 17.99 | 13.66 | 8.01 | 26.83 | 128.60 |
| Reopen, compiled JavaScript | 27.45 | 258.19 | 292.13 | 10.32 | 21.06 | 13.09 | 8.90 | 27.16 | 130.72 |

All four trials verified the full stream, history, receipts, counts and Stops. In the continuous trial the long Conversation alone reached 20.81 ms send p95. The main database ended at 24,547,328 bytes. Over the last 20 seed turns, 80 uncontended writes had p95 writer acquisition of 0.02 ms and hold time of 2.83 ms. Mean process `wchar` was 202,839 bytes per seeded turn. The separate long Run trial above measures contention.

**The TypeScript baseline missed the restart target.** With four fresh hosts and 16-character chunks, the long Conversation's first callback took 566.10 ms p95 without links and 550.38 ms with 24 links. Dispatch alone exceeded 500 ms in both cases, before any reply text existed. The diagnostic failed on this baseline.

The baseline comparisons used a fresh temporary `NODE_COMPILE_CACHE` directory or JavaScript emitted with the [npm compiler options](../../tsconfig.npm.json) including the diagnostic. Each restart trial checked for 20 or 80 distinct host PIDs per case and waited for 360 host exits in total. The earlier cache comparison set the environment variable for the entire diagnostic, including its simulated agents and new clients.

**TypeScript host startup.** The [Runtime](../../src/runtime/rpc/methods/conversation.ts) now creates a private temporary directory on demand for Node's compile cache. The [host](../../src/runtime/orchestration/conversation-host.ts) removes the temporary setting before launching the native CLI. A caller's explicit cache directory or opt-out takes precedence. The compiled npm build skips Fleet's cache. No database, session or reply is stored there. Normal Runtime exit removes the directory. A forced exit can leave files behind, which a new Runtime never reuses.

All three repeats passed on the same machine with the same workload and thresholds. The previously failing long Conversation with four hosts and 16-character chunks reached the first callback at 281.14 ms p95 without links and 303.25 ms with 24 linked Runs.

| Repeat | Send | Dispatch | First callback | Reconnect | Settle | History | Poll | Stop | New client |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Reopen, TypeScript | 26.02 | 277.21 | 308.80 | 31.43 | 23.97 | 16.72 | 15.47 | 26.96 | 250.18 |
| Continuous, TypeScript | 37.71 | 83.65 | 114.91 | 12.84 | 14.26 | 13.43 | 10.03 | 26.76 | 246.29 |
| Reopen, compiled JavaScript | 24.41 | 245.39 | 279.19 | 10.06 | 24.26 | 12.19 | 8.05 | 26.83 | 130.11 |

The TypeScript restart trial verified 360 host exits against one Runtime. The first host starts with an empty cache. These results cover repeated host startup and do not establish a latency bound for the first launch of Fleet.

### Schema v8 repeat

The TypeScript restart workload passed on the same machine with the offline suite stopped. The existing workload measures ordinary messages. It verified 1,363 settled turns, 360 host exits and 20 Stops.

| Repeat | Send | Dispatch | First callback | Reconnect | Settle | History | Poll | Stop | New client |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Reopen, TypeScript, v8 | 29.62 | 282.88 | 317.71 | 26.87 | 37.24 | 17.87 | 14.05 | 26.51 | 255.76 |

The callback measures delivery to a client. A fresh client reads saved history without restarting the Runtime. The [terminal tests](../../tests/live.test.ts) separately check startup, streaming, scrolling and completion. These trials do not measure real provider latency, a full host machine restart or a sustained deployment.

## Proof before enabling writes

**Regression and release checks.** Keep the [two-host regression](../../tests/conversations.test.ts): race a first send, settle, restart and retry with no Run. Require one input, one attempt, one final reply and the original receipt. Reject the same key with a different body.

1. **Publish the B1 workload before acceptance.** Record hardware, schema, profile size, concurrency, stream lengths, repetitions and thresholds for p95 latency, recovery time and history loss. Under the [coordinator rules](0002-conversations.md#who-coordinates), exercise a long chat without Runs, many linked Runs, concurrent streams from multiple processes, worker mail, Stop and reconnect. Include idle and competing load. Vary chunk size with identical final content. Record p95 send, dispatch, settlement, first visible text and reconnect times, writer waits, Runtime responsiveness, bytes written and missing or duplicated text.
2. **Measure long Run contention.** Report chat send p95 against the 100 ms target with a long engineering Run idle and while another process updates it. Record leader attempt and message counts, writer lock duration and bytes rewritten. If [Run metadata or mail](0001-fleet-bots.md#delivery-plan-and-exit-criteria) dominates, narrow the reads and writes within B1 and repeat. Hold cutover until the targets pass.
3. **Require correctness independently of speed.** With no Bot module, race both settlement orders, including outstanding ACKs. Interrupt around every commit, retry sends, fence stale completions and test genuine versus spoofed user input at the idle limit. Repeat on live and background paths. Disconnect during a long reply and reconnect to the same host. Remove the preview log and verify one complete settled reply, one receipt and no false pass or duplicate submission.
4. **Rehearse recovery.** Start from a fresh profile. Interrupt writes and test a corrupt snapshot, a deleted objective and a pending send. [Restore the profile](0001-storage.md#move-a-client-a-bot-or-a-host) and verify read positions, receipts, explicit resumption and no replay of settled input. A missing preview must not affect recovery.
