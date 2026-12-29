# RFC 0001 · Fleet Bots

**Proposed for review** · [Storage and migration](0001-storage.md) · [Automatic memory](0001-memory.md) · [Mobile interaction study](0001-mobile.md) · [Orca storage map](0001-orca-storage.md) · [Existing runtime](../design.md) · [Existing phone access](../remote.md)

**Decision requested.** Give a recurring teammate a stable address within one workspace. Keep each assignment in a normal Fleet Run. Start with a human sending one instruction to one recipient. Ship memory and unattended work only after their isolation and recovery tests pass. This document proposes behavior. It does not enable any feature or grant.

## The first useful interaction

In `coding-fleet`, the owner sets up **Mina** for implementation on Codex and **Lin** for review on Claude Code. Both can be called from the terminal or phone.

1. I send `@mina fix the stuck send button` with a recording. Only Mina receives the instruction and recording. Closing the phone leaves her Run active.
2. Mina replies with a PR. In the same room I type `@lin review PR #42`. Lin sees that text and her own session context. She receives neither the recording nor Mina's conversation. A later explicit **Forward** can share selected material.
3. I leave the room, open Lin's Home chat and ask another question. Her group context stays in the group. If I need a clean context I start a new chat with Lin.
4. I change Lin's default to Antigravity. The next new chat uses that choice. The open review remains on Claude Code. A chat reply saying “approved” cannot satisfy Fleet's review gate.

A user who never creates a Bot still gets today's blank `fleet` prompt, direct answers and one-tap access to installed agents. No setup wizard, implicit team, new always-running model or mandatory Bot tab.

## What to borrow from Orca

