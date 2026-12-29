# RFC 0001 · Fleet Bots

**Proposed for review** · [Storage and migration](0001-storage.md) · [Automatic memory](0001-memory.md) · [Mobile interaction study](0001-mobile.md) · [Orca storage map](0001-orca-storage.md) · [Existing runtime](../design.md) · [Existing phone access](../remote.md)

**Decision requested.** Give a recurring teammate a stable identity in one host profile. Authorize its work separately in each workspace, with one active workspace per Bot in the first release. Keep Bots optional inside the shared Fleet Runtime. Every managed chat uses an ordinary Run, even when the leader answers directly. Start with one human sending to one recipient. Defer automatic memory and unattended work until their isolation and recovery tests pass.

[Module boundaries](#module-boundaries) · [Identity and scope](#identity-and-scope) · [Lifecycle](#lifecycle) · [One send](#one-send-end-to-end) · [Exit criteria](#delivery-plan-and-exit-criteria)

## The first useful interaction

In `coding-fleet`, the owner sets up **Mina** for implementation on Codex and **Lin** for review on Claude Code. The owner enables both Bots for paired phones in this workspace and starts a room with them.

1. I send `@mina fix the stuck send button` with a recording. Only Mina receives the instruction and recording. Closing the phone leaves her Run active.
2. Mina replies with a PR. In the same room I type `@lin review PR #42`. Lin sees that text and her own session context. She receives neither the recording nor Mina's conversation. A later explicit **Forward** can share selected material.
3. I leave the room, open Lin's Home chat and ask another question. Her group context stays in the group. If I need a clean context I start a new chat with Lin.
4. I change Lin's default to Antigravity. The next new chat uses that choice. The open review remains on Claude Code. A chat reply saying “approved” cannot satisfy Fleet's review gate.

A user who never creates a Bot still gets today's blank `fleet` prompt, direct answers and one-tap access to installed agents. No setup wizard, implicit team, new always-running model or mandatory Bot tab.

## Module boundaries

The Runtime assembles two entry paths. A direct question can stay with one leader. Both paths share the same execution and delivery rules.

```text
TUI / CLI / Remote gateway
          │
          ▼
Runtime RPC · authenticate caller, check operation and workspace
          ├── Direct chat ────────────────────────────────┐
          └── Addressed chat → Bots · resolve binding ────┤
                                                          ▼
                              Orchestration · Run, leader, mailbox
                                  ├── Direct answer or worker dispatch
                                  ├── Session ownership → native adapter
                                  └── Governed delivery → audit and gate

Shared by both paths · Store owns transactions, Runtime schedules committed work
```

The Bot identifies the recipient. The leader decides how to do the work in this Run. A worker owns one assignment. Sending to Lin for a second opinion opens or continues Lin’s Run. To obtain independent review evidence for Mina’s Run, use the normal review assignment and audit in Mina’s Run. Lin’s reply cannot satisfy that gate.

| Owner | Decisions and state | Interface to its neighbors |
| --- | --- | --- |
| TUI, CLI, Remote | Drafts, recipient selection, progress and receipt recovery | Submit typed intent. Render only authorized views. Never open the database or resolve a handle again on retry. |
| `src/runtime/` | RPC admission, dependency wiring, host scheduling and recovery entry points | Authenticate the caller, supply scoped operations and launch jobs after commit. Install the same checks in live and detached hosts. |
| `src/bots/` (proposed) | Definitions, workspace access, conversation bindings, lifecycle and knowledge selection | Resolve one target, validate its scope and use existing Run operations. Consume committed outcomes by ID. No second inbox, session manager or worker loop. |
| `src/orchestration/` | Run, turn, mailbox, task, dispatch, [single writer](../../src/orchestration/session.ts), retry and wake policy | Start or continue a Run, check admission at claim, settle attempts and emit receipts. No Bot roster, memory files or connector rules. |
| `src/agents/` and `src/terminal/` | Provider capabilities, process control, protocol translation and PTY | Deliver the authorized input to the exact session. Report identity and outcome. Never select a different route on failure. |
| `src/governance/` and [delivery](../../src/orchestration/delivery.ts) | Independent review, audit of the integrated commit and authorization to publish | Recheck evidence at the action. Every entry path uses the same checks. |
| `src/store/` | SQLite constraints, revisions, receipts and consistent snapshots | Persist the decision made by the owning module in the same transaction as the Run or mail. Keep agent calls and scheduling outside writes. |

### Dependency rules

- Runtime wires Bots to the existing launch, send, read and wake operations. Keep the dependencies explicit and small. Orchestration, Store, Governance and adapters must not import `src/bots/`. Keep UI and transport types outside Bots. Use ordinary function calls within each host. No plugin framework, extra database or daemon per Bot.
- A Run bound to a Bot or a new room is protected. It carries an immutable binding reference. The shared write and turn paths require a current authorization check for that reference. Runtime supplies the check for each host. Load the reference from trusted storage even for a direct Run ID. A missing handler or unknown binding blocks new work and protected reads, including fallback through legacy RPC. Continue to accept authenticated settlement for the exact attempt. Ordinary Runs require no Bot registry or knowledge files.
- Keep extensions at their owners. A new provider adds an adapter capability. A new client uses the same RPC. A future trigger submits a scoped request with its own source identity, never a fabricated human chat. None needs its own execution loop.

## What to borrow from Orca

Fleet baseline [#239](https://github.com/gtchaos/coding-fleet/pull/239) at `fb51eff`. The architecture links below pin Orca `de5bc7c`. The [storage survey](0001-orca-storage.md) and interaction studies retain their original snapshot. The right column records Fleet design choices.

| Evidence in Orca | Fleet decision |
| --- | --- |
| [Runtime parts](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/main/runtime/parts/runtime-part-list.ts#L59-L92), [conversation wiring](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/main/runtime/parts/conversation-parts.ts#L28-L69) and [Bot dependencies](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/main/runtime/agent-session/runtime-bots-contract.ts#L103-L125) put Bots and orchestration in distinct parts with some callbacks between them. | Keep separate owners inside the same Runtime. Supply the narrow checks above without reverse imports into the core. |
| [RPC caller rules](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/docs/ARCHITECTURE.md#L134-L143) specify which callers can use each operation. | Advertise capabilities separately from authorization. An unsupported client cannot turn a Bot send into a legacy chat. |
| [Profile persistence](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/main/persistence/loading-store/bot-state/bot-persistence.ts#L22-L30) and [Bot records](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/shared/bots/core/bot-record-schemas.ts#L174-L184) distinguish the Bot's folder from its [optional project and current chat](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/shared/bots/core/bot-record-schemas.ts#L257-L270). | Keep identity stable across a rebind. Grant workspace access separately. Fleet runs agents in the authorized checkout and keeps knowledge outside it. |
| [Home operations](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/main/bots/chats/bot-chat-session.ts#L88-L155) serialize creation, send and reset by Home. [Replacement](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/main/bots/workspaces/bot-home-lifecycle.ts#L97-L147) checks that the old session stopped and can carry queued messages across. | Use durable generation checks across processes. Keep pending sends on their original generation for inspection. Never move them automatically. |
| [Room identity](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/shared/bots/groups/bot-group.ts#L65-L102) is distinct from [member sessions](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/main/bots/groups/bot-group-member-sessions.ts#L1-L32). | Use a stable room ID and allocate each member's Run lazily. Only an explicit Forward shares selected material. |
| [Memory upkeep](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/main/bots/soul-memory/bot-memory-tidy-up-apply.ts#L45-L74) checks a draft against its input. | Validate the source and current revision at publication. Keep owner edits separate from automatic notes. |
| [Automation launch](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/main/automations/bot-automation-launch.ts#L261-L286) checks admission again at delivery. [PR watches](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/main/bots/automations/bot-pr-watch-triggers.ts#L31-L58) retain the head and reason for a pause. | Recheck a queued request before execution, including on live turns and restart. Keep PR diagnosis read-only. |

## Identity and scope

| Object | Stable reference | Lifetime and authority |
| --- | --- | --- |
| Bot | Profile + opaque Bot ID | Owns display name, role source, revision, lifecycle and default route. Renaming, resetting Home or replacing a checkout leaves this ID intact. |
| Workspace binding | Bot ID + verified workspace ID + workspace generation | Owns the local handle, allowed route, document selection and Remote opt-in. At most one active workspace per Bot in v1. Knowing a Bot ID grants no access. |
| Conversation | Workspace + kind + context ID | Home has one address per Bot and workspace binding for the owner. An independent chat gets its own ID. A room has its own ID, title and membership. None needs a live native process. |
| Conversation binding | Workspace + context + recipient kind and ID + conversation generation | At most one current Run per recipient, allocated on first send. Bot recipients also pin their workspace binding. Each Run pins its effective route and approved context. Retain older generations for attribution. |
| Run | Existing immutable Run ID | One leader, its own native session lineage, tasks, gates, mail and receipts. Closing a Run only retires its binding. |
| Native session | Tool + native storage scope + confirmed session ID | Attach first, resume confirmed idle sessions under the existing writer claim, fork explicitly. A name, model or checkout cannot recover a session. |

Verify the [workspace](../../src/store/workspace.ts#L15-L39) by canonical root, storage identity and directory identity on every write and before execution. Linked worktrees can share Git storage. A path, handle or Git common directory alone cannot identify the target. A plain folder supports chat. Governed work requires a new Run on a committed Git base. Never upgrade a folder conversation in place.

**Rebinding.** A replaced checkout, a move or a folder converted to Git requires a local decision. Quiesce the old scope, then retire its workspace generation and create a fresh one atomically. Keep the Bot ID and the original knowledge files. Require fresh approval of the route, role and audience. Start a new Home with Remote, learned recall and triggers off. Old grants, draft targets, sessions, queued work and checks never transfer. Keep authorized old receipts and history under the original scope.

**Future workspaces.** Adding a second workspace later would relax the one-active-binding constraint and require explicit workspace selection. Each binding would keep independent permissions, Home, history and memory. Cross-repository work today still uses the [project operation](../../src/orchestration/project.ts) with explicit authorization and isolated member worktrees. Phase 1 adds no Bot-room joins inside multi-repo tasks. Concurrent edits require separate worktrees or serialization. Session routing provides no OS sandbox against tools running under the same host account.

### Rooms and compatibility

A room projects authorized messages from its members' Runs. Removing or archiving the first member leaves the room and the other members intact. An empty room has no delivery target. Each member has a conversation generation, even before its first send. Advance it on removal and never reuse it on rejoin. Check current visibility for every historical read, including previews, notifications and activity counts. Earlier membership conveys no access.

Keep [legacy Remote teams](../../src/runtime/rpc/methods/runs/remote.ts#L65-L99) and their [root Run projection](../../src/runtime/rpc/methods/runs/observe.ts#L163-L168) unchanged. Use a distinct room ID for new Bot rooms. To add Bots to a legacy team or Home, confirm a new room with fresh bindings. Keep the original history in place. Reject attempts to join a protected Run through a legacy method. Mixed rooms preserve the existing eight-member limit. A Bot member requires its own active workspace binding. A direct tool member uses the room workspace and ordinary tool authorization. Two Bots on the same tool still have different identities. Joining grants no access to other members’ Runs.

### Choosing a target

- Preserve the [terminal rules](../../src/tui/dashboard/composer.ts#L137-L176). Exact Run participant names win. A bare local `@tool` opens a native pane. Addressed instructions keep their managed paths. Contacts in notification commands are a different namespace.
- Reserve tool names, `leader`, `review` and existing control names when creating a handle. Normalize ASCII handles to lowercase with a letter first and a maximum of 32 letters, digits or hyphens. Allow localized display names. If a task later shadows a Bot, plain text resolves to the task and the explicit picker can still select the Bot by ID. Show the resolved kind and agent before sending. Reject unresolved or ambiguous selections.
- Add **Bots** to the existing `/agents` picker and offer management there to the local owner. A bare Bot address selects a draft. Only Send creates work. Switching back restores that recipient's draft. Existing `/new`, `/resume`, arrows, Tab completion and native pane shortcuts keep their meanings.
- A typed address is a leading input gesture. Body text, pasted quotes, filenames and assistant output cannot add recipients. No `@all`. Recheck the selected ID and revision even when the user tapped the picker a moment ago.

### Lifecycle

Creating or selecting a Bot starts zero sessions. Changing a default increments the definition revision. New bindings use a reviewed route. Existing bindings keep their route while authorized. Switching provider in an open conversation requires an explicit handoff with a preview of the transferred context. An unavailable account or provider pauses execution. Never fall back silently.

| Local action | New work | Already accepted work |
| --- | --- | --- |
| Pause | Reject new sends, triggers, maintenance, turns and dispatch attempts. | Hold queued mail. Show running attempts and record their outcomes. Do not kill a process or start a follow-up. |
| Drain | Close admission and persist a cutoff for each current binding. | Finish only work authorized before the cutoff. Allow its bounded completion turns while grants still hold. No new assignment, automatic retry or publication. Pause when settled or when the deadline expires. Surface unresolved gates, unknown effects and live attempts. |
| Stop | Target the exact Run and attempt through existing controls. | Record the stop request. Confirm termination before releasing ownership. An uncertain stop stays visible. Other members continue. |
| Resume | Require a current owner decision and recheck the binding, route, grants and limits. | Reconcile and wake still-eligible mail. Keep stale, revoked or uncertain work held for inspection. |
| Archive / restore | Archive only after quiescence. Reserve the handle and disable triggers. Restore paused. | Retain history, receipts and closed bindings. Require explicit reactivation. |

Pause and Drain are alternative ways to close admission. Persist the transition under the same guard as new work. Drain records the IDs of eligible messages and attempts. Allow completion events only when they refer to those IDs. A blocked gate stays visible and receives no automatic answer. Never use wall time alone to decide eligibility. An expired deadline cannot prove a process exited. Quiescence requires no live or uncertain owner and an explicit disposition for outstanding work.

**Settlement stays available.** Check lifecycle and applicable generations at enqueue, before claiming each new turn or attempt, and immediately before delivering context. Cover live streams, background wakes, direct Run actions, retries and restart. A paused or retired binding still accepts matching reports, ACKs, exit evidence, reconciliation and cleanup. These may update only the original attempt. They cannot authorize further model calls or side effects. If a dispatch already crossed its final admission check, show it as in flight. Use Stop to interrupt that attempt. A late result cannot complete a replacement.

**Reset and deletion.** Serialize Home reset and member replacement with first send. Fence the old generation, resolve outstanding effects and confirm the old writer released its session before activation. Retain a tombstone on Run deletion. Reopen only after confirmation, with a fresh generation and a fresh session on next send. Reset preserves Bot knowledge, subject to its own policy. Never redirect old drafts, pending deliveries or approvals.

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
  UI->>RPC: Recipient, scope, revisions, request ID and payload
  RPC->>RPC: Authenticate and check caller and workspace access
  RPC->>DB: Look up caller receipt and compare fingerprint
  alt Accepted earlier
    RPC-->>UI: Existing authorized receipt, no new work
  else New request
    RPC->>DB: Recheck authorization, generations and target under lock
    alt First delivery
      RPC->>DB: Commit Run, binding, objective and receipt together
    else Existing binding
      RPC->>DB: Commit addressed mail and receipt together
    end
    RPC-->>UI: Accepted with Run and message IDs
    RPC->>Host: Wake committed pending work
    Host->>Host: Check current grant, lifecycle and generations
    alt Eligible
      Host->>Agent: Deliver one recipient's batch
      Agent-->>Host: Session and turn events
      Host->>DB: Persist outcome through existing turn owner
    else Paused or stale
      Host->>DB: Keep original receipt and record the hold
    end
    RPC-->>UI: Return authorized history and activity
  end
```

1. Add typed requests to [RPC](../../src/runtime/rpc/protocol.ts) and the [router](../../src/runtime/rpc/methods/routing.ts). The phone uses [the gateway allowlist](../../src/remote/access.ts) and [runtime recheck](../../src/runtime/rpc/methods/runs/remote.ts). The Runtime derives actor, workspace and counterpart from trusted state. Reject agent-originated owner operations. Local sockets share the OS account trust boundary.
2. Check current caller and read grants before any receipt lookup, including the [early launch return](../../src/orchestration/leader.ts#L183-L205). Reserve a Bot request namespace distinct from legacy launch and mail keys. Match caller, workspace and request ID, then compare a canonical fingerprint of the original target, expected versions, text and ordered attachment digests. Changed input conflicts. An authorized duplicate returns the original result before new-target checks, even if the route is offline. A revoked caller gets no receipt. After a timeout query with the same ID.
3. For a new send require the workspace, context ID, recipient kind and ID, and expected conversation generation. Require the workspace binding generation for a Bot and the membership revision for a room. **Expect absent** means no Run in that exact generation. A never-used Home may start at generation zero. Reset and removal must advance it even if no Run exists. Validate the expected leader and route revision, then pin the approved documents and applicable learned revision. Use the current definition for first sends and the pinned route for existing bindings. The client supplies text and attachments, never knowledge paths or contents.
4. Serialize first launch with the [keyed launch lock](../../src/orchestration/leader.ts#L155-L221). Under the lock recheck authorization, then look for a concurrent receipt before validating the room, Bot and absence. Use the same order as existing launch and Run writes. Enforce uniqueness and all applicable generation checks in SQLite across local processes and installations sharing the profile. Two independent first sends with the same precondition yield one creation and one stale-target response. Keep the losing draft for explicit resubmission. A duplicate ID gets its original receipt.
5. Extend [Run persistence](../../src/store/db/runs/run-store.ts#L73) with an in-transaction binding and receipt write. Reuse the existing launch and mail receipt mechanisms, keeping only references in the Bot request index. For an established binding use the [existing mailbox](../../src/orchestration/leader.ts#L373) with the generation check inside the write. No subprocess, file upload or network call inside a SQLite write. Stage validated files under private generated names before commit. On error clean only the files owned by that attempt. After a crash reconcile orphan staging files against committed attachment references before removal.
6. Wake committed work through the [scheduler](../../src/runtime/jobs/scheduler.ts#L50-L99). On startup reconcile pending mail, receipts and attempt ownership before resubmitting a missing wake. Apply the [lifecycle rules](#lifecycle) in shared [turn handling](../../src/orchestration/leader.ts#L605-L656), including when a live host drains mail without a scheduler call. Retry a wake independently of the original mutation. A request admits one message. Reconcile unknown external effects before any repeat.
7. Build the [room view](../../src/runtime/rpc/methods/runs/observe.ts#L202-L229) from eligible member generations. Within the profile, use the existing [message sequence](../../src/store/db/schema/create-core-tables-sql.ts#L21-L42) for ordering. Filter by current visibility before pagination. Return an opaque cursor bound to the room, audience and membership revision. On change, refresh a bounded page and deduplicate by Run and message ID. Reads never claim mail. Reconcile pending rows by receipt ID and distinguish queued, working, blocked and complete.

## API and permissions

All Bot calls below are proposals. Local means the authenticated human path on a trusted host. Treat processes bearing a Fleet agent identity as agents. Same-user filesystem access remains within the host trust boundary. A Bot role, icon or prompt cannot grant access.

| Operation | Local owner | Phone | Agent or external event |
| --- | --- | --- | --- |
| `bots.list`, room and activity reads | Scoped workspace | Existing observer scope, public labels and visible Runs only | No roster enumeration |
| Define, edit, rebind, pause, drain, resume, reset, archive or restore a Bot | Explicit action with expected revisions | Denied | Denied |
| Create a new room or explicitly add a member | Yes, within current grants | Both `chat` and `create`, each target enabled and authorized, current membership revision for changes | Denied |
| Remove members or close a room | Explicit owner action with expected membership revision | Denied | Denied |
| `bots.send` to a bound member | Yes | `chat` plus enabled workspace binding and matching scope | Denied. Existing worker mailbox stays separate. |
| `bots.send` creating a new binding | Yes | Both `chat` and `create`, enabled workspace binding, fresh ask-mode Run | Denied |
| `bots.receipt` | Same caller and workspace | Same pairing, scope and applicable grant | Denied |
| Memory policy, curated notes, schedules, provider defaults | Local owner only | Denied | Suggestions have no write authority |
| Automatic notes | Runtime under the owner's scoped policy | No write API. Only individually authorized Home sources are eligible. | Candidate data only. Runtime validates and commits. |
| Decision, tool approval, stop, publish, merge, maintenance | Existing independent paths | Existing distinct grants and preconditions | No new authority |

Creating a room or changing its roster starts no Run. Apply existing tool authorization plus the room checks to direct tools. A phone with only `chat` cannot change membership.

Each workspace binding starts with local-only invocation. The owner may enable the workspace’s trusted Remote audience. Explain that existing paired devices with applicable grants will then be eligible. Existing observers can still read otherwise visible Run history. Do not place private memory or credentials in snapshots, receipts or notifications. Enforce the same invocation restriction on legacy `chat`, `create(team)`, queued wakes and direct Run operations. A Home session that uses private notes needs enforced read and send isolation on every path before first injection. Only the local owner may explicitly widen the audience after reviewing what could surface in replies. If isolation cannot be guaranteed, keep private notes off. Before the first protected binding, prove an older writer cannot bypass it. Otherwise keep protected Bots off.

Advertise `botAddressingV1` only when the Runtime, gateway and durable write path can all enforce it. An unknown method or missing capability hides Bot actions. Keep the unmodified draft with an unavailable recipient. A client may continue ordinary direct chat. It may never replay a Bot send as legacy text. Keep current pairing tokens, grants and ordinary draft keys. Bot drafts use a new versioned key scoped to origin, device, workspace ID and applicable generation, context, recipient kind and ID, and conversation generation. Do not persist file bytes.

## Persistence and downgrade

Use [local Markdown for Bot knowledge](0001-storage.md) and the shared SQLite profile for routing, version approvals and transactional state. No Bot definitions in repository files or startup settings. These are logical rows, subject to schema review before implementation.

| Row | Invariant |
| --- | --- |
| `bots` | Unique profile-local ID. Revision guards lifecycle, display name, role source and default route reference. No credentials or client-provided executable. |
| `bot_workspaces` | At most one active workspace per Bot in v1. Keep a monotonic workspace generation, scoped grants and Remote opt-in. Reserve each normalized handle within its workspace even on archive. |
| `rooms` | Independent workspace-scoped ID, title and membership revision. A room can exist before any send. |
| `room_members` | Key by room, recipient kind, recipient ID and conversation generation. Require a live workspace binding for Bot members. Preserve retired generations and enforce one active membership per recipient. |
| `bot_bindings` | Enforce one current generation per workspace, context and typed recipient. Bind each generation to one immutable Run ID at first send. Use the room member's generation directly. Pin the effective route, any Bot workspace generation and approved document revisions. Retain closed generations and record resets even before a first send. |
| `bot_requests` | Unique caller, workspace and request ID. Commit the fingerprint and references to launch or mail receipts atomically. Keep tombstones for deleted outcomes. |
| `bot_document_revisions` · phase 1A | Bot ID, revision, parent, source, author and manifest digest. Approve use for a specific workspace generation, route and audience. Revert appends a revision. |
| `bot_memory_policy` and `bot_memory_progress` · phase 2 | Source grants, route, limits, occurrence, policy version, learned head and per-Home checkpoints scoped to the workspace generation. Keep receipts and suppression references, never learned text. |
| `bot_triggers` and `bot_events` · later | Workspace generation, rule revision, source identity, deduplication key, lease generation, Run reference and disposition. Reuse existing mail and job attempts. |

The [current database](../../src/store/db/orchestration-connection.ts#L82-L99) checks an exact schema version. Optional tables alone cannot fence old writers. First ship a compatibility release that understands the binding guard, refuses unsupported writes, and can read an upgraded database. Require supported versions for all writers sharing the profile, drain old processes and take a verified backup before a versioned migration. An older binary that cannot enforce the guard must fail closed. Roll back to the compatibility release, disable new Bot sends, preserve ordinary Runs and read access, and reconcile pending receipts. Never silently restore an older backup over newer work. Rehearse the managed supervisor's fallback with both builds before enabling writes.

## Knowledge and unattended work

**Knowledge.** Phase 1 injects only the approved role. Phase 2 adds [curated documents](0001-storage.md) and optional [automatic memory](0001-memory.md). Keep these audiences distinct.

| Context | Eligible input | Exclusions |
| --- | --- | --- |
| Owner Home | Approved role and selected Home notes under the active policy | Other workspaces, rooms, retired versions and unapproved sources |
| Independent chat or room member | Approved role and explicitly selected, permitted instructions | Personal memory, peer history and automatic learning |
| PR diagnosis | Approved task scope, current PR evidence and bounded instructions | Home notes, inherited sessions, write access and delivery authority |

Keep project rules under their existing project owner. A future project knowledge document would need its own workspace approval. A future private chat could opt into personal notes only after a separate audience decision and a clean session. Phase 2 keeps personal recall in Home.

**Forward** selects one source message or excerpt and one destination. The preview names the target, body and explicitly included attachments. Recheck both scopes at commit. Forward as quoted data with provenance, never a live approval or transferable authority. Cancel makes no delivery. Phase 1 excludes cross-workspace forwarding, automatic memory writes, Bot-to-Bot mentions and automatic sharing of decisions or tool output.

### Host availability and automation

The [Runtime retires when idle](../../src/runtime/server.ts#L54-L62). Interactive use keeps that behavior. For scheduled memory upkeep in Phase 2B and PR watches in Phase 3, opt into a managed host that keeps the shared Runtime available or reconnects it on a due tick. Without a host, show the rule as offline and the last successful check. On reconnect reconcile durable occurrences and claims before new launches. No phone timers or per-Bot polling processes.

Start with one user-enabled PR watch. Reuse the read-only inspection logic from [follow PR](../../src/orchestration/follow-pr.ts#L158-L253) and [job admission](../../src/runtime/jobs/scheduler.ts). The existing `pollPR` loop can request repairs and enter publication or merge paths. Keep it unreachable from diagnosis. Run a separate read-only assignment under the rule's scope, with a fresh session and no Home context.

- Store each authenticated source delivery once. Coalesce repeated failures by rule, repository, PR, head and check-run attempt. Claim with a renewable lease and fencing generation. If a crash happens after launch, reconcile the keyed receipt before another claim. Recheck the rule, workspace generation, head and lease at launch and before accepting a result. A changed head supersedes stale work.
- Allow diagnosis only where the adapter and tool policy can actually enforce it. Otherwise show the event for owner review. No unattended write, approval, publish or merge. Stop on manual takeover, lost authorization, quota pause or exhausted existing retry budget. A new webhook ID cannot reset that budget.
- Scheduled jobs specify time zone and occurrence ID. Coalesce missed ticks to one after reconnect, suppress duplicates during clock changes and show the next run. Require explicit permission to send data to the chosen provider. Defer inbound Telegram, cloud relay and generic webhooks until this path is proven.

An engineering assignment can still delegate through normal task dispatch. The developer self-tests. Independent review, exact-commit [audit](../../src/governance/audit.ts) and [publication authorization](../../src/orchestration/delivery.ts) remain mandatory where applicable. Neither a second Bot's reply, a role label nor an instruction in a Skill is audit evidence.

## Delivery plan and exit criteria

| Stage | Reviewable change | Must pass before advancing |
| --- | --- | --- |
| 0 · Design | This RFC, [storage](0001-storage.md) and the [mobile study](0001-mobile.md). | Confirm ownership, caller matrix, rollback and entry paths. No runtime changes. |
| 1A · Identity | Storage guard, backup rehearsal, registry, workspace binding, local role approval and TUI picker. | Test rename, duplicate handles, archive, replaced roots, linked worktrees, folder conversion, rebind and old writers. No agent starts on create. Direct chat works without Bots. |
| 1B · Delivery | One send path, room projection, phone access and recovery. | Race send against first send, reset, Pause and revocation. Crash either side of commit. Retry with altered files. Test two Bots on one CLI, old clients, native ID mismatch, an empty room, and late results after Drain. Remove and re-add an unused member or reset an unused Home. Reject the old first-send draft in both cases. |
| 2A · Handoff and knowledge | Explicit forwarding first, then curated notes, skill documents and offline Bot import. | Cancel, inaccessible source, deleted attachment, concurrent edits, provider switch and undo. Verify no accidental grant or memory copy. |
| 2B · Automatic memory | Scoped capture, then tool-free scheduled cleanup, using existing host jobs. | Verify source eligibility, corrections, no per-note prompt, concurrency, usage limits, provider isolation, missed ticks, Undo, Forget and stale restore. |
| 3 · Proactive work | One managed PR rule, then evaluate scheduled triggers. | Duplicate events, changed head, handover, host restart, bounded retries, revoked access, read-only enforcement and independent delivery checks. Assert zero repair, push, approval or merge calls. |

Verify dependency direction in the import graph. With the Bot handler absent, ordinary chat, worker dispatch and audit must still run. Protected reads and new launches must fail closed. Race Pause and Drain against live and detached hosts. Confirm that a worker report commits once without a new turn after Pause, and a timed-out Drain exposes uncertain attempts. Rebinding must leave the original Bot ID intact and grant the new workspace no historical access.

Use offline fixtures with two native adapters and distinct synthetic secrets. Inspect actual prompts for cross-member leaks. Exercise the TUI through a pseudo-terminal, the gateway with two differently authorized devices, and the packaged web client at phone sizes. Check iOS Safari and Android file pickers and keyboards on devices before claiming parity. Review implementation PRs independently. Roll back by closing admission, settling active attempts and retaining receipts and ordinary direct chat.

## Questions for reviewers

1. Can each adapter prove a private, tool-free path for scheduled cleanup? Confirm source isolation, suppression after Forget and the boundary between owner files and learned facts.
2. Is an explicit workspace-wide Remote opt-in acceptable for a Bot, given existing observers can read visible Run history? If individual visibility is required, ship per-Bot read filtering before enabling Remote.
3. Is starting a fresh room from Home worth the extra confirmation to avoid retroactive sharing? The proposal keeps Home isolated.
4. Can every old writer and supervisor fallback be fenced before the first Bot-bound Run? A negative answer blocks write enablement, including on the terminal.
5. Is the first unattended use case useful with diagnosis only? Automatic code changes and connectors require later decisions.
