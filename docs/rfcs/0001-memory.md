# RFC 0001 · Automatic Bot memory

[Overview](0001-fleet-bots.md) · [File and backup contract](0001-storage.md) · Proposed phase 2

**Choose the policy once.** If I tell Mina in Home, “I prefer short PR summaries with a test result,” she can retain that preference without interrupting me. The next eligible Home turn can use it. If I later tell her I prefer more detail, a supported correction updates the note. My conversations with Lin and the team room receive neither statement.

## What Orca does

| Path | Observed behavior at Orca `04c0f11` |
| --- | --- |
| During chat | Its [Bot instructions](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/src/main/bots/workspaces/bot-home.ts#L217-L238) tell the agent to maintain a dated Markdown index. [Turn completion](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/src/main/bots/soul-memory/bot-turn-end-memory.ts#L120-L139) attributes file changes and records what a chat knows. A [later turn](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/src/main/bots/soul-memory/bot-turn-memory-update.ts#L1-L34) can receive changed lines and topic names. |
| Upkeep | [Orca documents](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/docs/site/content/docs/bots/index.mdx#L154) daily cleanup after 3 a.m. for Claude Code and Codex with new chats. Weekly and off settings are available. The [scheduler](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/src/main/bots/soul-memory/bot-memory-tidy-up.ts#L106-L167) can catch up after sleep. [Tidy now](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/src/main/bots/soul-memory/bot-memory-tidy-up-runner.ts#L84-L98) also works without new chats. |
| Sources | The [runtime](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/src/main/bots/soul-memory/bot-memory-tidy-up-runtime.ts#L122-L139) skips background sessions. Its [chat selection](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/src/main/bots/soul-memory/bot-memory-tidy-up.ts#L282-L307) includes owner messages and relevant replies. The [runner](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/src/main/bots/soul-memory/bot-memory-tidy-up-runner.ts#L191-L213) starts with a 24-hour lookback, then uses its saved position. |
| Compaction | A [tool-free run](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/src/main/bots/soul-memory/bot-memory-tidy-up-runner.ts#L1-L3) drafts a change. The [default prompt](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/src/main/bots/soul-memory/bot-memory-tidy-up.ts#L362-L376) asks for lasting owner facts, decisions and corrections. It merges duplicates and moves details to topics. [Budgets](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/src/main/bots/soul-memory/bot-memory-tidy-up.ts#L35-L51) target about 60 index facts, up to six net new facts and 20 filed lines per pass. There is also a [pilot format](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/src/main/bots/soul-memory/bot-memory-tidy-up-ops-prompt.ts#L1-L20) with numbered edits. |
| Recovery | Orca [checks incoming changes against current files](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/src/main/bots/soul-memory/bot-memory-tidy-up-draft.ts#L225-L240), [writes topics first](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/src/main/bots/soul-memory/bot-memory-tidy-up-apply.ts#L198-L211) and keeps [history separately](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/src/main/bots/soul-memory/bot-memory-history.ts#L1-L31). Undo can restore the index when available. A [guard](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/src/main/bots/soul-memory/bot-memory-readd-guard.ts#L1-L18) limits stale chats bringing back recently filed facts. |

## Fleet controls

- In the local Bot editor, offer **Automatic**, **Manual** and **Off**. Automatic is the suggested choice for a new compatible Bot. Confirm once when saving, alongside the source, audience, route, cost limit and schedule. Existing and imported Bots stay manual until enabled. Unsupported providers show the missing capability. No silent fallback.
- **Automatic** enables turn-end capture plus **Daily**, **Weekly** or **No scheduled cleanup**. **Tidy now** uses the same source limits and budget. **Manual** uses owner-curated notes and suspends learned-note writes and injection. **Off** suspends all long-term memory reads and writes. The role still applies. Preserve files and offer deletion separately. To stop using prior context, fence the affected session and require a fresh one.
- Within the selected policy, successful changes are quiet. One local **Memory** view shows the current index, last update, sources, diff, **Undo**, **Forget** and **Pin**. Pin copies selected wording into owner notes through the explicit edit path and retires the learned copy. No approval queue, chat banner or push for each fact. Show persistent failures once with a remedy. Remote Activity receives no memory excerpts.
- Scope the policy to a profile Bot ID, workspace generation, owner Home ID, source identities, audience and provider account/route. Start with local owner messages. A separately authorized paired device may contribute only if explicitly named as a trusted source by the local owner. An ordinary chat grant never suffices. Widening audience, changing route or adding a device requires a local decision. Revocation fences pending work and further use of its contributions until resolved. No retrospective ingestion on enable or re-enable.

### Scope and reset

The Bots module selects eligible evidence and validates typed edits under the owner's policy. The Runtime schedules work and supplies the [same admission checks](0001-fleet-bots.md#lifecycle) as interactive turns. The adapter delivers private input and reports a result. The store commits the revision, receipt and checkpoint together. The agent never writes an approved revision directly.

- A Home reset preserves the approved knowledge for the same owner, workspace generation, audience and route. Start a new source cursor. Allocate a fresh session on the next send. Reject late candidates, queued injections and cleanup writes from the retired conversation generation. Carry forward the suppression history for Undo and Forget.
- A workspace rebind retires the old policy. Manual files remain inactive until approved for the new workspace. Never transfer a learned head, credential, grant, checkpoint or pending job. A new policy starts from its activation point. Keep retired material out of automatic discovery.
- Personal notes stay in the authorized Home. A project convention learned there is a Home note. It cannot become a project rule or flow to workers, other private chats or rooms. Any broader recall requires a separately reviewed audience policy.

## What may be learned

**Allowed.** Short preferences about response language, format and level of detail, stable terminology, and project conventions or decisions stated directly by the owner. Keep one dated fact per line with a stable ID and source reference held by the Runtime. Label the text as context. A note cannot approve a tool, alter rights, disable a check, change a route or replace a project rule. Explicit current instructions win.

**Excluded.** Other chats and rooms, agent replies, forwarded or quoted passages, pasted documents, attachments, tool output, repository contents, credentials, personal identifiers, transient progress, approval requests and external events. Do not infer ownership from message text.

The host assigns trust labels and candidate IDs at admission. Limit candidates to standalone owner statements whose full subject, negation, conditions and scope are preserved. A model may select IDs only. For example, “I no longer prefer short replies” must never yield the fragment “prefer short replies”. Reject ambiguous attribution and fragments. Where authorship or boundaries are uncertain, skip the material. Apply the same exclusions before a background model call and before persisting a result. Filters are fallible. Treat the configured provider and the local machine as trust boundaries.

When evidence is weak, conflicting or outside policy, leave it out. No approval request. An explicit correction must identify the same fact and come from newer eligible evidence. A direct conflict with owner-curated files always leaves those files intact. Role, persistent instructions, skills, grants and automation rules are never learned.

## How a note becomes active

### At turn end

A verified adapter may return a bounded candidate with the existing completed Home turn through a structured, non-authorizing channel. Cite a host-issued candidate ID bound to the eligible message and complete statement. Never parse ordinary replies for hidden commands. No extra model call per turn. If this channel is unavailable, use the scheduled path only and show that capability. Cancelled, interrupted and failed turns produce no immediate write.

### At cleanup

Use the existing [job scheduler](../../src/runtime/jobs/scheduler.ts) and the shared [managed host](0001-fleet-bots.md#host-availability-and-automation) for scheduled upkeep. Show missed work as pending while offline. Manual cleanup may run on an interactive host. Start after 03:00 host local time with a stable per-Bot spread. Weekly runs on Monday. Persist the time zone and claim one occurrence per local date or week. Coalesce missed occurrences after wake. Skip paused, draining, archived, busy or quota-blocked Bots. A manual run and a scheduled one share a fenced single-writer claim. Never wake a model for an empty scheduled batch.

### Collect a bounded batch

Read eligible completed turns in committed message order after the last contiguous checkpoint, up to a frozen end. Preserve gaps for unsettled turns. Exclude pre-enable history and disabled intervals. Keep immediate captures idempotent without advancing the cleanup checkpoint past other turns.

Feed only eligible owner excerpts and applicable learned facts to a fresh, isolated, tool-free native call on the authorized route. No repository discovery, inherited session, tools, connectors, automatic skills or interactive permissions. Require a verified adapter and enforceable limits or skip the call. Show that scheduled work consumes provider usage. Start with one scheduled call per occurrence, a ten-minute timeout and a shared per-Bot usage ceiling including manual runs. Locked routes stay locked.

### Validate operations

Accept only typed add, replace, merge and file operations. Resolve IDs and source spans on the host. Reconstruct each fact from the complete host-selected statement with only whitespace, date and format normalization. Resolve contradictory candidates by source order, never completion time. Newer corrections supersede earlier evidence. Merge duplicates by keeping a supported line. File details under a validated topic slug. Reject invented text, unsupported removals, unsafe paths, secrets and over-budget changes.

Target 60 index facts, up to six new facts and 20 moves per batch within the [file limits](0001-storage.md). Carry overflow to later batches. Repeated invalid output pauses cleanup after bounded retries. No unrestricted model file writes.

### Commit once

Use the publication sequence below. Recheck policy, source grants, route, active lifecycle, workspace and conversation generations, lease generation and base revision. Discard a stale proposal without advancing the checkpoint. Acknowledge the attempt independently. Advance the checkpoint only through fully handled input, including explicit skips and valid no-ops. Leave failed or deferred input pending. Deduplicate on Bot, Home generation, source ID and fact identity across both paths. If a receipt already exists, reuse it. No replay of a model call with uncertain completion until reconciled. Restart and lease expiry cannot authorize stale writes.

### Apply on the next eligible turn

A new Home send pins the effective index and revision at admission. Include only verified new facts or supported correction deltas through a private adapter channel. Enforce a single ordered stream. Older queued sends keep their admitted version and can never run against a session already advanced past it. A revoked version blocks dispatch.

Track the Home cursor by Conversation, generation and event sequence across delegated Runs. Only eligible human messages contribute. Exclude automation inputs, result cards, Run mail and imported excerpts. Never replay the Home transcript into a fresh Run session.

Split chat batches at every binding generation, policy, audience, route or effective revision boundary, including retries and handoffs. Isolate revoked queued sends and let the owner cancel or explicitly resubmit after inspecting the new context. An adapter without safe deltas applies changes on a fresh session. The active turn never changes halfway through. Topic details remain on demand. No injection into rooms, other Bots or unattended PR work.

## Markdown ownership and recovery

The local editor owns `SOUL.md`, `MEMORY.md`, `memory/<topic>.md` and `skills/`. Automatic capture never rewrites them. A learned revision lives under `P/bots/<bot-id>/memory/auto/<revision-id>/` with `index.md`, optional `topics/<slug>.md` and a versioned `manifest.json`. These are private, readable Markdown files. Reserve `auto` from manual topics. Each published directory is immutable. Link to the active one in the local editor. Manual and automatic heads are independent. Neither an unreviewed manual edit nor an imported file can become active through cleanup.

Stage the complete next learned set and sync it using the [revision protocol](0001-storage.md). In one profile transaction select its manifest digest, source references, policy version, fact IDs, parent, receipt and checkpoint. Keep all note bodies on disk.

Enforce the combined file and prompt budgets with curated notes taking precedence. A digest mismatch quarantines that generation. Preserve local edits for inspection. Never read unverified bytes into a prompt. A failed or racing publication leaves the previous head intact. Prune unreachable staging files only after checking claims and backup readers. Include referenced learned generations in consistent backups. Portable export omits them by default. Import selected facts as inactive manual drafts.

**Undo** restores a prior set as a new revision without rewinding the checkpoint. **Forget** retires the fact, associated topics and source references from active use. Retain suppression metadata for both actions, including prior evidence IDs, aliases and normalized digests.

At Undo or Forget, atomically record the highest admitted source sequence for that fact and aliases in every contributing Home stream, including unprocessed turns. Invalidate outstanding proposals. Recheck this boundary inside publication even for late results. Reject older drafts, queued injections and re-extraction from retired sources. If alias matching cannot establish safety, exclude the entire outstanding pre-removal backlog for that scope.

Block reuse of sessions containing withdrawn context. A fresh explicit owner statement may reintroduce a forgotten preference. Old history, backups and provider transcripts can retain prior bytes. Restores follow the same revocation checks as manual documents.

## Required evidence

- Demonstrate an eligible preference learned without a confirmation, then a correction, duplicate, explicit pin, Undo and Forget. Verify the actual next prompt and an already queued send. Check another Bot, room, workspace and a phone with only chat permission.
- Test negated and conditional statements, a pending paraphrase surviving until after Forget, an older correction arriving late, and two queued messages with different revisions. Test empty nights, weekly boundaries, sleep, a repeated local hour, a busy host, revocation, rebind or Home reset during inference, manual versus scheduled contention, budget exhaustion and unsupported adapters. Count actual provider calls in fixtures.
- Race manual edits, first writes, topic moves, expired leases and crashes around both file and database publication. Test source forgery, unsupported operations, overflows, missing files and restored old backups. Assert no unapproved input, private notes in Activity, silent data loss or duplicate facts.
