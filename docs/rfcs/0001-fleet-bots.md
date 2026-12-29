# RFC 0001 · Fleet Bots

**Proposed for review** · [Chat and execution lifetimes](0001-conversations.md) · [Chat tables](0001-chat-schema.md) · [Storage and migration](0001-storage.md) · [Automatic memory](0001-memory.md) · [Mobile interaction study](0001-mobile.md) · [Orca storage map](0001-orca-storage.md) · [Existing runtime](../design.md) · [Existing phone access](../remote.md)

**Decision requested.** Give ordinary chat and Bot Home a persistent Conversation. A direct question uses a chat turn. Delegate a distinct objective to a Run with a fresh leader. An automation can enter Home, target an existing Chat or open a fresh one. Choose the result destination independently. Keep Bots optional and grant each Bot one active workspace in the first release.

[Conversation lifecycle](0001-conversations.md#five-lifetimes-in-fleet) · [Automation routing](0001-conversations.md#automation-routing) · [Migration risks](0001-conversations.md#feasibility-and-migration)

[Module boundaries](#module-boundaries) · [Identity and scope](#identity-and-scope) · [Lifecycle](#lifecycle) · [One send](#one-send-end-to-end) · [Exit criteria](#delivery-plan-and-exit-criteria)

## Feasibility

**Prototype the split before launching Bots.** First prove direct chat without a Run, then ask Mina a question in Home. Start two independent deliveries from the same Home. Return to the first PR without losing the discussion. Exercise one rule in a selected Chat and another in a new Chat. This assessment comes from source inspection. No performance, adapter or migration result is claimed.

| Decision | Evidence and remaining work |
| --- | --- |
| Give Conversation its own history | Today the [chat RPC](../../src/runtime/rpc/methods/runs/conversation.ts) creates a Run and [every message requires a Run](../../src/store/db/schema/create-core-tables-sql.ts#L21-L40). New conversation events and turn recovery are the largest implementation cost. |
| Keep execution rules shared | Extract owner-independent admission, settlement and recovery. Keep the [Run write](../../src/store/db/runs/run-store.ts#L73-L90), existing mailbox, plan, leader and governance for delegated work. |
| Separate routing from authority | A rule entering an existing Chat may see earlier context. Require explicit scope. Isolate untrusted inputs in a new Chat and authorize each result destination. |
| Block protected writes until old hosts are excluded | The [first-write guard](../../src/store/store.ts#L100-L126) is scoped to one operation. Prove rejection on direct writes, scheduled wakes and fallback binaries while preserving settlement. |
| Qualify one route end to end | [ACP removes the input before spawn](../../src/agents/agents.ts#L445-L480). Plain background execution passes it as a process argument. Test live, detached and recovery paths. Disable unverified routes for Bots. |
| Defer group context and scheduled memory | Verify Fleet never injects one conversation’s private messages into another. Agents with the same OS permissions may still read shared files. |

## Later interaction on the phone

In `coding-fleet`, the owner sets up **Mina** for implementation on Codex and **Lin** for review on Claude Code. The owner enables both Bots for paired phones in this workspace and starts a room with them.

1. I send `@mina fix the stuck send button` with a recording and accept the proposed work. Only Mina receives the instruction and recording. Closing the phone leaves her Run active.
2. Mina replies with a PR. In the same room I type `@lin review PR #42`. Lin sees that text and her own session context. She receives neither the recording nor Mina's conversation. A later explicit **Forward** can share selected material.
3. I leave the room, open Lin's Home chat and ask another question. Her group context stays in the group. If I need a clean context I start a new chat with Lin.
4. I change Lin's default to Antigravity. The next new chat uses that choice. The open review remains on Claude Code. A chat reply saying “approved” cannot satisfy Fleet's review gate.

A user who never creates a Bot still gets today's blank `fleet` prompt, direct answers and one-tap access to installed agents. No setup wizard, implicit team, new always-running model or mandatory Bot tab.

## Module boundaries

The Runtime resolves one destination and one action before dispatch. Chat and work share the native adapter and writer constraints.

```text
TUI / CLI / Remote                   Automation occurrence
        └───────────────┬────────────────────┘
              Runtime · authorize source and target
                        │
       Direct chat or Bot address → Conversation
                        ├── message → chat queue → chat turn
                        └── delegate → Run → leader, tasks, audit and gate
                                        │
                  authorized status and results → Chat
```

The Bot identifies a recurring teammate. Its chat agent handles discussion. A Run leader coordinates one delegated objective. Lin can offer a second opinion in her own conversation. Independent review evidence for Mina's Run still requires the normal review assignment and audit there. Existing scoped CLI actions continue to address a Run directly.

| Owner | Decisions and state | Interface to its neighbors |
| --- | --- | --- |
| TUI, CLI, Remote | Drafts, recipient selection, progress and receipt recovery | Submit typed intent. Render only authorized views. Never open the database or resolve a handle again on retry. |
| `src/runtime/` | RPC admission, dependency wiring, host scheduling and recovery entry points | Authenticate the caller, supply scoped operations and launch jobs after commit. Install the same checks in live and detached hosts. |
| `src/bots/` (proposed) | Definitions, workspace access, Home and room bindings, lifecycle and knowledge selection | Resolve one target, validate its scope and use shared conversation and Run operations. Consume committed outcomes by ID. No second inbox, session manager or worker loop. |
| `src/orchestration/` | Conversation, Run, turn, mailbox, task, dispatch, [single writer](../../src/orchestration/session.ts), retry and wake policy | Route chat or delegated work, check admission at claim, settle attempts and emit receipts. No Bot roster, memory files or connector rules. |
| `src/agents/` and `src/terminal/` | Provider capabilities, process control, protocol translation and PTY | Deliver the authorized input to the exact session. Report identity and outcome. Never select a different route on failure. |
| `src/governance/` and [delivery](../../src/orchestration/delivery.ts) | Independent review, audit of the integrated commit and authorization to publish | Recheck evidence at the action. Every entry path uses the same checks. |
| `src/store/` | SQLite constraints, revisions, receipts and consistent snapshots | Persist the decision made by the owning module in the same transaction as the conversation event, Run or mail. Keep agent calls and scheduling outside writes. |

### Dependency rules

- Runtime wires Bots to the shared chat, launch, send, read and wake operations. Keep the dependencies explicit and small. Orchestration, Store, Governance and adapters must not import `src/bots/`. Keep UI and transport types outside Bots. Use ordinary function calls within each host. No plugin framework, extra database or daemon per Bot.
- A Conversation or Run bound to a Bot or a new room is protected. It carries an immutable binding reference. The shared write and turn paths require a current authorization check for that reference. Runtime supplies the check for each host. Load the reference from trusted storage even for a direct Conversation or Run ID. A missing handler or unknown binding blocks new work and protected reads, including fallback through legacy RPC. Continue to accept authenticated settlement for the exact attempt. Ordinary Runs require no Bot registry or knowledge files.
- Keep extensions at their owners. A new provider adds an adapter capability. A new client uses the same RPC. A trigger submits a scoped request with its own source identity, never a fabricated human chat. None needs its own execution loop.

## What to borrow from Orca

Fleet baseline [#243](https://github.com/gtchaos/coding-fleet/pull/243) at `c8cca7a`. The architecture links below pin Orca `de5bc7c`. The [storage survey](0001-orca-storage.md) and interaction studies retain their original snapshot. The right column records Fleet design choices.

| Evidence in Orca | Fleet decision |
| --- | --- |
| [Runtime parts](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/main/runtime/parts/runtime-part-list.ts#L59-L92), [conversation wiring](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/main/runtime/parts/conversation-parts.ts#L28-L69) and [Bot dependencies](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/main/runtime/agent-session/runtime-bots-contract.ts#L103-L125) put Bots and orchestration in distinct parts with some callbacks between them. | Keep separate owners inside the same Runtime. Supply the narrow checks above without reverse imports into the core. |
| [RPC caller rules](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/docs/ARCHITECTURE.md#L134-L143) specify which callers can use each operation. | Advertise capabilities separately from authorization. An unsupported client cannot turn a Bot send into a legacy chat. |
| [Profile persistence](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/main/persistence/loading-store/bot-state/bot-persistence.ts#L22-L30) and [Bot records](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/shared/bots/core/bot-record-schemas.ts#L174-L184) distinguish the Bot's folder from its [optional project and current chat](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/shared/bots/core/bot-record-schemas.ts#L257-L270). | Keep identity stable across a rebind. Grant workspace access separately. Fleet runs agents in the authorized checkout and keeps knowledge outside it. |
| [Home operations](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/main/bots/chats/bot-chat-session.ts#L88-L155) serialize creation, send and reset by Home. [Replacement](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/main/bots/workspaces/bot-home-lifecycle.ts#L97-L147) checks that the old session stopped and can carry queued messages across. | Use durable generation checks across processes. Keep pending sends on their original generation for inspection. Never move them automatically. |
| [Room identity](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/shared/bots/groups/bot-group.ts#L65-L102) is distinct from [member sessions](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/main/bots/groups/bot-group-member-sessions.ts#L1-L32). | Use a stable room ID and allocate each member's Conversation lazily. Only an explicit Forward shares selected material. |
| [Memory upkeep](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/main/bots/soul-memory/bot-memory-tidy-up-apply.ts#L45-L74) checks a draft against its input. | Validate the source and current revision at publication. Keep owner edits separate from automatic notes. |
| [Automation launch](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/main/automations/bot-automation-launch.ts#L261-L286) checks admission again at delivery. [PR watches](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/main/bots/automations/bot-pr-watch-triggers.ts#L31-L58) retain the head and reason for a pause. | Recheck a queued request before execution, including on live turns and restart. Keep PR diagnosis read-only. |

### Translating Orca terms

Orca [keys each Home by Bot and audience](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/main/bots/chats/bot-chat-session.ts#L87-L112). Start with the owner's Home. A named chat gets a separate Conversation. Home keeps its Conversation and chat session across delegated objectives. A reset retires the binding. A paired device remains a caller under its own grants.

Orca [resolves rooms to groups or threads](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/shared/bots/groups/bot-group.ts#L65-L108) and [can quote bounded history into a turn](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/shared/bots/groups/bot-group.ts#L218-L256). Start with one room level and separate member Conversations. Only explicitly shared material crosses recipients.

Map an Orca AutomationRun to a [rule occurrence](0001-conversations.md#what-orca-means-by-run). A Fleet Run may encompass several tasks, audits and repairs.

## Identity and scope

| Object | Stable reference | Lifetime and authority |
| --- | --- | --- |
| Bot | Profile + opaque Bot ID | Owns display name, role source, revision, lifecycle and default route. Renaming, resetting Home or replacing a checkout leaves this ID intact. |
| Workspace binding | Bot ID + verified workspace ID + workspace generation | Owns the local handle, allowed route, document selection and Remote opt-in. At most one active workspace per Bot in v1. Knowing a Bot ID grants no access. |
| Conversation | Workspace + conversation ID | One recipient’s message history, chat turns and references to independent Runs. Ordinary chat, Home, an independent chat and each room member use the same core object. |
| Address | Workspace + kind + context ID | One owner Home per Bot and workspace binding. Independent chats and rooms have distinct IDs. A room owns its title and membership. |
| Conversation binding | Workspace + context + recipient kind and ID + conversation generation | One active Conversation per recipient and generation after first send. Bot recipients pin their workspace binding. Each session pins its approved route and context. |
| Run | Existing immutable Run ID | One leader, its own native session lineage, tasks, gates, mail and receipts. Closing a Run preserves its link to the originating Conversation. |
| Native session | Tool + native storage scope + confirmed session ID | Attach first, resume confirmed idle sessions under the existing writer claim, fork explicitly. A name, model or checkout cannot recover a session. |

Verify the [workspace](../../src/store/workspace.ts#L15-L39) by canonical root, storage identity and directory identity on every write and before execution. Linked worktrees can share Git storage. A path, handle or Git common directory alone cannot identify the target. A plain folder supports chat. Governed work requires a new Run on a committed Git base. Never upgrade a folder conversation in place.

**Rebinding.** A replaced checkout, a move or a folder converted to Git requires a local decision. Quiesce the old scope, then retire its workspace generation and create a fresh one atomically. Keep the Bot ID and the original knowledge files. Require fresh approval of the route, role and audience. Start a new Home with Remote, learned recall and triggers off. Old grants, draft targets, sessions, queued work and checks never transfer. Keep authorized old receipts and history under the original scope.

**Future workspaces.** Adding a second workspace later would relax the one-active-binding constraint and require explicit workspace selection. Each binding would keep independent permissions, Home, history and memory. Cross-repository work today still uses the [project operation](../../src/orchestration/project.ts) with explicit authorization and isolated member worktrees. Phase 1 adds no Bot-room joins inside multi-repo tasks. Concurrent edits require separate worktrees or serialization. Session routing provides no OS sandbox against tools running under the same host account.

### A second delivery in the same conversation

The [first message](0001-conversations.md#from-discussion-to-delivery) creates a Conversation and persists input. No base is pinned during discussion. This matters when a week passes before the first coding request. Each delegated objective starts a fresh Run with its own [base](../../src/orchestration/leader.ts#L254-L266) and [single plan](../../src/store/plan.ts#L174-L181).

After PR #42, a question stays in chat. **Start work** creates another Run. **Follow up on #42** targets the original one. A new objective leaves active PR monitoring and its repair budget on the old Run. A result card links back to the exact work. No latest-Run pointer can retarget a pending send, draft, decision or wake.

### Rooms and compatibility

Show each recipient’s chat usage and linked Runs separately. Label Lin’s response **Second opinion** and link **Required review** to Mina’s own audit and gate. Each leader dispatches and accounts for its own worker usage independently.

A room projects authorized conversation events from its members, including permitted Run status cards. Removing or archiving the first member leaves the room and the other members intact. An empty room has no delivery target. Each member has a conversation generation, even before its first send. Advance it on removal and never reuse it on rejoin. Check current visibility for every historical read, including previews, notifications and activity counts. Earlier membership conveys no access.

Keep [legacy Remote teams](../../src/runtime/rpc/methods/runs/remote.ts#L65-L99) and their [root Run projection](../../src/runtime/rpc/methods/runs/observe.ts#L166-L174) unchanged. Use a distinct room ID for new Bot rooms. To add Bots to a legacy team or Home, confirm a new room with fresh bindings. Keep the original history in place. Reject attempts to join a protected Run through a legacy method. Mixed rooms preserve the existing eight-member limit. A Bot member requires its own active workspace binding. A direct tool member uses the room workspace and ordinary tool authorization. Two Bots on the same tool still have different identities. Joining grants no access to other members’ Runs.

### Choosing a target

- Preserve the [terminal rules](../../src/tui/dashboard/composer.ts#L142-L176). Exact Run participant names win. A bare local `@tool` opens a native pane. Addressed instructions keep their managed paths. Contacts in notification commands are a different namespace.
- Reserve tool names, `leader`, `review` and existing control names when creating a handle. Normalize ASCII handles to lowercase with a letter first and a maximum of 32 letters, digits or hyphens. Allow localized display names. If a task later shadows a Bot, plain text resolves to the task and the explicit picker can still select the Bot by ID. Show the resolved kind and agent before sending. Reject unresolved or ambiguous selections.
- Add **Bots** to the existing `/agents` picker and offer management there to the local owner. A bare Bot address selects a draft. Send commits the selected message or work request. Switching back restores that recipient's draft. Existing `/new`, `/resume`, arrows, Tab completion and native pane shortcuts keep their meanings.
- A typed address is a leading input gesture. Body text, pasted quotes, filenames and assistant output cannot add recipients. No `@all`. Recheck the selected ID and revision even when the user tapped the picker a moment ago.

### Lifecycle

Creating or selecting a Bot starts zero sessions. Changing a default increments the definition revision. New bindings use a reviewed route. Existing bindings keep their route while authorized. Switching provider in an open conversation requires an explicit handoff with a preview of the transferred context. An unavailable account or provider pauses execution. Never fall back silently.

| Local action | New work | Already accepted work |
| --- | --- | --- |
| Pause | Reject new sends, triggers, maintenance, turns and dispatch attempts. | Hold queued mail. Show running attempts and record their outcomes. Do not kill a process or start a follow-up. |
| Drain | Close admission and persist a cutoff for each current binding. | Finish only work authorized before the cutoff. Allow its bounded completion turns while grants still hold. No new assignment, automatic retry or publication. Pause when settled or when the deadline expires. Surface unresolved gates, unknown effects and live attempts. |
| Stop | Target the exact conversation or Run attempt. | Record the stop request. Confirm termination before releasing ownership. An uncertain stop stays visible. Other members continue. |
| Resume | Require a current owner decision and recheck the binding, route, grants and limits. | Reconcile and wake still-eligible mail. Keep stale, revoked or uncertain work held for inspection. |
| Archive / restore | Archive only after quiescence. Reserve the handle and disable triggers. Restore paused. | Retain history, receipts and closed bindings. Require explicit reactivation. |

Pause and Drain are alternative ways to close admission. Persist the transition under the same guard as new work. Pause, Drain, reset and rebind cover the Conversation, queued occurrences and every linked Run under the affected binding. Drain records the IDs of eligible messages and attempts. Allow completion events only when they refer to those IDs. A blocked gate stays visible and receives no automatic answer. Never use wall time alone to decide eligibility. An expired deadline cannot prove a process exited. Quiescence requires no live or uncertain owner and an explicit disposition for outstanding work.

**Settlement stays available.** Check lifecycle and applicable generations at enqueue, before claiming each new turn or attempt, and immediately before delivering context. Cover live streams, background wakes, direct Run actions, retries and restart. A paused or retired binding still accepts matching reports, ACKs, exit evidence, reconciliation and cleanup. These may update only the original attempt. They cannot authorize further model calls or side effects. If a dispatch already crossed its final admission check, show it as in flight. Use Stop to interrupt that attempt. A late result cannot complete a replacement.

**Reset and deletion.** Serialize Home reset and member replacement with first send. Fence the old generation, resolve outstanding effects and confirm the old writer released its session before activation. Retain a tombstone on Run deletion. Deleting one Run leaves the Conversation intact. Reopening a reset Home requires a fresh generation and a fresh session on next send. Reset preserves Bot knowledge, subject to its own policy. Never redirect old drafts, pending deliveries or approvals.

## One send, end to end

1. Add typed intents to [RPC](../../src/runtime/rpc/protocol.ts) and the [router](../../src/runtime/rpc/methods/routing.ts). The phone uses [the gateway allowlist](../../src/remote/access.ts) and a [Runtime recheck](../../src/runtime/rpc/methods/runs/remote.ts). Authenticate callers independently of the supplied text. A scheduled occurrence has a distinct source identity.
2. Check current read grants before receipt lookup, including the [early launch return](../../src/orchestration/leader.ts#L183-L205). Compare a caller-scoped request ID and fingerprint of the action, expected target, versions, body, ordered attachment digests and any confirmed work base. A changed payload conflicts. An authorized duplicate returns its receipt before checking new work eligibility.
3. Resolve the workspace, recipient, conversation ID or explicit absence, binding generation and route. Check workspace grants, room revision and document selection when applicable. An exact Run action also names the Run, participant and any required attempt or gate. A reset advances the generation even before first send.
4. Stage private files before commit. Serialize first send per address. Recheck scope, uniqueness and a concurrent receipt inside SQLite. Two independent sends expecting absence yield one creation and one stale draft. Commit the Conversation if needed, message item, change event, queue card and receipt together. A reply carries conversation and message IDs. No Run ID is required.
5. For an authorized delegation, use the [launch lock](../../src/orchestration/leader.ts#L155-L221) and extend [Run persistence](../../src/store/db/runs/run-store.ts#L73-L90) to include the work item, link, change event and request receipt in the same transaction. A first instruction may create the Conversation and delegate directly. For a selected Run use its [existing mailbox](../../src/orchestration/leader.ts#L334-L380). Never copy the entire transcript. No model call, upload or process start inside a database write. Reconcile orphan staging files against committed references.
6. Wake the exact owner through the [scheduler](../../src/runtime/jobs/scheduler.ts#L50-L99). Revalidate eligible input, binding, route and grants at claim and delivery across live, detached and recovered paths. Persist a matching outcome once. A wake with no eligible work starts nothing. Never replay uncertain external effects.
7. Project authorized events before pagination. Use immutable profile-wide item ordinals for room order, a cursor scoped to room, audience and roster revision, and conversation ID, item ID and revision for deduplication. Read-only views never claim input. Show acceptance, execution and result delivery separately.

## API and permissions

All Bot calls below are proposals. Local means the authenticated human path on a trusted host. Treat processes bearing a Fleet agent identity as agents. Same-user filesystem access remains within the host trust boundary. A Bot role, icon or prompt cannot grant access.

| Operation | Local owner | Phone | Agent or external event |
| --- | --- | --- | --- |
| `bots.list`, room and activity reads | Scoped workspace | Existing observer scope, public labels, visible Conversations and eligible Runs only | No roster enumeration |
| Define, edit, rebind, pause, drain, resume, reset, archive or restore a Bot | Explicit action with expected revisions | Denied | Denied |
| Create a new room or explicitly add a member | Yes, within current grants | Both `chat` and `create`, each target enabled and authorized, current membership revision for changes | Denied |
| Remove members or close a room | Explicit owner action with expected membership revision | Denied | Denied |
| `bots.send` to an existing Conversation or selected Run | Yes | `chat` plus enabled workspace binding and matching scope | Denied. Existing worker mailbox stays separate. |
| `bots.send` creating a Conversation or starting work | Yes | Both `chat` and `create`, enabled workspace binding, ask-mode for new work | Denied |
| `bots.receipt` | Same caller and workspace | Same pairing, scope and applicable grant | Denied |
| Memory policy, curated notes, schedules, provider defaults | Local owner only | Denied | Suggestions have no write authority |
| Run an approved automation | Within the saved scope | No rule management | Runtime authenticates the occurrence and checks target, action and results grants. No direct event authority. |
| Automatic notes | Runtime under the owner's scoped policy | No write API. Only individually authorized Home sources are eligible. | Candidate data only. Runtime validates and commits. |
| Decision, tool approval, stop, publish, merge, maintenance | Existing independent paths | Existing distinct grants and preconditions | No new authority |

Creating a room or changing its roster starts no Run. Apply existing tool authorization plus the room checks to direct tools. A phone with only `chat` cannot change membership.

Each workspace binding starts with local-only invocation. The owner may enable the workspace’s trusted Remote audience. Explain that existing paired devices with applicable grants will then be eligible. Existing observers can still read otherwise visible Run history. Do not place private memory or credentials in snapshots, receipts or notifications. Enforce the same invocation restriction on legacy `chat`, `create(team)`, queued wakes and direct Run operations. A Home session that uses private notes needs enforced read and send isolation on every path before first injection. Only the local owner may explicitly widen the audience after reviewing what could surface in replies. If isolation cannot be guaranteed, keep private notes off. Before the first protected binding, prove an older writer cannot bypass it. Otherwise keep protected Bots off.

Advertise `botAddressingV1` only when the Runtime, gateway and durable write path can all enforce it. An unknown method or missing capability hides Bot actions. Keep the unmodified draft with an unavailable recipient. A client may continue ordinary direct chat. It may never replay a Bot send as legacy text. Keep current pairing tokens, grants and ordinary draft keys. Bot drafts use a new versioned key scoped to origin, device, workspace ID and applicable generation, context, recipient kind and ID, conversation generation, action and optional Run and participant. Do not persist file bytes.

## Persistence and downgrade

Use [local Markdown for Bot knowledge](0001-storage.md) and the shared SQLite profile for routing, version approvals and transactional state. No Bot definitions in repository files or startup settings. The [SQLite sketch](0001-chat-schema.md) adapts Orca’s domain tables to the existing Fleet profile. The following rows summarize their roles and the remaining proposed extensions.

| Row | Invariant |
| --- | --- |
| `bots` | Unique profile-local ID. Revision guards lifecycle, display name, role source and default route reference. No credentials or client-provided executable. |
| `bot_workspaces` | At most one active workspace per Bot in v1. Keep a monotonic workspace generation, scoped grants and Remote opt-in. Reserve each normalized handle within its workspace even on archive. |
| `journal_chat_state` | One row per Conversation with workspace, recipient, sequence, writer fence, queue revision and optional native reference. |
| `journal_items` and `journal_events` | Items hold transcript bodies, turns and status cards. Events carry change references for incremental reads. Keep per-reader positions separate. |
| `journal_queue_cards` and `journal_submission_attempts` | Queue position and eligibility are independent of provider submission. Keep each attempt and enforce one current attempt per input. |
| `agent_session_command_receipts` | Deduplicate caller operations by operation ID and scoped caller key. Compare method and fingerprint. Preserve minimal tombstones. |
| `conversation_runs` | Fleet extension linking the origin work item to the Run. Each linked Run has one origin. Other destinations receive authorized result items only. |
| `rooms` · 1C | Independent workspace-scoped ID, title and membership revision. A room can exist before any send. |
| `room_members` · 1C | Key by room, recipient kind, recipient ID and conversation generation. Require a live workspace binding for Bot members. Preserve retired generations and enforce one active membership per recipient. |
| `bot_bindings` | Enforce one current generation per workspace, context and typed recipient. Map each generation to one core conversation ID. Every linked Run carries the immutable binding reference. Use the room member's generation directly. Pin the workspace generation and route on the binding and approved document revisions per session. Retain closed generations and record resets even before a first send. |
| `bot_document_revisions` · phase 1A | Bot ID, revision, parent, source, author and manifest digest. Approve use for a specific workspace generation, route and audience. Revert appends a revision. |
| `bot_memory_policy` and `bot_memory_progress` · phase 2 | Source grants, route, limits, occurrence, policy version, learned head and per-Home checkpoints scoped to the workspace generation. Keep receipts and suppression references, never learned text. |
| `bot_triggers` and `bot_events` · later | Pin the rule revision, source, occurrence key, lease generation, resolved Conversation and result destination. Link a turn or Run when admitted. Record execution and result delivery separately. |

[Schema v2](../../src/store/db/orchestration-connection.ts#L104-L130) upgrades v1 metadata on the write path. Even a [read](../../src/store/db/orchestration-connection.ts#L82-L91) can trigger that writer. That transaction does not drain older hosts. A version rejection can strand an in-flight report. Before enabling independent conversations on a v1 profile, drain and verify a backup **before opening it for upgrade**. Rehearse v1 → v2 and v2 → the proposed schema separately with a delayed worker report. Verify settlement or surface uncertainty before proceeding. Track protection for standalone v1 upgrades separately from this proposal.

Optional tables alone cannot fence old writers. First ship a compatibility release that understands the binding guard, refuses unsupported writes, and can read an upgraded database. Require supported versions for all writers sharing the profile, drain old processes and take a verified backup before a versioned migration. An older binary that cannot enforce the guard must fail closed. Roll back to the compatibility release, disable new conversation and Bot writes, preserve ordinary Runs and authorized history reads, and reconcile pending receipts. Never silently restore an older backup over newer work. Rehearse the managed supervisor's fallback with both builds before enabling writes.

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

Support [Home, selected Chat and new Chat](0001-conversations.md#automation-routing) for authorized rules. Resolve the execution and result destinations independently. Prove routing with local manual occurrences before allowing a recurring trigger. Queue compatible trusted work in an existing Chat. Refuse a missing or incompatible target. A passive result card grants no permission and cannot wake an agent.

For the first external event, use one user-enabled PR watch. Reuse the read-only inspection logic from [follow PR](../../src/orchestration/follow-pr.ts#L158-L253) and [job admission](../../src/runtime/jobs/scheduler.ts). The existing `pollPR` loop can request repairs and enter publication or merge paths. Keep it unreachable from diagnosis. Choose a new Chat and a fresh read-only Run under the rule’s scope with no Home context. Deliver only its approved result to the selected project Chat.

- Store each authenticated source delivery once. Coalesce repeated failures by rule, repository, PR, head and check-run attempt. Claim with a renewable lease and fencing generation. If a crash happens after launch, reconcile the keyed receipt before another claim. Recheck the rule, workspace generation, head and lease at launch and before accepting a result. A changed head supersedes stale work.
- Allow diagnosis only where the adapter and tool policy can actually enforce it. Otherwise show the event for owner review. No unattended write, approval, publish or merge. Stop on manual takeover, lost authorization, quota pause or exhausted existing retry budget. A new webhook ID cannot reset that budget.
- Scheduled jobs specify time zone and occurrence ID. Coalesce missed ticks to one after reconnect, suppress duplicates during clock changes and show the next run. Require explicit permission to send data to the chosen provider. Defer inbound Telegram, cloud relay and generic webhooks until this path is proven.

An engineering assignment can still delegate through normal task dispatch. The developer self-tests. Independent review, exact-commit [audit](../../src/governance/audit.ts) and [publication authorization](../../src/orchestration/delivery.ts) remain mandatory where applicable. Neither a second Bot's reply, a role label nor an instruction in a Skill is audit evidence.

## Delivery plan and exit criteria

| Stage | Reviewable change | Must pass before advancing |
| --- | --- | --- |
| 0 · Feasibility | Prove old-writer exclusion across CLI, live hosts, detached jobs and supervisor fallback. Probe private input on each proposed adapter in live and background modes. | Block launch if any writer bypasses admission. Enable only routes that keep a sentinel out of argv, logs and diagnostics. Rehearse drain, backup and recovery. |
| 1A · Conversation and identity | Prove ordinary chat without a Run, then enable one local workspace, registry, Home, approved role and picker. | Test direct turns, restart, isolation, rename, archive, replaced roots and rebind. Creating a Bot starts no model. |
| 1B · Delegation | Launch A and B from one Home, follow up on A and continue chatting. | Race duplicate requests, drift, reset, Pause and revocation. Crash around commit. Verify exact receipts, separate sessions and zero cross-Run approvals. |
| 1C · Rooms | Add local rooms, independent chats and roster checks. | Test two Bots on one CLI, an empty room, stale drafts after removing and rejoining an unused member, separate costs and review gates. |
| 1D · Phone | Add Remote grants, projection and receipt recovery. | Test old clients, revoked access, delayed uploads, lost responses, late results after Drain and concurrent terminal sends. |
| 2A · Handoff and knowledge | Explicit forwarding first, then curated notes, skill documents and offline Bot import. | Cancel, inaccessible source, deleted attachment, concurrent edits, provider switch and undo. Verify no accidental grant or memory copy. |
| 2B · Automatic memory | Scoped capture, then tool-free scheduled cleanup, using existing host jobs. | Verify source eligibility, corrections, no per-note prompt, concurrency, usage limits, provider isolation, missed ticks, Undo, Forget and stale restore. |
| 3A · Automation routing | Exercise manual and scheduled occurrences in Home, a named Chat and a fresh Chat. Vary the result destination. | Queue behind a busy turn, duplicate a trigger, reset or delete the target, revoke output access and restart after acceptance. Assert no duplicate execution or result. |
| 3B · PR diagnosis | One read-only rule on a managed host. | Check changed heads, handover, lease expiry and bounded retries. Assert zero repair, push, approval or merge calls. |

Before 1B measure a long chat with no Runs, many linked Runs and one long engineering Run. Record p95 send and settlement latency, bytes rewritten and lock time. [Run metadata](../../src/store/db/runs/run-store.ts) still includes leader attempts and [edits](../../src/store/store.ts) can load all mail. Keep direct chat independent of those costs. Verify a bounded timeline page never requires loading all linked Runs.

Verify dependency direction in the import graph. With the Bot handler absent, ordinary chat, worker dispatch and audit must still run. Protected reads and new launches must fail closed. Race Pause and Drain against live and detached hosts. Confirm that a worker report commits once without a new turn after Pause, and a timed-out Drain exposes uncertain attempts. Rebinding must leave the original Bot ID intact and grant the new workspace no historical access.

Use offline fixtures with two native adapters and distinct synthetic secrets. Inspect actual prompts for cross-member leaks. Exercise the TUI through a pseudo-terminal, the gateway with two differently authorized devices, and the packaged web client at phone sizes. Check iOS Safari and Android file pickers and keyboards on devices before claiming parity. Review implementation PRs independently. Roll back by closing admission, settling active attempts and retaining receipts and ordinary direct chat.

## Questions for reviewers

1. Can each adapter prove a private, tool-free path for scheduled cleanup? Confirm source isolation, suppression after Forget and the boundary between owner files and learned facts.
2. Is an explicit workspace-wide Remote opt-in acceptable for a Bot, given existing observers can read visible Run history? If individual visibility is required, ship per-Bot read filtering before enabling Remote.
3. Is starting a fresh room from Home worth the extra confirmation to avoid retroactive sharing? The proposal keeps Home isolated.
4. Can every old writer and supervisor fallback be fenced before the first protected Conversation? A negative answer blocks write enablement, including on the terminal.
5. Which trusted rules may use an existing session, and which must start isolated? Automatic code changes and connectors require later decisions.
6. Should rooms replace legacy teams at 1C? The default preserves existing callers. Replacement needs a migration plan for team IDs, active Runs, pending sends and older clients. Even if history is discarded, the database writer guard still applies.
