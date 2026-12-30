# RFC 0003 · Conversation storage and recovery

[Product scope](0001-fleet-bots.md) · [RFC 0002 · Coordinator ownership](0002-conversations.md#who-coordinates) · [Storage study](0001-storage.md)

**Accepted: B1.** Use one SQLite database plus private attempt logs. B2 is an untested contingency for a measured streaming bottleneck, not a parallel implementation. [Preliminary measurements](#offline-measurements) do not establish readiness for the default composer.

## Source and scope

**Keep everything needed to execute and settle a turn in `orchestration.db`.** This revises the [two-file proposal](https://github.com/gtchaos/coding-fleet/pull/240#issuecomment-8186455460). The [unread-input race](https://github.com/gtchaos/coding-fleet/pull/240#issuecomment-8188932508) is a reason to put the queue and the attempt in one transaction, not to introduce a second verdict on a worker's pass.

**Implemented at [f871d0a](https://github.com/gtchaos/coding-fleet/commit/f871d0a).** [Schema v3](../../src/store/db/orchestration-connection.ts) includes [conversation tables](../../src/store/db/schema/create-conversation-tables-sql.ts) in ordinary profiles. A text input is its own receipt and queue entry. The [store](../../src/store/db/conversations.ts) records claims, complete replies, read positions and links to Runs. The tables below describe the target contract, including planned grants and events.

- **Host loss.** Recovery rechecks the exact attempt and dead controller. Release a pre-submit claim. Mark a possible submission uncertain; never retry on a timeout alone. The owner can explicitly abandon an uncertain or mismatched attempt. This does not undo an external effect or resend the input.
- **Profile recovery.** [Restore](../../src/store/db/backups.ts) treats Runs and Conversations as one snapshot. Active or uncertain turns prevent a restorable snapshot. Preserve spent request keys and sequence high-water marks, and fence inputs consumed after the snapshot. Restored Conversations are paused with native session bindings cleared. Reading history does not resume them. See [recovery tests](../../tests/conversations.test.ts).

| Fact | Owner in both arms |
| --- | --- |
| Conversation identity, bindings, grants, session ownership and generations | Orchestration |
| Accepted human input including its body, agent mail and required ACKs | Orchestration |
| Queue position, turn claim, submission state, consumption, retry, wake and caller receipts | Orchestration |
| Runs, attempts, reports needed for execution, decisions, evidence, results and tombstones | Orchestration |
| Final reply text, reader positions and item change events | Orchestration. Each is written once per turn or per read, and a reply must survive the loss of any display store. |
| Text of a reply in progress and its stream revisions | Presentation; [placement varies by arm](#prototype-b) |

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
- **Crash on either side of commit.** Recover either the open attempt or the committed outcome and input dispositions. A duplicate completion cannot settle twice. There is no intermediate state in which a separate journal has closed a turn but the attempt is still open.

## Prototype B

### B1 · One database and attempt logs first

Keep final replies, reader positions and display changes in `orchestration.db`. Stream live and append deltas to the [private attempt log](../../src/orchestration/chat.ts), not to SQLite. The current chat host shows previews only during submission and removes logs on cleanup or recovery. The reconnect target is to authorize the reader, prefer a committed reply and otherwise show a bounded preview from available events for the exact attempt, generation and offset. Never expose raw logs. A missing tail may lose preview text, never trigger a model call. Replace the preview once on completion.

The log keeps the first [2000 characters](../../src/orchestration/logs.ts#L62) of a reply. A live host also holds the [full text so far](../../src/orchestration/live-leader.ts#L352-L355) in memory. If a preview survives a restart, label any truncation. Never use it as the final reply. Today's [live](../../src/orchestration/live-leader.ts#L397) and [background](../../src/orchestration/leader.ts#L1136) leader paths retain only the last 8000 characters and [mail](../../src/orchestration/leader.ts#L786) caps the report again. Conversation turns instead settle with the complete authorized final answer. [Chat host tests](../../tests/live.test.ts) cover preview loss and failure to persist a completed reply. Retry persistence, not the model call.

### B2 · Optional stream journal

Only if B1 misses the targets below, move the text of replies in progress to `journal.db` with a [dedicated writer](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/main/native-chat/agent-session-journal/journal-sql-worker-entry.ts#L1-L32). Store [append-only text tails](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/main/native-chat/agent-session-journal/text-tail/journal-text-tail.ts#L146-L156) and their stream revisions only. Final replies, reader positions and item changes stay in `orchestration.db`. Coalesce intermediate saves per item to at most one every 250 ms. On completion commit the final reply in orchestration and drop the tail. Do not save the same stream in the attempt log in this arm.

Publish after commit by stable source ID and revision. Ignore stale updates. No cross-file join, foreign key, synchronous acknowledgment or second input queue. Rebuild Run cards from authorized orchestration state. If the journal stalls, disappears or is corrupt, continue admission, dispatch, settlement, receipt lookup and recovery. The only loss is the preview of turns still in progress, as in B1. Every settled reply remains readable. Never re-execute a turn to repair a view.

In either arm, filter before pagination. Use a stable insertion order, separate revisions and an opaque cursor scoped to audience and roster. Reauthorize on reconnect and refresh a bounded page on a gap. No projection grants access.

## Offline measurements

These are historical B1 observations, **not acceptance results for schema v3**. Both local trials used simulated model streams. Each counted 2,336 turns including setup and found no missing or duplicate turns in the checked totals. The first trial on [e16f5c0](https://github.com/gtchaos/coding-fleet/commit/e16f5c0) ran on the same host alongside the offline suite; its worst first-delta p95 was **509.15 ms**, above the 500 ms target.

The quieter [6816862](https://github.com/gtchaos/coding-fleet/commit/6816862) trial used Linux, Xeon Platinum 8124M, 8 CPUs, about 16 GB RAM, Node 24.24.0 and SQLite 3.54.1. Seed 1,000 turns, then compare before and after linking 24 Runs. For each case run 3 × 20 rounds with no concurrent stream, then four simulated streams in one host process with 1,024- or 16-character chunks. Replies had 8,192 characters. Each case also started 20 separate processes to read the latest reply and check pending work.

| Metric | Target p95 | Worst case p95 in quieter trial |
| --- | ---: | ---: |
| Send / claim / settle / history page | 100 ms each | 3.21 / 3.00 / 3.30 / 0.83 ms |
| Send to first stream callback | 500 ms | 49.26 ms |
| New process to verified history read | 2,000 ms | 160.46 ms |

A callback is not a rendered frame. A history read is not a full host restart. The loads differed, so the second run does not resolve the first miss or justify a second database.

## Proof before enabling writes

**Remaining cutover checks.** Keep the [two-host regression](../../tests/conversations.test.ts): race a first send, settle, restart and retry with no Run. Require one input, one attempt, one final reply and the original receipt. Reject the same key with a different body.

1. **Fix the comparison first.** Before the acceptance run on the current schema, publish the hardware, profile size, concurrency, stream lengths, repetitions and acceptable p95 latency, recovery time and history-loss bounds. Use the same recorded workload for both arms: a long chat without Runs, many linked Runs, concurrent streams from multiple processes, worker mail, Stop and reconnect under both idle and competing load. Compare with idle streams. Record p95 send, dispatch, settlement, first visible text and reconnect times, writer waits, Runtime responsiveness, bytes written and missing or duplicated text. Vary chunk size with identical final content.
2. **Require correctness independently of speed.** With no Bot module, race both settlement orders, including outstanding ACKs. Interrupt around every commit, retry sends, fence stale completions and test genuine versus spoofed user input at the idle limit. Repeat on live and background paths. In B2 take the journal offline mid-turn and restart without it. Require identical execution outcomes, one receipt and no false pass or duplicate submission.
3. **Choose the simpler passing arm.** If B1 meets the agreed targets, stop. Otherwise identify the bottleneck before running B2. Adopt B2 only if it addresses the miss, passes the same checks and justifies a second file to back up and recover. If neither passes, do not cut over. Run the workload under the [coordinator rules](0002-conversations.md#who-coordinates) of RFC 0002.
4. **Rehearse recovery.** Start from a fresh profile. Interrupt writes and test a corrupt snapshot, a deleted objective and a pending send. [Restore the profile](0001-storage.md#move-a-client-a-bot-or-a-host) and verify read positions, receipts, explicit resumption and no replay of settled input. No display backup can roll back execution.
