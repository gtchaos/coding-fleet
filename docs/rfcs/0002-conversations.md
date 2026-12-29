# RFC 0002 · Conversations, Runs and coordinator ownership

[Product scope](0001-fleet-bots.md) · [RFC 0003 · Conversation storage](0003-chat-schema.md) · [Current Runtime](../design.md)

**Decide with RFC 0003.** The owner talks to one Bot in one long-lived Conversation. Each piece of work is a work item. Behind it a Run has one fresh leader, which does the work itself and delegates only when it splits the work. The chat agent routes and does not coordinate. Review and test the core without Bots, rooms or automation. A Conversation owns the ongoing exchange. A Run owns one independently tracked objective. Opening a chat or reading a result starts no work.

| Question | Baseline |
| --- | --- |
| [Who coordinates](#who-coordinates) | One fresh leader per Run. It does the work itself by default and delegates when it splits the work. The chat agent proposes the objective and ends its turn. Results return to chat as input. |
| [Who edits](#who-edits) | Keep native editing available. Choose Self or Workers for code work, independently of permission mode. |
| [Where messages live](0003-chat-schema.md#one-queue-per-participant) | Input, claims, receipts and attempt settlement share `orchestration.db`. Agent mail enters the participant queue by reference. |
| [How replies stream](0003-chat-schema.md#prototype-b) | Test one database plus attempt logs first. Split display storage only if measured results justify it. |
| [When old paths go](#retiring-old-entry-points) | Cut over new chats and teams separately. Require evidence that old callers and outstanding work no longer need each path. |

## What Orca means by Run

An Orca [AutomationRun](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/shared/automations/history/automation-run.ts#L147-L165) records a particular invocation of a rule. It has its own ID, trigger, status and optional chat session. [Skipped triggers and dispatch failures](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/shared/automations/history/automation-run.ts#L7-L20) also have records. An [ordinary message](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/main/bots/chats/bot-chat-session.ts#L189-L217) can start a turn without that metadata.

An automation invocation and a Fleet Run can each describe work toward a goal. They count different things. Three daily summaries of one design chat give three occurrences. They may produce three chat turns and zero Fleet Runs. A separate implementation and its in-scope repairs remain one Fleet Run. A Task is one delegated unit inside it. Use **occurrence** in Fleet for the execution history of a rule, including skipped work.

## Five lifetimes in Fleet

| Concept | Durable identity and responsibility | Lifetime |
| --- | --- | --- |
| Chat | User interface to a Conversation. Draft, selection and scroll belong to the client. | A blank window needs no record. Multiple windows can open one history. Closing a window only ends the subscription. |
| Conversation | Workspace and conversation ID. Owns messages, queue, participants, read positions, chat turn history and the reference to its native session. | Persist on first accepted input. Can have zero or many linked Runs. Survives completion, native session replacement and disconnect. A Home reset retires the binding. |
| Session | Native context keyed by tool, storage scope and confirmed native ID. One writer and one assignment at a time. | A chat can reuse its session across turns. Each managed Run leader and worker assignment starts fresh. A session record may outlive its process. |
| Turn | One attempt by an agent. Identify its owning conversation or Run and the attempt ID. | Claim eligible input, stream, settle once. A turn can consume a batch. A failed start can leave no confirmed session. A retry of execution creates a new attempt. |
| Run | One objective with its own ID, leader, execution policy, mailbox and outcome. The leader does the work or splits it. A plan can add tasks, worktrees, audits and gates. | Created on accepted delegation. Can span many turns, waits and repairs. Ends according to its own checks. History survives. An existing CLI Run can have no originating Conversation. |

```text
Terminal Chat ─┐
               ├── Conversation C · Mina's Home
Phone Chat ────┘      ├── chat session S1 · turns T1, T2, T3
                      ├── item #42 → Run A · leader S2, reviewer S3      → PR #42
                      ├── item #43 → Run B · leader S4, developers, reviewer → PR #43
                      └── result from A · repair requested on #42

Rule Q → occurrence 1 → C · queued chat turn on S1
       → occurrence 2 → C · another turn on S1
Rule R → occurrence 1 → new Conversation D · fresh S5 → result card in C
```

The arrows to Runs are references. No default Run owns the composer. The chat agent cannot claim a Run's session, act as its leader or read its internal mail through the link.

## Who coordinates

**Follow Orca's three records and its one working role.** The owner keeps talking to one Bot in one long-lived Conversation. Work leaves that Conversation as items.

| Orca | Fleet | Who sees it |
| --- | --- | --- |
| [Item](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/main/bots/items/bot-items-schema.ts#L31-L49): one deliverable with a title, what done means, a status, an open question and links | **Work item** in the Conversation, shown as “#42 · In progress”. It links to its Run and PR. | The owner. It is the only unit of work in the interface. |
| [Worker](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/shared/bots/settings/bot-work-choice-texts.ts#L106-L115): a long-lived session that owns one piece of work. A follow-up continues it. It may start workers of its own up to a depth limit. | The Run's **leader**. | Internal. |
| [Run and Tasks](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/cli/skills/guides/orchestration/references/coordinator-loop.md#L3-L15): a graph, created only when work is split | The **plan** of a Run, written only when its leader splits the work. | Internal. |

A work item can exist before any Run and without one: planned work, a decision, or a change the chat agent made itself on the Self route. The Run stays the governed record behind an item: base, branch, tasks, review evidence, gate and PR.

**Every Run has one leader, and by default the leader does the work.** A fresh leader session starts with the Run identity, reads the code and implements the change itself in the Run's worktree. When the work is too large for one owner, the same session writes a plan and delegates tasks. Nothing it has read is lost and no second session is started to coordinate. Workers never delegate. The independent reviewer is always a separate fresh session. Audit and gate do not change.

| Run | Sessions |
| --- | --- |
| The leader does the work. The default. | Leader and reviewer |
| The leader splits the work | Leader, developers and reviewer |

Today a managed leader [dispatches even one developer](../../skills/fleet/SKILL.md#L16) and never edits. Change that rule and the leader's role text. A host session can already [claim and finish a task natively](../../skills/fleet/references/fleet.md#L72). Whether a managed leader can hold such a claim for its own task is unchecked. The Runtime already [computes the next step of a Run](../../src/store/view.ts#L160-L200). Taking dispatch, integration and review without a model turn is a later saving, not a requirement. A [live leader starts with one Run identity](../../src/orchestration/live-leader.ts#L149-L160). [Operations check the Run](../../src/runtime/jobs/operations.ts#L40-L53) and [the active attempt](../../src/orchestration/protocol.ts#L14-L21). [T3 Code](https://github.com/pingdotgg/t3code/blob/0a6655ab10328093c6ed77fb2ad2a49030208b36/docs/internals/00_glossary.md) and [Paseo](https://github.com/getpaseo/paseo/blob/7db8dd804bffcaf3d07511d70b9b5deb793a75b8/docs/agent-lifecycle.md#relationships) delegate on demand in the same way.

Three things are not taken from Orca. Review is required, not on request. Authority stays tied to one Run, so no session acts for two. Transcripts are not copied into a journal ([RFC 0003](0003-chat-schema.md)).

**No shared coordinator.** Do not let the Conversation session plan and dispatch for several Runs, including as a prototype. A single writer prevents concurrent use, not use of A's context or authority while acting for B. One model context cannot be partitioned, so only a prompt could keep [Home-only notes](0001-memory.md) or another Run's details out of worker instructions. Such a session also queues user questions behind leader turns. Orca does allow [one agent to hold several Runs](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/cli/skills/guides/orchestration/references/coordinator-loop.md#L17-L21). It relies on a thin coordinator and on Run state in its database, and it ties no authority to a Run. Fleet does.

Three rules keep the handoff cheap and the chat informed.

1. **The chat agent stays thin.** For code work on the Workers route it proposes the objective and ends its turn. It does not read the repository to plan. Reading the code and planning belong to the Run's leader.
2. **Results return as input.** A Run's final result and each question for the owner reach the originating Conversation as one queued input each and wake the chat agent once. This is agent input: it cannot satisfy a gate or count as a person's request. Progress updates the work card and wakes nothing. Rule results follow [automation routing](#automation-routing) and stay passive.
3. **A follow-up continues an existing session.** It goes to the Run's leader, which keeps its session for the life of the Run. A resumed task continues its confirmed session under the [existing resume checks](../../src/orchestration/workers.ts#L380-L398). A new assignment still starts fresh.

**Native Fork is a later option, outside Phase 0.** A leader branched from the Conversation would carry the discussion whole. It changes the quality of the handoff, not routing or storage, so it can be added for one adapter at a time. The parent never sees later child turns, so the way back is still rule 2. Before proposing it, pass this gate. [CLI fork arguments](../../src/agents/agents.ts#L253-L257) are not evidence that a managed protocol supports Fork. For each real adapter version and transport, verify explicit branch creation, distinct confirmed parent and child IDs, independent writer claims, unchanged parent history and reconnect to the exact child after restart. Test refusal and an uncertain response without creating a second child. Never substitute Resume, transcript replay or keystrokes. Reject a branch if its inherited context exceeds the destination's grant; a new session ID is not a privacy boundary. Show that the child follows the leader role and not the chat role it inherited, and that it leaves an earlier Run's objective alone. Measure the cost of a long discussion as the starting context of every leader turn. Adoption needs a separate review of the [fresh-session rule](../../AGENTS.md).

**Check with the core.** In an isolated profile use synthetic discussions with known constraints. Ask for “the second option” after a long discussion, start A and B, hold A for a decision, ask an unrelated question while both run and finish B. Ask why B chose a detail introduced only during execution. Interrupt after dispatch, restart, deliver A's late report and try A's stale credentials on B. Require one delivery per input, no wrong-Run effects and no unauthorized disclosure. Run it once where the leader does the work and once where it splits the work. Record constraints lost in the brief, rationales answered correctly, the length of chat turns on the Workers route, user wait, sessions, calls and tokens per delivery. Mark unavailable telemetry unknown. Nothing here changes worker freshness, independent audit or publication gates.

## Who edits

The local owner chooses a code-work preference in the shared profile. It selects a route, **not** a permission. Questions stay in chat. Show the effective route before a code request. Keep ordinary direct editing available without setup; an explicit **Start work** requests governed work regardless of preference.

| Route | Behavior | Limits |
| --- | --- | --- |
| Self | The current native agent edits under its existing workspace and tool permissions. Default for ordinary local chat. Available in plain folders. | No Fleet leader identity, dispatch, audit credit or publication authority. Serialize conflicting edits or use a separate worktree. |
| Workers | The chat agent can inspect to answer a question. For code work it proposes the objective and ends its turn. The Runtime admits a Run on a verified committed base and starts [its leader](#who-coordinates). | Require an enforceable tool policy on the chat route. In a plain folder explain the missing base and offer Self explicitly. Never silently switch routes. |

**A chat agent is not the local owner.** The [current caller check](../../src/orchestration/protocol.ts#L14-L21) treats an absent role as the user. Simply omitting the leader environment would be unsafe. Give chat processes a scoped agent identity, reject it on owner-only and Run operations, and allow only typed proposals for delegation. Verify this on live, detached and resumed paths. This protects Fleet entry points, not the host filesystem from another process with the same OS access.

Pin the choice and permission scope on admission. A preference change cannot retarget pending sends, change an active Run or widen a session's permissions. Require an explicit fresh session when its policy cannot safely change. A local preference cannot grant a phone or rule native write access. If an adapter cannot enforce a mode, disable that mode only. Keep standalone native panes independent.

## From discussion to delivery

1. **Ask.** “How does login work?” creates C, queues a message and starts a chat turn. The reply and a follow-up share S1 when the provider supports it. A direct answer has no Run, plan, Git base or worker. A standalone native pane remains outside this flow.
2. **Delegate.** “Fix it and open a PR” can lead the native agent to propose an objective using a typed Runtime operation. The user can also choose **Start work**. Show the objective, checkout, committed base, allowed actions and selected inputs. Require confirmation unless an existing scoped grant covers them. An agent's prose cannot authorize work. An ambiguous request stays in chat for clarification.
3. **Launch.** Recheck the workspace and HEAD outside the database write. [Commit the objective, Run, link and receipt together](0003-chat-schema.md#one-queue-per-participant) before starting its fresh leader. Send only the approved brief and attachments. Keep the original conversation session available. A lost response returns the same Run. If HEAD drifts before [branch creation](../../src/store/plan.ts#L88-L92), pause planning, reconcile claimed or unread work and require a fresh base decision. Never convert a folder chat into governed work.
4. **Continue talking.** “Why this approach?” goes to C. Only authorized status and result events enter its timeline. Direct instructions for A use the labelled **Follow up on #42** action. The agent may propose that target. Require selection when ambiguous. Revalidate the Run, participant, applicable attempt and binding at commit. A chat reply cannot satisfy a gate.
5. **Start another objective.** Create B against a newly checked base. Opening #42 does not put its changes on HEAD. A may still be monitored. Isolate concurrent edits in separate worktrees or queue conflicting work. Show the queue to the user. Keep both Runs' budgets, evidence and approvals separate.
6. **Return to A.** A repair for #42 targets A under the [existing repair checks](../../src/orchestration/delivery.ts#L247-L268). Reject an obsolete PR head or ineligible repair. No context, claims or approvals move from B. A late result updates its own card and arrives [once as queued input](#who-coordinates), never twice.

### What crosses the boundary

- **Into a Run.** The owner can write the brief directly or the chat agent can draft it from selected discussion. Include the objective, chosen approach, constraints, acceptance checks and selected files. Resolve “the second option” to actual text before launch. Show exactly what leaves chat. If private context was available to the drafter, require the owner to review and release the exact brief and attachments. Never auto-export memory or the transcript. An explicit local request within an existing grant needs no duplicate prompt when the inputs and scope are already authorized. Bind the receipt to that content, action and base. Launch does not authorize publication.
- **Clarification.** A [leader question before planning](../../src/orchestration/leader.ts#L553-L560) ends its turn. Show the attributed question on its work card. **Answer** opens a draft bound to the Run, participant and question ID. Recheck that the question is still open and the binding valid, queue the answer once for that participant in orchestration and wake only that participant. A normal send still goes to chat. A gate uses its own decision action, never this reply path.
- **Back to chat.** Publish an authorized summary with the objective, outcome, rationale supplied by the leader, checks and commit or PR reference. Recheck the audience on read. The final result and each owner question arrive as [one queued input](#who-coordinates) and wake the chat agent once. Progress cards stay passive and enter no context. A result carrying untrusted external text stays passive. For “why Redis?” cite the selected rationale or offer **Follow up on #42** if missing. Do not infer a reason from status or expose internal mail, raw logs or a diff by default. If the destination closes, hold the result for inspection; never redirect it to Home.

**Navigation.** Keep bare startup and **/new** blank. **/resume** can list conversations and existing Runs with distinct labels. A conversation opens its transcript. An explicit Run ID, **fleet --resume ID**, **--run**, worker link or decision still resolves the exact Run. **fleet resume leader** remains recovery. Keep drafts separate by conversation generation and optional Run and participant. Previewing history cannot retarget a draft.

## Automation routing

Orca [chooses an existing chat or starts one](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/main/automations/bot-automation-launch.ts#L270-L309), [queues a turn](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/main/bots/chats/bot-chat-delivery.ts#L33-L71) and [tracks result routing separately](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/main/automations/bot-automation-launch.ts#L205-L258). Fleet proposes the following choices for local rules. External thread connectors remain future work.

| Setting | Options | Meaning |
| --- | --- | --- |
| Trigger | Manual, scheduled, authenticated event | Determines occurrence identity and source. |
| Check first, optional, for scheduled rules | One command as a named argv array, with a time limit | Runs before admission. A nonzero exit, an error or a timeout skips the occurrence and starts no model. |
| Runs in | Home, selected existing Chat, new Chat per occurrence | Resolve a pinned Home binding, an exact conversation ID or create an independent conversation once. Opening a UI is optional. |
| Action | Chat turn or start work | A turn uses the destination's queue and permitted context. Start work uses the destination as the originating conversation and creates a work item with a separate Run. |
| Publication, for Start work | None, draft, ready or merge | Chosen by the owner when saving the rule. The Run is governed like an interactive one and an occurrence cannot raise the setting. |
| Results to | Execution Chat, Home or another approved Chat | Deliver a passive result card. Each destination has its own read, audience and delivery checks. |

| Example | Runs in | Action | Results to |
| --- | --- | --- | --- |
| Summarize this week's design discussion | Selected design Chat | Chat turn | Same Chat |
| Morning reminder based on personal context | Owner Home | Chat turn | Home |
| Diagnose a failing check on an outside contributor's PR | New Chat | Start work · read-only | Original authorized project Chat |
| Repair a failing check on a collaborator's PR | New Chat | Start work · publish to that PR | Original authorized project Chat |
| Schedule an independently tracked report | New Chat | Start work under a scoped rule | Home |
| Update dependencies every Monday and open a PR | Home | Start work · publish `ready` | Home |

**Who may write unattended.** A manual or scheduled rule carries a prompt its owner wrote and may start work that edits, passes review and gate, and publishes under the rule's saved setting. What decides is [who wrote the text the work reads](0001-fleet-bots.md#host-availability-and-automation), not the trigger. Work on text by repository owners, members and collaborators may repair when the rule allows it. Text by an outside author, a head from a fork or incomplete data limits the occurrence to diagnosis. Fleet cannot tell what a scheduled prompt will read, so saving a rule that starts work for a public repository asks the owner to confirm.

**Existing context is authority-sensitive.** Show the owner which prior context the rule can use and who can read its answer. A reused session can recall earlier turns. Permit that mode only for a trusted source authorized for the full session, effective tools and audience. Keep the ordinary execution transcript visible under its own access rules. A different result destination needs separate approval to release the output. A results setting cannot hide the execution transcript. Reject incompatible combinations during configuration and again before execution. Do not silently switch to Home or a fresh chat. External PR text stays out of Home's native context. Its result card is passive data and excluded from prompt replay and automatic memory.

**Target identity.** Bind an existing Chat by Bot, workspace and conversation ID. Pin Home to its approved generation, including an unused Home that may be created on first delivery. A reset requires explicit retargeting. A new Chat gets a fresh ID and session per admitted occurrence. An authorized retry resolves the saved ID. Result delivery to the execution Chat reuses its existing event when possible.

**Check first.** Orca's [`--precheck`](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/docs/site/content/docs/cli/automations.mdx) skips a scheduled run when a shell command fails, so nothing starts when there is nothing to do. Take the rule and tighten the form. The owner saves one command as a named argv array with the rule, as [setup and check commands are pinned](../../src/governance/git.ts#L183-L188). No shell string. It runs in the rule's workspace as [the project's program, without a Fleet identity](../../src/governance/audit.ts#L164-L167), under a time limit. Its exit code is the only thing read. Its output goes to a log and never into a prompt. Record the skipped occurrence with the exit code or the timeout, so a rule that always skips is visible. A manual occurrence does not run the check. A passing check grants nothing: admission still rechecks the rule and its grants.

**One occurrence, one admission.** Deduplicate by rule and stable scheduled slot, manual request ID or authenticated event key. Pin the rule revision, source, workspace, route, target generations and result scope on first acceptance. A rule edit cannot turn a retry into a new occurrence. Persist skipped and rejected outcomes without starting a model. Commit the exact Conversation ID, input or delegated Run and admission receipt with the occurrence in orchestration. A duplicate returns that original authorized destination. Never look up a renamed handle on retry.

**Busy, revoked or offline.** For a chat turn, queue behind the current turn with a distinct operation ID. For Start work, use the same keyed launch as an interactive delegation. Keep raw event text out of the chat session. Never batch a rule with human input or another occurrence. Recheck the rule and grants at claim and before delivery. A reset, deleted target, stale head, revocation or changed audience holds pending work for inspection. Cancellation withdraws unclaimed work or requests a stop of its exact attempt. Reconcile uncertain effects before retry. Host restart must recover the committed target and pending wake.

**Completion and delivery.** Track execution outcome and result delivery separately. Correlate a turn by its operation and attempt, or work by its Run ID. Commit a pending result with the outcome. Deduplicate delivery by occurrence, result version and destination. A lost receipt retries only that delivery. A blocked result stays inspectable by the authorized owner. A receipt, result card or status update never triggers another rule or grants publication rights.

## Feasibility and migration

**Feasible as a staged core change.** Bot addressing and routing are straightforward once the conversation can execute independently. The expensive part is removing the assumption that every chat has a Run. A history index alone cannot support a discussion with zero Runs. A shared native session for chat and delivery would couple credentials, instructions and retries across assignments.

| Current constraint | Proposed change and proof |
| --- | --- |
| [Chat creation and watch](../../src/runtime/rpc/methods/runs/conversation.ts#L34-L116) use Run directories. [Messages](../../src/store/db/schema/create-core-tables-sql.ts#L21-L40) require a Run foreign key. | Move all new human input to [participant queues](0003-chat-schema.md#one-queue-per-participant). Preserve existing Run history and IDs. Prove startup, streaming, read positions, file handling, rename, search and restart with zero Runs. |
| [Live admission](../../src/orchestration/live-leader.ts#L232-L269), [background turns](../../src/orchestration/leader.ts#L605-L656) and recovery use leader state. | Extract shared queue reservation, attempt settlement and wake rules with an explicit owner. Keep leader prompts, task checks, Run environment and publication paths exclusive to Runs. Test disconnect, interruption, stale completion, busy sessions and retry on both transports. |
| [Writer claims](../../src/orchestration/session.ts#L82-L139) currently identify a Run directory and agent. | Add a conversation owner reference without changing the global tool, storage scope and native ID lock. Test two clients, a conflicting native writer, child survival and release after failed persistence. |
| Chat capabilities and agent tools can outlive a client. | Ship a route only after proving tool and permission enforcement, usage accounting, prompts, logs and recovery for both owners. A chat turn never receives a Run leader identity. Prove the [selected route](#who-edits) independently for each adapter and transport. Prompt text is not enforcement. |
| Older hosts and clients assume a Run exists. | Negotiate conversation support separately from Bot support. Keep legacy Runs and IDs intact, resume them in place and never import their native sessions into a new conversation. Reject unsupported targets without replay. Apply the [migration guard](0001-fleet-bots.md#persistence-and-downgrade) before new writes. |

**Rollout.** The [current contributor guide](../../AGENTS.md) still requires a Run for first-message history and recovery. Update that rule and the client capability contract when enabling independent conversations. Replace the current Run, Turn and Session glossary rows with their proposed meanings in that change, leaving one definition each. Preserve the fresh-session rule for each new managed assignment. First prove a conversation with no Bot and no Run in an isolated profile. Then launch two independent Runs, repair A while B is present and verify stale-base handling. Add Home and selected chats. Test both automation destinations with manual fixtures before a scheduler or external event can invoke them. Apply the following cutovers independently.

## Retiring old entry points

| Path | Stop creating new work through the old UI | Remove the compatibility path only when |
| --- | --- | --- |
| Implicit Run on first chat message | At core cutover all composers use the participant queue in orchestration. Existing Run IDs open the original Run; **Follow up** addresses its participant. | All supported callers negotiate Conversations and no legacy draft, pending request, live attempt or recovery job needs the implicit launch path. Explicit CLI Run launch and resume remain supported. |
| Remote team creation | Phone access to individual Bots can ship without rooms. Switch new Remote groups only after both room support and phone recovery and permissions are proven. | A published client migration covers team IDs, history and drafts, all supported clients understand rooms, and no active team, pending send or unresolved receipt needs the old route. Never reinterpret a team ID as a room ID. |

For each fallback record the minimum supported capability and its removal condition. Require a release check against supported clients and an offline profile check for remaining references, including a restore from backup. Test one blocked and one eligible fixture per path. An unknown result blocks removal. Keep authorized history readable and settle old attempts in place. Do not dual-write or replay requests to migrate them.
