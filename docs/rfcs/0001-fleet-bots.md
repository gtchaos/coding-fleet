# RFC 0001 · Fleet Bots

**Product roadmap** · [RFC status](README.md) · [RFC 0002 · Conversations and coordinators](0002-conversations.md) · [RFC 0003 · Storage and recovery](0003-chat-schema.md) · [Storage study](0001-storage.md) · [Automatic memory](0001-memory.md) · [Mobile interaction study](0001-mobile.md) · [Orca storage map](0001-orca-storage.md) · [Existing runtime](../design.md) · [Existing phone access](../remote.md)

Keep talking to the same teammate, retain the decisions behind a request, let several objectives progress at once, hide scheduling from everyday use and keep delivery independently verifiable. A Conversation owns the exchange. A Run tracks one objective. An ordinary question needs neither a Run nor a Bot.

**Accepted** means a design decision, not a shipped feature. Design for a fresh installation. Prior database layouts, clients, protocols and workflows do not require compatibility releases or parallel implementations. Reject unsupported versions explicitly. Never silently overwrite user data or replay a request through another route.

**Core architecture.** The chat agent routes. Each governed work item has one Run and [one fresh leader](0002-conversations.md#who-coordinates). Even a single developer uses a task, isolated worktree and independent review. Start with [one database plus attempt logs](0003-chat-schema.md#prototype-b). Input, claims, receipts and settlement stay in orchestration. No display store participates in dispatch or a worker's pass.

**Implemented** at [f871d0a](https://github.com/gtchaos/coding-fleet/commit/f871d0a): the [store](../../src/store/db/conversations.ts) and [chat host](../../src/orchestration/chat.ts) support Run-free text turns, read positions, several linked Runs, directed follow-ups, leader questions, gate results and [recovery](0003-chat-schema.md#source-and-scope). These are internal interfaces. The [dashboard RPC](../../src/runtime/rpc/methods/runs/conversation.ts) still creates a Run for a new chat. A managed leader still dispatches even one developer.

**Planned**: connect Runtime and TUI to the Conversation queue, prove [Self and Workers](0002-conversations.md#who-edits) end to end, then add the capabilities below. The [exit criteria](#delivery-plan-and-exit-criteria) define acceptance, not a list of completed features.

**Bots.** A Bot is a durable identity and configuration, not a process. Give it a role, route, workspace grant and Home. Reuse the Runtime's queue, scheduler, session ownership and governance. Start with one active workspace per Bot.

**Phone.** Assign work to individual Bots, answer questions and decide gates from a paired phone. Provide a login gateway, notifications, limits and Activity across authorized workspaces before automatic memory. No room is required.

**Rooms.** Add a shared view independently. Each recipient keeps a separate Conversation. Membership never forwards another participant's history or grants access to a Run.

**Knowledge.** Begin with an approved role. Defer curated topics, personal recall and scheduled maintenance until isolation and revocation can be demonstrated.

**Automation.** Manual and scheduled rules follow the core cutover and do not wait for Bots. A rule queues a chat turn or starts governed work in an existing or fresh Conversation, and can deliver the result elsewhere under a separate grant. Rules triggered by external events come later, with connectors. [Unattended writes](#unattended-writes) require a scoped grant and verified inputs. Outside input gets diagnosis only on a route meeting all three [access limits](#unattended-writes); otherwise hold for the owner. [Merge](0002-conversations.md#publication-and-merge) is separately authorized. The PR author can attempt it after independent approval and receives notice if it fails.

**Several hosts.** Out of scope. Each host keeps its own Runtime, database, gateway and pairing, and a view across hosts needs an RFC of its own. Reserve one thing now: give each profile a stable host identifier that does not depend on its origin, and send it to clients with every work item, Conversation and notice. A client keys them by that identifier and their own ID, so nothing here assumes a single host.

## Scope of acceptance

The [delivery plan](#delivery-plan-and-exit-criteria) defines the required checks for each stage. Phase 0 covers coordination and storage. The core cutover adds the end-to-end client checks. Bot, room, phone and memory studies are not Phase 0 requirements. The unattended-write checks apply before enabling rule-based edits.

[Module boundaries](#module-boundaries) · [Identity and scope](#identity-and-scope) · [Lifecycle](#lifecycle) · [One send](#one-send-end-to-end) · [Exit criteria](#delivery-plan-and-exit-criteria)

## Feasibility

**Prove the core without Bots first.** Answer a question, edit a file in a plain folder and restart without a Run. In a committed workspace start two governed deliveries from one Conversation and return to the first PR without losing the discussion. Manual and scheduled rules can follow that cutover without waiting for Home. [Offline measurements](0003-chat-schema.md#offline-measurements) do not qualify a real adapter or the default UI.

| Decision | Evidence and remaining work |
| --- | --- |
| Give Conversation its own history | [Conversation items](../../src/store/db/schema/create-conversation-tables-sql.ts) persist without a Run. Keep [Run mail](../../src/store/db/schema/create-core-tables-sql.ts) distinct. Test the client switch from a blank prompt through restart. |
| Keep execution rules shared | Extract owner-independent admission, settlement and recovery. Keep the [Run write](../../src/store/db/runs/run-store.ts#L75-L92), existing mailbox, plan, leader and governance for delegated work. |
| Separate routing from authority | A rule entering an existing Chat may see earlier context. Require explicit scope. Isolate untrusted inputs in a new Chat and authorize each result destination. |
| Enforce bindings on every entry point | Reject unauthorized direct writes and scheduled wakes while allowing authenticated settlement of the exact attempt. |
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
                        ├── message → participant queue → chat turn (native tools if authorized)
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
| `src/store/` | SQLite constraints, revisions, receipts and consistent snapshots | Commit execution state in orchestration. Publish display updates independently. Keep agent calls and scheduling outside writes. |

### Dependency rules

- Runtime wires Bots to the shared chat, launch, send, read and wake operations. Keep the dependencies explicit and small. Orchestration, Store, Governance and adapters must not import `src/bots/`. Keep UI and transport types outside Bots. Use ordinary function calls within each host. No plugin framework, extra database or daemon per Bot.
- A Conversation or Run bound to a Bot or a new room is protected. It carries an immutable binding reference. The shared write and turn paths require a current authorization check for that reference. Runtime supplies the check for each host. Load the reference from trusted storage even for a direct Conversation or Run ID. A missing handler or unknown binding blocks new work and protected reads, including access by direct ID. Continue to accept authenticated settlement for the exact attempt. Ordinary Runs require no Bot registry or knowledge files.
- Keep extensions at their owners. A new provider adds an adapter capability. A new client uses the same RPC. A trigger submits a scoped request with its own source identity, never a fabricated human chat. None needs its own execution loop.

## What to borrow from Orca

This comparison used Fleet [#243](https://github.com/gtchaos/coding-fleet/pull/243) at `c8cca7a`, before the Phase 0 work reported above. The architecture links below pin Orca `de5bc7c`. The [storage survey](0001-orca-storage.md) and interaction studies retain their original snapshot. The right column records Fleet design choices.

| Evidence in Orca | Fleet decision |
| --- | --- |
| [Runtime parts](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/main/runtime/parts/runtime-part-list.ts#L59-L92), [conversation wiring](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/main/runtime/parts/conversation-parts.ts#L28-L69) and [Bot dependencies](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/main/runtime/agent-session/runtime-bots-contract.ts#L103-L125) put Bots and orchestration in distinct parts with some callbacks between them. | Keep separate owners inside the same Runtime. Supply the narrow checks above without reverse imports into the core. |
| [RPC caller rules](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/docs/ARCHITECTURE.md#L134-L143) specify which callers can use each operation. | Advertise capabilities separately from authorization. An unsupported client cannot turn a Bot send into a direct chat. |
| [Profile persistence](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/main/persistence/loading-store/bot-state/bot-persistence.ts#L22-L30) and [Bot records](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/shared/bots/core/bot-record-schemas.ts#L174-L184) distinguish the Bot's folder from its [optional project and current chat](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/shared/bots/core/bot-record-schemas.ts#L257-L270). | Keep identity stable across a rebind. Grant workspace access separately. Fleet runs agents in the authorized checkout and keeps knowledge outside it. |
| [Home operations](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/main/bots/chats/bot-chat-session.ts#L88-L155) serialize creation, send and reset by Home. [Replacement](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/main/bots/workspaces/bot-home-lifecycle.ts#L97-L147) checks that the old session stopped and can carry queued messages across. | Use durable generation checks across processes. Keep pending sends on their original generation for inspection. Never move them automatically. |
| [Room identity](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/shared/bots/groups/bot-group.ts#L65-L102) is distinct from [member sessions](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/main/bots/groups/bot-group-member-sessions.ts#L1-L32). | Use a stable room ID and allocate each member's Conversation lazily. Only an explicit Forward shares selected material. |
| [Memory upkeep](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/main/bots/soul-memory/bot-memory-tidy-up-apply.ts#L45-L74) checks a draft against its input. | Validate the source and current revision at publication. Keep owner edits separate from automatic notes. |
| [Automation launch](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/main/automations/bot-automation-launch.ts#L261-L286) checks admission again at delivery. [PR watches](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/main/bots/automations/bot-pr-watch-triggers.ts#L31-L58) retain the head and reason for a pause. | Recheck a queued request before execution, including on live turns and restart. Diagnose only when an outside author wrote any of the PR's text. |

### Translating Orca terms

Orca [keys each Home by Bot and audience](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/main/bots/chats/bot-chat-session.ts#L87-L112). Start with the owner's Home. A named chat gets a separate Conversation. Home keeps its Conversation and chat session across delegated objectives. A reset retires the binding. A paired device remains a caller under its own grants.

Orca [resolves rooms to groups or threads](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/shared/bots/groups/bot-group.ts#L65-L108) and [can quote bounded history into a turn](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/shared/bots/groups/bot-group.ts#L218-L256). Start with one room level and separate member Conversations. Only explicitly shared material crosses recipients.

Map an Orca AutomationRun to a [rule occurrence](0002-conversations.md#what-orca-means-by-run). A Fleet Run may encompass several tasks, audits and repairs.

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

The [first message](0002-conversations.md#from-discussion-to-delivery) creates a Conversation and persists input. No base is pinned during discussion. This matters when a week passes before the first coding request. Each delegated objective starts a fresh Run with its own [base](../../src/orchestration/leader.ts#L290-L302) and [single plan](../../src/store/plan.ts#L174-L181).

After PR #42, a question stays in chat. **Start work** creates another Run. **Follow up on #42** targets the original one. A new objective leaves active PR monitoring and its repair budget on the old Run. A result card links back to the exact work. No latest-Run pointer can retarget a pending send, draft, decision or wake.

### Room membership

Show each recipient’s chat usage and linked Runs separately. Label Lin’s response **Second opinion** and link **Required review** to Mina’s own audit and gate. Each leader dispatches and accounts for its own worker usage independently.

A room projects authorized conversation events from its members, including permitted Run status cards. Removing or archiving the first member leaves the room and the other members intact. An empty room has no delivery target. Each member has a conversation generation, even before its first send. Advance it on removal and never reuse it on rejoin. Check current visibility for every historical read, including previews, notifications and activity counts. Earlier membership conveys no access.

Give each room a distinct ID, never a Run or team ID. Starting from Home requires confirmation and fresh bindings. Leave Home history in place. Limit mixed rooms to eight members. A Bot member requires its own active workspace binding. A direct tool member uses the room workspace and ordinary tool authorization. Two Bots on the same tool still have different identities. Joining grants no access to other members’ Runs.

### Choosing a target

- Preserve the [terminal rules](../../src/tui/dashboard/composer.ts#L142-L176). Exact Run participant names win. A bare local `@tool` opens a native pane. Addressed instructions keep their managed paths. Contacts in notification commands are a different namespace.
- Reserve tool names, `leader`, `review` and existing control names when creating a handle. Normalize ASCII handles to lowercase with a letter first and a maximum of 32 letters, digits or hyphens. Allow localized display names. If a task later shadows a Bot, plain text resolves to the task and the explicit picker can still select the Bot by ID. Show the resolved kind and agent before sending. Reject unresolved or ambiguous selections.
- Add **Bots** to the existing `/agents` picker and offer management there to the local owner. A bare Bot address selects a draft. Send commits the selected message or work request. Switching back restores that recipient's draft. Existing `/new`, `/resume`, arrows, Tab completion and native pane shortcuts keep their meanings.
- A typed address is a leading input gesture. Body text, pasted quotes, filenames and assistant output cannot add recipients. No `@all`. Recheck the selected ID and revision even when the user tapped the picker a moment ago.

### Lifecycle

Creating or selecting a Bot starts zero sessions. Changing a default increments the definition revision. New bindings use a reviewed route. Existing bindings keep their route while authorized. Switching provider in an open conversation requires an explicit handoff with a preview of the transferred context. An unavailable account or provider pauses execution. Never fall back silently.

| Local action | New work | Already accepted work |
| --- | --- | --- |
| Pause | Reject new sends, triggers, maintenance, turns and dispatch attempts. | Hold queued input. Show running attempts and record their outcomes. Do not kill a process or start a follow-up. |
| Drain | Close admission and persist a cutoff for each current binding. | Finish only work authorized before the cutoff. Allow its bounded completion turns while grants still hold. No new assignment, automatic retry or publication. Pause when settled or when the deadline expires. Surface unresolved gates, unknown effects and live attempts. |
| Stop | Target the exact conversation or Run attempt. | Record the stop request. Confirm termination before releasing ownership. An uncertain stop stays visible. Other members continue. |
| Resume | Require a current owner decision and recheck the binding, route, grants and limits. | Reconcile and wake still-eligible input. Keep stale, revoked or uncertain work held for inspection. |
| Archive / restore | Archive only after quiescence. Reserve the handle and disable triggers. Restore paused. | Retain history, receipts and closed bindings. Require explicit reactivation. |

Pause and Drain are alternative ways to close admission. Persist the transition under the same guard as new work. Pause, Drain, reset and rebind cover the Conversation, queued occurrences and every linked Run under the affected binding. Drain records the IDs of eligible messages and attempts. Allow completion events only when they refer to those IDs. A blocked gate stays visible and receives no automatic answer. Never use wall time alone to decide eligibility. An expired deadline cannot prove a process exited. Quiescence requires no live or uncertain owner and an explicit disposition for outstanding work.

**Settlement stays available.** Check lifecycle and applicable generations at enqueue, before claiming each new turn or attempt, and immediately before delivering context. Cover live streams, background wakes, direct Run actions, retries and restart. A paused or retired binding still accepts matching reports, ACKs, exit evidence, reconciliation and cleanup. These may update only the original attempt. They cannot authorize further model calls or side effects. If a dispatch already crossed its final admission check, show it as in flight. Use Stop to interrupt that attempt. A late result cannot complete a replacement.

**Reset and deletion.** Serialize Home reset and member replacement with first send. Fence the old generation, resolve outstanding effects and confirm the old writer released its session before activation. Retain a tombstone on Run deletion. Deleting one Run leaves the Conversation intact. Reopening a reset Home requires a fresh generation and a fresh session on next send. Reset preserves Bot knowledge, subject to its own policy. Never redirect old drafts, pending deliveries or approvals.

## One send, end to end

1. Add typed intents to [RPC](../../src/runtime/rpc/protocol.ts) and the [router](../../src/runtime/rpc/methods/routing.ts). The phone uses [the gateway allowlist](../../src/remote/access.ts) and a [Runtime recheck](../../src/runtime/rpc/methods/runs/remote.ts). Authenticate callers independently of the supplied text. A scheduled occurrence has a distinct source identity.
2. Check current read grants before receipt lookup, including the [early launch return](../../src/orchestration/leader.ts#L219-L241). Compare a caller-scoped request ID and fingerprint of the action, expected target, versions, body, ordered attachment digests and any confirmed work base. A changed payload conflicts. An authorized duplicate returns its receipt before checking new work eligibility.
3. Resolve the workspace, recipient, conversation ID or explicit absence, binding generation and route. Check workspace grants, room revision and document selection when applicable. An exact Run action also names the Run, participant and any required attempt or gate. A reset advances the generation even before first send.
4. Stage private files before commit. Serialize first send per address. Recheck grants, generation, uniqueness and any concurrent receipt in `orchestration.db`. Two independent sends expecting absence yield one creation and one stale draft. For chat, commit the binding and Conversation if needed, input, queue entry, revision, wake and receipt together. A reply carries conversation and message IDs. No Run ID is required.
5. For delegation instead of chat, use the [launch lock](../../src/orchestration/leader.ts#L189-L257) and [atomic Run creation](0003-chat-schema.md#one-queue-per-participant). A first instruction may delegate directly. Follow-ups target the selected participant's queue. Never copy the entire transcript. No model call, upload or process start inside a database write. Reconcile orphan staging files against committed references.
6. After commit wake the exact owner through the [scheduler](../../src/runtime/jobs/scheduler.ts#L50-L99). Revalidate eligible input, binding, route and grants at claim and delivery across live, detached and recovered paths. Persist a matching outcome once. A wake with no eligible work starts nothing. Never replay uncertain external effects.
7. Project authorized events before pagination. Use a stable insertion ordinal for room order, a cursor scoped to room, audience and roster revision, and Conversation ID, item ID and revision for deduplication. Read-only views never claim input. Show acceptance, execution and result delivery separately.

## API and permissions

All Bot calls below are proposals. Local means the authenticated human path on a trusted host. Treat processes bearing a Fleet agent identity as agents. Same-user filesystem access remains within the host trust boundary. A Bot role, icon or prompt cannot grant access.

| Operation | Local owner | Phone | Agent or external event |
| --- | --- | --- | --- |
| `bots.list`, room and activity reads | Scoped workspace | Existing observer scope, public labels, visible Conversations and eligible Runs only | No roster enumeration |
| Define, edit, rebind, pause, drain, resume, reset, archive or restore a Bot | Explicit action with expected revisions | Denied | Denied |
| Create a new room or explicitly add a member | Yes, within current grants | Both `chat` and `create`, each target enabled and authorized, current membership revision for changes | Denied |
| Remove members or close a room | Explicit owner action with expected membership revision | Denied | Denied |
| `bots.send` to an existing Conversation or selected Run | Yes | `chat` plus enabled workspace binding and matching scope | Denied. Existing worker mailbox stays separate. |
| `bots.send` creating a Conversation or starting work | Yes | Both `chat` and `create`, enabled workspace binding, [host grant](#phone-work-and-limits) (Ask by default) | Denied |
| `bots.receipt` | Same caller and workspace | Same pairing, scope and applicable grant | Denied |
| Memory policy, curated notes, schedules, provider defaults | Local owner only | Denied | Suggestions have no write authority |
| Run an approved automation | Within the saved scope | No rule management | Runtime authenticates the occurrence and checks target, action and results grants. No direct event authority. |
| Automatic notes | Runtime under the owner's scoped policy | No write API. Only individually authorized Home sources are eligible. | Candidate data only. Runtime validates and commits. |
| Decision, tool approval, stop, publish, merge, maintenance | Existing independent paths | Existing distinct grants and preconditions | No new authority |

Creating a room or changing its roster starts no Run. Apply existing tool authorization plus the room checks to direct tools. A phone with only `chat` cannot change membership.

Each workspace binding starts with local-only invocation. The owner may enable the workspace’s trusted Remote audience. Explain that existing paired devices with applicable grants will then be eligible. Existing observers can still read otherwise visible Run history. Do not place private memory or credentials in snapshots, receipts or notifications. Enforce the same invocation restriction on direct sends, membership changes, queued wakes and direct Run operations. A Home session that uses private notes needs enforced read and send isolation on every path before first injection. Only the local owner may explicitly widen the audience after reviewing what could surface in replies. If isolation cannot be guaranteed, keep private notes off. Disable protected Bots unless every access path enforces the binding.

Advertise `botAddressingV1` only when the Runtime, gateway and durable write path can all enforce it. An unknown method or missing capability hides Bot actions. Keep the unmodified draft with an unavailable recipient. A client may continue ordinary direct chat. It may never replay a Bot send as direct text. Bot drafts use a versioned key scoped to origin, device, workspace ID and applicable generation, context, recipient kind and ID, conversation generation, action and optional Run and participant. Do not persist file bytes.

### Phone work and limits

The host owner sets a separate phone grant per Bot workspace binding. The phone can see the effective mode, never change it or inherit a local default. Preview the objective, base, actions and limits before **Start work**. Require confirmation for inferred work. Pin the grant at admission and recheck before dispatch. Reject an incompatible existing session rather than silently widening access.

| Grant | What the owner permits |
| --- | --- |
| Ask | [Current Remote default](../../src/runtime/rpc/methods/runs/remote.ts#L100). Keep native approval requests. |
| Auto inside the workspace | Only for a verified adapter and transport that enforce the workspace boundary without prompts. Test `workspace-write` separately; do not map this to today's `auto`. |
| Full access | Explicit host opt-in only. Explain that [Codex](../../src/agents/codex.ts#L307-L310) can run with `danger-full-access` and no approvals, and [Claude Code](../../src/agents/claude.ts#L75) with `bypassPermissions`. |

Phone edits require Workers or a dedicated worktree for Self. If neither is available, block edits, including in plain folders. A worktree isolates changes, not host permissions. No mode replaces review, audit, publication or merge gates.

Set two independent limits on each binding. Reserve capacity across all callers, including retries and later automation. Keep the existing per-Run and per-task limits.

- **Concurrent Runs.** At capacity, queue accepted objectives in order without launching. Free a slot when a Run ends and recheck admission before launch. Other chat remains usable.
- **Daily usage.** Account for chat, leaders and workers together. Show the unit, consumption, reset time and in-flight work. At exhaustion stop new model calls, hold accepted work and notify once. Recheck at reset; never clear an owner Pause. Offer tokens only with reliable [usage reports](../../src/store/usage.ts#L74-L79). Reported usage can lag an in-flight call; it is not a hard spending guarantee. Missing expected data blocks further budgeted calls pending reconciliation. Otherwise offer a measurable ceiling such as attempts or execution time, clearly labelled instead of tokens.

## Persistence and recovery

Use [local Markdown for Bot knowledge](0001-storage.md) and the shared SQLite profile for routing, version approvals and transactional state. No Bot definitions in repository files or startup settings. Follow [RFC 0003's execution boundary](0003-chat-schema.md#source-and-scope). The following rows summarize the proposed extensions.

| Row | Invariant |
| --- | --- |
| `bots` | Unique profile-local ID. Revision guards lifecycle, display name, role source and default route reference. No credentials or client-provided executable. |
| `bot_workspaces` | At most one active workspace per Bot in v1. Keep a monotonic workspace generation, scoped grants, Remote opt-in, phone mode, concurrent Run limit and daily budget. Reserve each normalized handle within its workspace even on archive. |
| Conversations and turns | Keep the native reference and writer generation on the Conversation. Record each attempt separately. |
| Agent mail and human input | Queue mail references and human input in orchestration. Preserve routing, ACKs and caller keys through retries and deletion. |
| Work items | One originating Conversation item per linked Run, committed with the Run. Other destinations receive authorized results only. |
| `rooms` · 1C | Independent workspace-scoped ID, title and membership revision. A room can exist before any send. |
| `room_members` · 1C | Key by room, recipient kind, recipient ID and conversation generation. Require a live workspace binding for Bot members. Preserve retired generations and enforce one active membership per recipient. |
| `bot_bindings` | Enforce one current generation per workspace, context and typed recipient. Map each generation to one core conversation ID. Every linked Run carries the immutable binding reference. Use the room member's generation directly. Pin the workspace generation and route on the binding and approved document revisions per session. Retain closed generations and record resets even before a first send. |
| `bot_document_revisions` · phase 1A | Bot ID, revision, parent, source, author and manifest digest. Approve use for a specific workspace generation, route and audience. Revert appends a revision. |
| `bot_memory_policy` and `bot_memory_progress` · phase 2 | Source grants, route, limits, occurrence, policy version, learned head and per-Home checkpoints scoped to the workspace generation. Keep receipts and suppression references, never learned text. |

[Schema v3](../../src/store/db/orchestration-connection.ts) creates Conversations and Runs in one profile. **Known gap:** the current store can upgrade v1 and v2 in place, even on a read. Do not use a historical profile for these trials. The greenfield target supports v3 only: reject earlier formats before any write, including an implicit upgrade. Do not build a migration or downgrade path. If a component cannot enforce it, refuse startup rather than claiming readiness or starting a different writer. Recovery means [restoring a verified profile](0003-chat-schema.md#source-and-scope), not downgrading a binary. Stop admission, account for outstanding effects and surface uncertainty before resuming.

## Knowledge and unattended work

**Knowledge.** Phase 1 injects only the approved role. Phase 2 adds [curated documents](0001-storage.md) and optional [automatic memory](0001-memory.md). Keep these audiences distinct.

| Context | Eligible input | Exclusions |
| --- | --- | --- |
| Owner Home | Approved role and selected Home notes under the active policy | Other workspaces, rooms, retired versions and unapproved sources |
| Independent chat or room member | Approved role and explicitly selected, permitted instructions | Personal memory, peer history and automatic learning |
| PR watch | Approved task scope, current PR evidence and bounded instructions | Home notes, inherited sessions and publication credentials. [Repair](#unattended-writes) needs separate authorization. |

Keep project rules under their existing project owner. A future project knowledge document would need its own workspace approval. A future private chat could opt into personal notes only after a separate audience decision and a clean session. Phase 2 keeps personal recall in Home.

**Forward** selects one source message or excerpt and one destination. The preview names the target, body and explicitly included attachments. Recheck both scopes at commit. Forward as quoted data with provenance, never a live approval or transferable authority. Cancel makes no delivery. Phase 1 excludes cross-workspace forwarding, automatic memory writes, Bot-to-Bot mentions and automatic sharing of decisions or tool output.

### Host availability and automation

**1D starts with an always-reachable gateway, not an always-running model.** Support installing, starting, checking and removing a login service for the [managed gateway](../remote.md#maintain-a-host-from-the-phone) on the host. It survives terminal exit and starts the [idle-retiring Runtime](../../src/runtime/server.ts#L54-L62) on demand. The phone shows last successful contact and marks stale state offline when the host sleeps or disconnects.

Replace [sampled Run notices](../../src/remote/push.ts#L28-L32) with notifications derived from committed orchestration facts, independent of display storage. Keep a durable cursor per subscription. Notify on a decision or chat question (even without a Run), result, Pause holding accepted work or budget exhaustion. Ignore token revisions. Deduplicate by event and recipient, recheck access before sending and keep push payloads generic. On restart resume from the cursor; on a gap refresh outstanding Activity. [Activity across workspaces](0001-mobile.md#activity-across-workspaces) remains authoritative even when push is lost.

For scheduled rules, memory upkeep in Phase 2B and PR watches in Phase 3, opt into a managed host that keeps the shared Runtime available or reconnects it on a due tick. Without a host, show the rule as offline and the last successful check. On reconnect reconcile durable occurrences and claims before new launches. No phone timers or per-Bot polling processes.

Support [Home, selected Chat and new Chat](0002-conversations.md#automation-routing) for authorized rules. Resolve the execution and result destinations independently. Prove routing with local manual occurrences before allowing a recurring trigger. Queue compatible trusted work in an existing Chat. Refuse a missing or incompatible target. A passive result card grants no permission and cannot wake an agent.

### Unattended writes

**A trigger grants nothing.** Apply the same checks to manual and scheduled rules, PR watches and [automatic follow-up](../guide.md#automatic-follow-up), including PRs Fleet opened itself. The owner authorizes a workspace, objective, scope, inputs, tools, budget and [publication level](0002-conversations.md#publication-and-merge). An occurrence cannot widen them. A human gate still waits for a person. Record skipped work and exhausted budgets.

| Input | Maximum action within the grant |
| --- | --- |
| Owner instructions and pinned project inputs | Implement and self-test in the task worktree, as an interactive Run does. |
| PR or issue text from verified repository owners, members, collaborators or accounts explicitly trusted for that source | In-scope repair on a same-repository head when authorized. Trust as an input source never makes an account a reviewer or publisher. |
| Outside contributor, fork head, unknown author, changed or incomplete input | Diagnosis in a fresh context only with the access limits below. Otherwise hold for the owner. |

**Check the data, not just the PR opener.** Pin the head and the exact external inputs. Verify authorship and edits of descriptions, comments, threads and reviews, including pagination. Recheck before dispatch and publication. Reclassify changed inputs before use. A repair needs the log of the failed check. Keep it out of the wake and let the agent read it as untrusted data. The log of a fork head is outside input. A trusted author can still quote hostile text, and neither a public-repository warning nor a prompt protects the host. The provenance check narrows who can reach an agent. It does not remove the risk.

**What isolation is for.** State today's position plainly. Agents run as the owner's OS user. Auto mode starts Claude with [`bypassPermissions`](../../src/agents/claude.ts#L328) and Codex with [`danger-full-access`](../../src/agents/codex.ts#L437), and a native CLI needs its own login and its provider's network to run at all. An agent can therefore reach what the owner can. Review, audit and gate bound the commit that is published, not what happens while an agent works. A linked worktree or a stripped Fleet environment is not isolation.

Fleet does not build an OS sandbox. An adapter declares what its CLI can enforce, as it declares other native capabilities, from a real run. Codex already runs reviews with `read-only` and offers `workspace-write`. A read-only label alone does not qualify a route. For outside input, verify that the adapter and transport deny edits, restrict reads to approved inputs and prevent arbitrary outbound requests. Permit the native provider connection without exposing credentials to agent tools. If any limit is unproven, hold the occurrence for the owner. These requirements do not block owner-directed work or authorized repair on verified trusted inputs; both retain automatic approval.

Keeping publication credentials away from agents is a goal, not today's state. The Runtime [publishes after its own checks](../../src/orchestration/delivery.ts#L32-L96) and never runs project code under that grant. The OS does not yet stop an agent from pushing by itself. Narrow this per adapter as enforced modes are proven.

**Repair admission.** Today's [GitHub query](../../src/integrations/github.ts#L8-L13) and [repair recommendation](../../src/orchestration/follow-pr.ts#L17-L35) do not establish provenance. Add the shared check before admitting repair, not just at rule creation. Recheck provenance on every repair, including automatic follow-up. Hold a failed check for the owner. Keep [wakes free of external text](../../src/orchestration/follow-pr.ts#L236-L243), bounded repair rounds and fresh review, audit and gate on every replacement commit.

For the first external event, use one user-enabled PR watch that only diagnoses. Add repair for trusted authors after it. Reuse the read-only inspection logic from [follow PR](../../src/orchestration/follow-pr.ts#L158-L253) and [job admission](../../src/runtime/jobs/scheduler.ts). The existing `pollPR` loop can request repairs and enter publication or merge paths. Keep it unreachable from a diagnosing occurrence. For [diagnosis](0002-conversations.md#automation-routing), use one turn in a fresh Chat, without a Run or Home context. Require all three access limits or hold the occurrence. Deliver only the approved report as a passive item in the selected project Chat. A separately authorized repair of verified trusted input starts a fresh governed Run.

- Store each authenticated source delivery once. Coalesce repeated failures by rule, repository, PR, head and check-run attempt. Claim with a renewable lease and fencing generation. If a crash happens after launch, reconcile the keyed receipt before another claim. Recheck the rule, workspace generation, head and lease at launch and before accepting a result. A changed head supersedes stale work.
- Allow outside-input diagnosis only on a route that enforces all three [access limits](#unattended-writes). Otherwise show the event for owner review. A diagnosing occurrence makes no write, approval, publish or merge. A repairing one publishes only under the rule's saved setting. Stop on manual takeover, lost authorization, quota pause or exhausted existing retry budget. A new webhook ID cannot reset that budget.
- Scheduled jobs specify time zone and occurrence ID. Coalesce missed ticks to one after reconnect, suppress duplicates during clock changes and show the next run. Require explicit permission to send data to the chosen provider. Defer inbound Telegram, cloud relay and generic webhooks until this path is proven.

An engineering assignment can still delegate through normal task dispatch. The developer self-tests. Independent review, exact-commit [audit](../../src/governance/audit.ts) and [publication authorization](../../src/orchestration/delivery.ts) remain mandatory where applicable. Neither a second Bot's reply, a role label nor an instruction in a Skill is audit evidence.

## Delivery plan and exit criteria

| Stage | Reviewable change | Must pass before advancing |
| --- | --- | --- |
| 0 · Coordinator rules | [One-task execution, a thin chat agent and results as input](0002-conversations.md#who-coordinates). No shared coordinator. Native Fork later. | Test two Runs in one Conversation with dispatch. Require the same proof before enabling leader execution. Record lost constraints, answered rationales, chat turn length, wait, sessions and usage. |
| 0 · Prototype B | [Single database plus logs first](0003-chat-schema.md#proof-before-enabling-writes); optional display-only split if needed. | Test unread input, restart, restore and concurrent streams. Publish the measurements before cutover. |
| Core cutover | Switch all human sends to the participant queue in orchestration. Ship local [Self and Workers](0002-conversations.md#who-edits) independently of the registry. | With no Bot module, edit in a plain folder and restart. In Git launch A and B, answer A's question while B runs, repair A and reject a stale base. Verify no duplicate or cross-Run effects. |
| Unattended work · before enabling outside-input diagnosis or rule-based edits | [Input provenance](#unattended-writes) and [shared delivery checks](0002-conversations.md#publication-and-merge), including existing follow-up. | Inject an outsider comment into Fleet's own PR and change a pinned input. Assert that no repair starts, and that follow-up on trusted input still repairs. On a proposed diagnosis route, verify that edits, reads of an unrelated synthetic secret and requests to an unauthorized endpoint all fail. Without that proof, hold the occurrence. Verify author notification and uncertain merge recovery on both paths. |
| Rules · after the core, independent of 1A–1D | [Manual and scheduled rules](0002-conversations.md#automation-routing) that queue a chat turn or start governed work in a selected Chat or a new Chat. Home becomes a target with 1A. | Queue behind a busy turn, duplicate a trigger, miss ticks while the host is off, fail and time out the check-first command, reset or delete the target, revoke output access and restart after acceptance. Assert no duplicate execution or result. For started work assert the same review, gate and publication checks as an interactive Run, and that an occurrence cannot raise the rule's saved publication setting. |
| 1A · Bot identity | Add one local workspace, registry, Home, approved role and picker. | Test direct turns, restart, isolation, rename, archive, replaced roots and rebind. Creating a Bot starts no model. |
| 1B · Delegation | Launch A and B from one Home, follow up on A and continue chatting. | Race duplicate requests, drift, reset, Pause and revocation. Crash around commit. Verify exact receipts, separate sessions and zero cross-Run approvals. |
| 1C · Rooms | Add local rooms, independent chats and roster checks. | Test two Bots on one CLI, an empty room, stale drafts after removing and rejoining an unused member, separate costs and review gates. |
| 1D · Phone, independent of 1C | Login service, host grants, limits, cross-workspace Activity, notices and receipt recovery. | Pass the [locked-phone test](0001-mobile.md#activity-across-workspaces) without rooms. Test unsupported actions, revocation, delayed uploads, lost responses, late results after Drain and concurrent terminal sends. |
| 2A · Handoff and knowledge | Explicit forwarding first, then curated notes, skill documents and offline Bot import. | Cancel, inaccessible source, deleted attachment, concurrent edits, provider switch and undo. Verify no accidental grant or memory copy. |
| 2B · Automatic memory | Scoped capture, then tool-free scheduled cleanup, using existing host jobs. | Verify source eligibility, corrections, no per-note prompt, concurrency, usage limits, provider isolation, missed ticks, Undo, Forget and stale restore. |
| 3 · PR watch | One rule on a managed host, triggered by an external event. Diagnosis first, then repair for trusted authors. | Check changed heads, handover, lease expiry and bounded retries. With an outside author, a fork head or incomplete data assert zero repair, push, approval or merge calls. With trusted authors assert that repair stays in scope, passes review and gate on each commit and publishes only under the saved setting. |

Before the core cutover measure a long chat with no Runs, many linked Runs and one long engineering Run. Record p95 send and settlement latency, bytes rewritten and lock time. [Run metadata](../../src/store/db/runs/run-store.ts) still includes leader attempts and [edits](../../src/store/store.ts) can load all mail. Keep direct chat independent of those costs. Verify a bounded timeline page never requires loading all linked Runs.

Verify dependency direction in the import graph. With the Bot handler absent, ordinary chat, worker dispatch and audit must still run. Protected reads and new launches must fail closed. Race Pause and Drain against live and detached hosts. Confirm that a worker report commits once without a new turn after Pause, and a timed-out Drain exposes uncertain attempts. Rebinding must leave the original Bot ID intact and grant the new workspace no historical access.

Use offline fixtures with two native adapters and distinct synthetic secrets. Inspect actual prompts for cross-member leaks. Exercise the TUI through a pseudo-terminal, the gateway with two differently authorized devices, and the packaged web client at phone sizes. Check iOS Safari and Android file pickers and keyboards on devices before claiming parity. Review implementation PRs independently. Roll back by closing admission, settling active attempts and retaining receipts and ordinary direct chat.

## Release boundaries

- Require a [verified target](0002-conversations.md#client-cutover) and current authority before writing. Keep an unsupported send unsent, with its draft intact.
- Start rooms fresh. Home history stays private. Remote requires explicit opt-in to the workspace audience and enforced access on every read. Disable scheduled cleanup for adapters without a proven private, tool-free path.
- Reuse a session only under the [existing-context rules](0002-conversations.md#automation-routing). A PR watch never inherits Home. An unsupported capability blocks that feature, not ordinary local chat.