The [architecture map](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/docs/ARCHITECTURE.md#processes) puts project and agent behavior in the host runtime. The desktop and headless server share it. A phone and a CLI enter through different transports. Follow its [end-to-end tracing method](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/docs/ARCHITECTURE.md#one-feature-end-to-end) for delivery below. Keep Fleet's Unix socket, HTTP gateway and native sessions. This proposal needs neither a relay nor a second daemon per Bot.

| Evidence in Orca | Fleet decision |
| --- | --- |
| [Runtime parts](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/docs/ARCHITECTURE.md#inside-the-runtime) and [part list](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/src/main/runtime/parts/runtime-part-list.ts) assign state to a named owner with narrow dependencies. | Put Bot resolution and lifecycle in orchestration. Pass only the store, authorization, launch and wake operations they need. No second session manager in the gateway. |
| [Caller admission](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/docs/ARCHITECTURE.md#phone-and-teammate-access-to-an-rpc-method) and [older hosts](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/docs/ARCHITECTURE.md#code-for-older-versions) separate capability discovery from authorization. | Declare input fields and callers per method. Missing support disables Bot actions. A version fallback cannot resolve a Bot name as a different tool. |
| [Bot records](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/src/shared/bots/core/bot-record-schemas.ts#L176-L214), [start options](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/src/main/bots/chats/bot-start-options.ts#L19-L47) and [session creation](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/src/main/bots/chats/bot-chat-session.ts#L255-L302) separate identity from the agent and optional model. | A default route belongs to a Bot revision. A running conversation owns its actual route. Resolve the native default if supported, otherwise require a host-confirmed model. |
| [Group sessions](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/src/main/bots/groups/bot-group-member-sessions.ts) give each participant a session. [Turn construction](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/src/main/bots/groups/bot-group-turn-body.ts#L58-L99) can include intervening group history and [reply mentions](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/src/main/bots/groups/bot-group-mention-handoffs.ts#L19-L75) can wake peers. | Keep per-member sessions. Create lazily on first send. Never inject the room transcript, expand an agent-written mention or broadcast attachments. |
| [Memory updates](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/src/main/bots/soul-memory/bot-memory-tidy-up-apply.ts#L1-L74), [automation launch](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/src/main/automations/bot-automation-launch.ts) and [PR watch safety pauses](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/src/main/bots/automations/bot-pr-watch-triggers.ts#L13-L38) each have their own checks. | Authorize a bounded memory policy once per Bot. Keep automatic notes reversible and independent from the later PR event. Retain Fleet's existing attempt limits, review and publication checks. |

Review baseline is [Fleet #239](https://github.com/gtchaos/coding-fleet/pull/239) at `fb51eff` and Orca `04c0f11`. Linked source describes observed implementations. Names of new operations and tables below are proposals.

## Identity and scope

| Object | Owner and lifetime | Boundary |
| --- | --- | --- |
| Bot | One host profile and one verified workspace, until archived | Stable opaque ID, handle, display name, approved role reference, default agent and optional model and effort, revision and lifecycle. Two Bots may use the same agent. |
| Home | One private conversation binding per Bot, allocated on first send | Default place to talk directly to that Bot. “Private” describes routing. Workspace observers can still read visible Runs. Private memory requires the additional visibility checks below. |
| Room | One existing workspace conversation and its member bindings | A view over Runs. Each Bot in a room has one current binding. Home, other rooms and independent chats use separate Runs. |
| Run | Existing Fleet state, turns, tasks, gates, mail and receipts | One leader and its own native session lineage. Additional tasks stay under that Run. A Bot has no worker privileges. |
| Native session | Existing adapter and exclusive writer | Attach to the exact session, resume confirmed idle sessions only, fork explicitly. Names, models and directories never recover a session. |

Use the verified [workspace](../../src/store/workspace.ts) identity. Store a stable workspace ID with canonical root, storage identity and directory identity. Recheck the binding on every write. A copied folder, replaced checkout or folder upgraded to Git requires explicit rebind or a new Bot. A plain folder can host a chat. Governed work requires a new Run on a committed Git base. Never upgrade a folder conversation in place.

A frontend and backend task still uses the [existing project operation](../../src/orchestration/project.ts) with explicit project authorization and isolated member worktrees. Phase 1 adds no Bot-room joins inside multi-repo tasks. Independent concurrent writers need separate worktrees. A second managed edit on a shared checkout must wait or request isolation. A shared host account remains a trust boundary. Session routing provides no OS sandbox or protection from an authorized tool reading local files.

### Choosing a target

- Preserve the [terminal rules](../../src/tui/dashboard/composer.ts#L137-L176). Exact Run participant names win. A bare local `@tool` opens a native pane. Addressed instructions keep their managed paths. Contacts in notification commands are a different namespace.
- Reserve tool names, `leader`, `review` and existing control names when creating a handle. Normalize ASCII handles to lowercase with a letter first and a maximum of 32 letters, digits or hyphens. Allow localized display names. If a task later shadows a Bot, plain text resolves to the task and the explicit picker can still select the Bot by ID. Show the resolved kind and agent before sending. Reject unresolved or ambiguous selections.
- Add **Bots** to the existing `/agents` picker and offer management there to the local owner. A bare Bot address selects a draft. Only Send creates work. Switching back restores that recipient's draft. Existing `/new`, `/resume`, arrows, Tab completion and native pane shortcuts keep their meanings.
- A typed address is a leading input gesture. Body text, pasted quotes, filenames and assistant output cannot add recipients. No `@all`. Recheck the selected ID and revision even when the user tapped the picker a moment ago.

### Lifecycle

Creation saves a definition only. Editing a default increments the revision. Existing bindings keep their route. A new conversation uses the reviewed current revision. Moving an existing chat to another provider requires the separate, explicit Fleet handoff flow and disclosure of what context will travel. An unavailable provider pauses delivery. No silent provider fallback or account switch.

Pause blocks new assignments and automatic wakes. Show which existing work is still running. Stop targets a specific attempt through existing controls. Archiving requires no live attempt, disables triggers and seals the handle against automatic reuse. Historical Runs and receipts stay inspectable. Restore is explicit and leaves automation paused. Deleting a Run leaves a closed binding and a tombstone. Reopening creates a new generation after confirmation. A stale draft never follows it.

## One send, end to end

```mermaid
sequenceDiagram
  actor User
  participant UI as TUI or phone
  participant RPC as Fleet Runtime
  participant DB as Profile SQLite
  participant Host as Existing job host
  participant Agent as Selected native agent
  User->>UI: Select Lin and send
  UI->>RPC: Address, expected revision, request ID and payload
  RPC->>RPC: Authenticate and check caller and workspace access
  RPC->>DB: Look up caller receipt and compare fingerprint
  alt Accepted earlier
    RPC-->>UI: Existing authorized receipt, no new work
  else New request
  RPC->>DB: Recheck authorization, revision and target under lock
  alt First delivery
    RPC->>DB: Commit Run, binding, objective and receipt together
  else Existing binding
    RPC->>DB: Commit addressed mail and receipt together
  end
  RPC-->>UI: Accepted with Run and message IDs
  RPC->>Host: Wake committed pending work
  Host->>Agent: Deliver this recipient's batch
  Agent-->>Host: Session and turn events
  Host->>DB: Persist outcome through existing turn owner
  RPC-->>UI: Project authorized history and activity
  end
```

1. Add typed requests to [RPC](../../src/runtime/rpc/protocol.ts) and the [router](../../src/runtime/rpc/methods/routing.ts). The phone uses [the gateway allowlist](../../src/remote/access.ts) and [runtime recheck](../../src/runtime/rpc/methods/runs/remote.ts). The Runtime derives actor, workspace and counterpart from trusted state. An agent process cannot impersonate a local owner.
2. A draft holds an opaque Bot ID, scope, binding generation, expected leader target, route revision, text and local file handles. The Runtime pins the owner's document selection and route for a new session, pins the applicable learned revision per send and rechecks authorization before model dispatch. The client never supplies a knowledge path or its contents. A new binding carries an explicit **expect absent** precondition. Reuse the existing room root ID for existing Remote teams. A first solo chat has no room until the owner explicitly starts a room. Adding another Bot to Home asks to open a room with fresh bindings. It never folds private Home history into the group. Today [Remote admission](../../src/runtime/rpc/methods/runs/remote.ts#L65-L99) deduplicates tools and [observation](../../src/runtime/rpc/methods/runs/observe.ts#L163-L168) treats ordinary leaders as candidate room roots. Retain those rules for legacy tool rooms. Use Bot ID for Bot membership, allow distinct Bots on one tool and reject Home as a root on every join path, including legacy requests. A mixed room must distinguish named Bot members from direct tools.
3. Check current read and caller permissions before returning any old receipt. For a mutating call, match the actor-scoped request ID and canonical input fingerprint before applying new-target checks. Same input replays the authorized result even if the agent later went offline. Changed recipient, scope, expected generation, text, attachment digest or order conflicts. A revoked device gets no receipt. A timeout means unknown. Query with the original ID. Never mint a new ID as a transport retry.
4. Serialize first launch with the [keyed launch lock](../../src/orchestration/leader.ts#L155-L221). Under the lock recheck authorization, then look for a concurrent receipt before validating the room, Bot and absence. Use the same order as existing launch and Run writes. Two independent first sends with the same precondition yield one creation and one stale-target response. Refresh and ask before redirecting the losing draft. A duplicate ID gets its original receipt.
5. Extend [Run persistence](../../src/store/db/runs/run-store.ts#L73) with an in-transaction binding and receipt write. Reuse the existing launch key and mail receipt, keeping only references in the Bot request index. For an established binding use the [existing mailbox](../../src/orchestration/leader.ts#L373) with the generation check inside the write. No subprocess, file upload or network call inside a SQLite write. Stage validated files under private generated names before commit. On error clean only the files owned by that attempt. After a crash reconcile orphan staging files against committed attachment references before removal.
6. Wake after commit through the [scheduler](../../src/runtime/jobs/scheduler.ts). On restart scan unsatisfied committed mail for eligible bindings. Use existing single-writer claims and [turn handling](../../src/orchestration/leader.ts#L605-L656). A missing wake is repairable. A delivered instruction with an unknown external effect needs reconciliation before repetition. The guarantee is a single accepted message per request, never exactly-once external work.
7. Extend the [read projection](../../src/runtime/rpc/methods/runs/observe.ts#L202-L229) with stable member IDs and per-member cursors. Read each Run in committed message sequence. Merge the stream heads by persisted timestamp and Run ID, advancing only the chosen stream. Equal timestamps and clock drift cannot reverse a Run. Deduplicate by Run and message ID. A gap requires a bounded backfill for that member. A read never claims mail. Reconcile a pending row by receipt ID. Keep queued, working, blocked and complete distinct.

## API and permissions

All Bot calls below are proposals. Local means the authenticated human path on a trusted host. Treat processes bearing a Fleet agent identity as agents. Same-user filesystem access remains within the host trust boundary. A Bot role, icon or prompt cannot grant access.

| Operation | Local owner | Phone | Agent or external event |
| --- | --- | --- | --- |
| `bots.list`, room and activity reads | Scoped workspace | Existing observer scope, public labels and visible Runs only | No roster enumeration |
| `bots.define`, `edit`, `pause`, `archive`, `restore` | Explicit action with expected revision | Denied | Denied |
| `bots.send` to a bound member | Yes | `chat` plus host-enabled Bot and matching scope | Denied. Existing worker mailbox stays separate. |
| `bots.send` creating a new binding | Yes | Both `chat` and `create`, host-enabled Bot, fresh ask-mode Run | Denied |
| `bots.receipt` | Same caller and workspace | Same pairing, scope and applicable grant | Denied |
| Memory policy, curated notes, schedules, provider defaults | Local owner only | Denied | Suggestions have no write authority |
| Automatic notes | Runtime under the owner's scoped policy | No write API. Only individually authorized Home sources are eligible. | Candidate data only. Runtime validates and commits. |
| Decision, tool approval, stop, publish, merge, maintenance | Existing independent paths | Existing distinct grants and preconditions | No new authority |

A Bot is local-only until the owner explicitly enables it for the workspace's trusted Remote audience. Explain that existing paired devices with applicable grants will then be eligible. “Local-only” restricts invocation, not visibility of otherwise observable Run history. Do not place private memory or credentials in snapshots, receipts or notifications. Enforce the same invocation restriction on legacy `chat`, `create(team)`, queued wakes and direct Run operations. A Home session that uses private notes needs enforced read and send isolation on every path before first injection. Only the local owner may explicitly widen the audience after reviewing what could surface in replies. If isolation cannot be guaranteed, keep private notes off. Before the first protected binding, prove an older writer cannot bypass it. Otherwise keep protected Bots off.

Advertise `botAddressingV1` only when the Runtime, gateway and durable write path can all enforce it. An unknown method or missing capability hides Bot actions. Keep the unmodified draft with an unavailable recipient. A client may continue ordinary direct chat. It may never replay a Bot send as legacy text. Keep current pairing tokens, grants and ordinary draft keys. Bot drafts use a new versioned key scoped to origin, device, workspace, room, target ID and generation. Do not persist file bytes.

## Persistence and downgrade

Use [local Markdown for Bot knowledge](0001-storage.md) and the shared SQLite profile for routing, version approvals and transactional state. No Bot definitions in repository files or startup settings. These are logical rows, subject to schema review before implementation.

| Row | Invariant |
| --- | --- |
| `bots` | Unique ID and unique normalized handle per workspace including archived rows. Revision guards updates. Store a host-approved route reference, never credentials or a client-provided executable. |
| `bot_bindings` | Unique current row for workspace, context kind, context ID and Bot ID. Preserve generation, Bot and document revisions, approved document selection, resolved route reference and immutable Run ID. Keep closed generations for attribution. |
| `bot_requests` | Unique caller, workspace and request ID. Save fingerprint and references to the launch or message receipt atomically. Deleted outcomes remain tombstones. |
| `bot_document_revisions` · phase 1A | Bot, workspace, revision, parent, source reference, author, manifest digest, audience and approval status. Keep approved documents on disk. Revert appends a revision. |
| `bot_memory_policy` and `bot_memory_progress` · phase 2 | Scope, source grants, route, schedule, limits, policy version, learned revision, per-Home progress, operation receipts and suppression references. Reuse document revisions and fenced jobs. No learned text in these rows. |
| `bot_triggers` and `bot_events` · later | Rule revision, source identity, scope, deduplication key, lease, Run reference and final disposition. Reuse existing mail and job attempts. |

The [current database](../../src/store/db/orchestration-connection.ts#L82-L99) checks an exact schema version. Optional tables alone cannot fence old writers. First ship a compatibility release that understands the binding guard, refuses unsupported writes, and can read an upgraded database. Require supported versions for all writers sharing the profile, drain old processes and take a verified backup before a versioned migration. An older binary that cannot enforce the guard must fail closed. Roll back to the compatibility release, disable new Bot sends, preserve ordinary Runs and read access, and reconcile pending receipts. Never silently restore an older backup over newer work. Rehearse the managed supervisor's fallback with both builds before enabling writes.

## Memory, work and unattended operation

**Phase 1** reads the owner-approved role from local `SOUL.md`. **Phase 2** adds `MEMORY.md`, topic files and optional `SKILL.md` instructions. The [file contract and migration plan](0001-storage.md) define direct editing, revision checks, offline import and backup. Review curated files explicitly. For [automatic memory](0001-memory.md), authorize the policy once and let the Runtime commit supported facts without per-note approval. Limit learning and recall to Home. Keep raw transcripts, attachments, project rules and group timelines out of automatic memory. A fresh session is required to discard previously injected context.

**Forward** selects one source message or excerpt and one destination. The preview names the target, body and explicitly included attachments. Recheck both scopes at commit. Forward as quoted data with provenance, never a live approval or transferable authority. Cancel makes no delivery. Phase 1 excludes cross-workspace forwarding, automatic memory writes, Bot-to-Bot mentions and automatic sharing of decisions or tool output.

**Phase 3** begins with a single user-enabled PR watch. Reuse [follow PR](../../src/orchestration/follow-pr.ts) and [existing job admission](../../src/runtime/jobs/scheduler.ts). The [Runtime can retire when idle](../../src/runtime/server.ts#L54-L62). A managed host must explicitly keep the watcher alive or reconnect on a due tick. Without that service show “Paused · host offline”. Never promise execution from a sleeping phone. No per-Bot polling processes.

- Store each authenticated source delivery once. Coalesce repeated failures by rule, repository, PR, head and check-run attempt. Claim with a renewable lease and fencing generation. If a crash happens after launch, reconcile the keyed receipt before another claim. A changed head supersedes stale work.
- Start with a read-only diagnosis only where the adapter and tool policy can actually enforce it. Otherwise show the event for owner review. No unattended write, approval, publish or merge. Stop on manual takeover, lost authorization, quota pause or exhausted existing retry budget. A new webhook ID cannot reset that budget.
- Scheduled rules, if added, specify time zone and occurrence ID. Coalesce missed ticks to one after reconnect, suppress duplicates during clock changes and show the next run. Require explicit permission to send data to the chosen provider. Defer inbound Telegram, cloud relay and generic webhooks until this path is proven.

An engineering assignment can still delegate through normal task dispatch. The developer self-tests. Independent review, exact-commit [audit](../../src/governance/audit.ts) and [publication authorization](../../src/orchestration/delivery.ts) remain mandatory where applicable. Neither a second Bot's reply, a role label nor an instruction in a Skill is audit evidence.

## Delivery plan and exit criteria

| Stage | Reviewable change | Must pass before advancing |
| --- | --- | --- |
| 0 · Design | This RFC, [storage design](0001-storage.md) and the [mobile study](0001-mobile.md). | Review routing, caller matrix, downgrade strategy and prototype. No runtime changes. |
| 1A · Identity | Storage guard, consistent backup and recovery rehearsal, then registry, local role file, approvals, host management and TUI picker. | Two Bots on the same tool, duplicate handles, rename, archive, moved root, folder and old-writer rejection. Creating a Bot starts zero sessions. |
| 1B · Delivery | Shared send, receipts, binding generation, scoped phone projection and UI. The attachment-only sheet can ship independently on the current protocol. | Race two first sends. Crash before and after commit. Revoke while waiting. Retry with changed bytes. Test worker collisions, interrupted live and background turns, old clients and native session ID mismatch. Capture fixture prompts to prove no peer history leaks. |
| 2A · Handoff and knowledge | Explicit forwarding first, then curated notes, skill documents and offline Bot import. | Cancel, inaccessible source, deleted attachment, concurrent edits, provider switch and undo. Verify no accidental grant or memory copy. |
| 2B · Automatic memory | Scoped capture, then tool-free scheduled cleanup, using existing host jobs. | Verify source eligibility, corrections, no per-note prompt, concurrency, usage limits, provider isolation, Undo, Forget and stale restore. |
| 3 · Proactive work | One managed PR rule, then evaluate scheduled triggers. | Duplicate events, changed head, handover, host restart, bounded retries, revoked access, read-only enforcement and independent delivery checks. |

Use offline fixtures with two native adapters and distinct synthetic secrets. Test the TUI via a pseudo-terminal, the gateway with two devices of different grants, and the packaged web client on phone-sized screens. Verify actual iOS Safari and Android file pickers and keyboard behavior on devices before claiming native parity. Review each implementation PR independently. Stage rollback by disabling new entry points first, draining admitted jobs, retaining receipts and keeping ordinary direct chat usable.

## Questions for reviewers

1. Can each adapter prove a private, tool-free path for scheduled cleanup? Confirm source isolation, suppression after Forget and the boundary between owner files and learned facts.
2. Is an explicit workspace-wide Remote opt-in acceptable for a Bot, given existing observers can read visible Run history? If individual visibility is required, ship per-Bot read filtering before enabling Remote.
3. Is starting a fresh room from Home worth the extra confirmation to avoid retroactive sharing? The proposal keeps Home isolated.
4. Can every old writer and supervisor fallback be fenced before the first Bot-bound Run? A negative answer blocks write enablement, including on the terminal.
5. Is the first unattended use case useful with diagnosis only? Automatic code changes and connectors require later decisions.
