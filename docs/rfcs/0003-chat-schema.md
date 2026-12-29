# RFC 0003 · Conversation storage and recovery

[Product scope](0001-fleet-bots.md) · [RFC 0002 · Coordinator ownership](0002-conversations.md#who-coordinates) · [Profile and migration](0001-storage.md)

**Phase 0, prototype B.** Decide this together with RFC 0002. The invariant is fixed; the number of files is not. Start with one SQLite database and the existing attempt logs. Move the text of replies in progress to a separate journal only if the baseline misses agreed targets. Neither arm has been measured.

## Source and scope

**Keep everything needed to execute and settle a turn in `orchestration.db`.** This revises the [two-file proposal](https://github.com/gtchaos/coding-fleet/pull/240#issuecomment-8186455460). The [unread-input race](https://github.com/gtchaos/coding-fleet/pull/240#issuecomment-8188932508) is a reason to put the queue and the attempt in one transaction, not to introduce a second verdict on a worker's pass.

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

| Operation | One `orchestration.db` transaction |
| --- | --- |
| Send | Recheck grants, expected binding and generation. Create the Conversation if absent. Commit input, queue entry, caller receipt and pending wake together. |
| Agent mail | Commit routing, ACK requirements and one queue reference per recipient. Provider acceptance is not an ACK. |
| Claim | Check eligibility and reserve one running turn per participant. Bind its inputs to the attempt and writer generation. Never mix incompatible grants, routes or trust levels. |
| Start work | Commit the approved objective, checked base, Run, origin link and receipt together. No extra chat turn. Start the selected coordinator only after commit. |
| Settle | Check attempt, generation, unread input and required ACKs. Record outcome, input disposition, pending work and any execution-critical result together. |
| Delete a Run | After quiescence retire the link and affected request keys with removal. A stale card cannot revive work. |

Authenticate and recheck read scope before returning a receipt. Key by caller and request ID; compare method, target, generations, action, body, base and attachment digests. An identical authorized retry returns the original result even after Pause. Changed content conflicts. Keep definitive refusals, deleted keys and missing requests distinguishable.

Runtime derives provenance from the authenticated caller and typed action. Preserve [asked and the idle limit](../../src/store/rules.ts#L56-L63) for personal objectives, messages and explicit human decisions or publication permissions. A rule, agent, resume note or text claiming to be a person cannot earn another turn. Gate actions still use their own checks.

No model call, file I/O or wait on another writer inside a transaction. Recheck authorization before submission. Record rejection, acceptance or uncertainty against the exact claim. A crash after possible submission requires reconciliation, not automatic replay. Keep session `mismatch`; `modified` is a worktree check, not a chat outcome.

## A worker cannot pass over unread input

Serialize enqueue and [worker settlement](../../src/orchestration/workers.ts#L211-L215) on the same database writer. The unread check and the state change must use the same write transaction, not two calls on the same connection.

- **Enqueue first.** Stamp input with the current attempt at admission. If that attempt still owes a read, refuse the pass and preserve the input for recovery. A claim, display read or provider acknowledgment alone is not consumption. Keep the existing [owedMail](../../src/orchestration/protocol.ts#L321-L329) checks for agent instructions and replies.
- **Settlement first.** Later input for the participant cannot attach to the closed attempt. Queue it and persist a wake for the next eligible attempt. Reject an explicitly stale attempt target instead of redirecting it.
- **Crash on either side of commit.** Recover either the open attempt or the committed outcome and input dispositions. A duplicate completion cannot settle twice. There is no intermediate state in which a separate journal has closed a turn but the attempt is still open.

## Prototype B

### B1 · One database and attempt logs first

Keep final replies, reader positions and display changes in `orchestration.db`. Stream live and append deltas to the [private attempt log](../../src/orchestration/live-leader.ts#L306-L354), not to SQLite. On reconnect authorize the reader, prefer a committed reply and otherwise reconstruct a bounded preview from allowed events for the exact attempt, generation and offset. Never expose raw logs. A missing tail may lose preview text, never trigger a model call. Replace the preview once on completion.

The log keeps the first [2000 characters](../../src/orchestration/logs.ts#L62) of a reply. A live host also holds the [full text so far](../../src/orchestration/live-leader.ts#L352-L355) in memory and serves it to a reconnecting reader. A background turn or a restarted host has only the capped log until the turn settles. Mark such a preview as truncated. Decide with the targets whether that is acceptable or the cap must rise.

### B2 · Optional stream journal

Only if B1 misses the targets below, move the text of replies in progress to `journal.db` with a [dedicated writer](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/main/native-chat/agent-session-journal/journal-sql-worker-entry.ts#L1-L32). Store [append-only text tails](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/main/native-chat/agent-session-journal/text-tail/journal-text-tail.ts#L146-L156) and their stream revisions only. Final replies, reader positions and item changes stay in `orchestration.db`. Coalesce intermediate saves per item to at most one every 250 ms. On completion commit the final reply in orchestration and drop the tail. Do not save the same stream in the attempt log in this arm.

Publish after commit by stable source ID and revision. Ignore stale updates. No cross-file join, foreign key, synchronous acknowledgment or second input queue. Rebuild Run cards from authorized orchestration state. If the journal stalls, disappears or is corrupt, continue admission, dispatch, settlement, receipt lookup and recovery. The only loss is the preview of turns still in progress, as in B1. Every settled reply remains readable. Never re-execute a turn to repair a view.

In either arm, filter before pagination. Use a stable insertion order, separate revisions and an opaque cursor scoped to audience and roster. Reauthorize on reconnect and refresh a bounded page on a gap. No projection grants access.

## Proof before enabling writes

1. **Fix the comparison first.** Before running B1, publish the hardware, profile size, concurrency, stream lengths, repetitions and acceptable p95 latency, recovery time and history-loss bounds. Use the same recorded workload for both arms: a long chat without Runs, many linked Runs, concurrent streams, worker mail, Stop and reconnect. Compare with idle streams. Record p95 send, dispatch, settlement, first visible text and reconnect times, writer waits, Runtime responsiveness, bytes written and missing or duplicated text. Vary chunk size with identical final content.
2. **Require correctness independently of speed.** With no Bot module, race both settlement orders, including outstanding ACKs. Interrupt around every commit, retry sends, fence stale completions and test genuine versus spoofed user input at the idle limit. Repeat on live and background paths. In B2 take the journal offline mid-turn and restart without it. Require identical execution outcomes, one receipt and no false pass or duplicate submission.
3. **Choose the simpler passing arm.** If B1 meets the agreed targets, stop. Otherwise identify the bottleneck before running B2. Adopt B2 only if it addresses the miss, passes the same checks and justifies a second file to back up and recover. If neither passes, do not cut over. Run the workload under the [coordinator rules](0002-conversations.md#who-coordinates) of RFC 0002.
4. **Rehearse migration.** Drain old writers and outstanding deliveries. Preserve historical human messages, read positions, sequence high-water marks and receipts in place. Never requeue history. Switch new human input once across clients. Rehearse [upgrade and restore](0001-storage.md#move-a-client-a-bot-or-a-host), including a deleted objective and a pending send. No display backup can roll back execution.
