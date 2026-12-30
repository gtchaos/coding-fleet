# RFC 0002 · Conversations, Runs and coordinator ownership

[RFC status](README.md) · [Product scope](0001-fleet-bots.md) · [RFC 0003 · Conversation storage](0003-chat-schema.md) · [Current Runtime](../design.md)

**Accepted architecture.** A Conversation owns the ongoing exchange. Each governed work item has its own Run and fresh leader. The chat agent routes and does not coordinate. Opening a chat or reading a result starts no work. Build the core without Bots, rooms or automation.

| Question | Baseline |
| --- | --- |
| [Who coordinates](#who-coordinates) | One fresh leader per Run. Use one task for a single developer, including when the leader can safely take that task. The chat agent proposes the objective and ends its turn. Results return to chat as input. |
| [Who edits](#who-edits) | Keep native editing available. Choose Self or Workers for code work, independently of permission mode. |
| [Where messages live](0003-chat-schema.md#one-queue-per-participant) | Input, claims, receipts and attempt settlement share `orchestration.db`. Agent mail enters the participant queue by reference. |
| [How replies stream](0003-chat-schema.md#prototype-b) | Stream directly from the host and keep a bounded attempt log. Commit the final reply in the single database. |
| [What remains to ship](#client-cutover) | Qualify each route without making Bots or rooms a prerequisite. |

## What Orca means by Run

An Orca [AutomationRun](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/shared/automations/history/automation-run.ts#L147-L165) records a particular invocation of a rule. It has its own ID, trigger, status and optional chat session. [Skipped triggers and dispatch failures](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/shared/automations/history/automation-run.ts#L7-L20) also have records. An [ordinary message](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/main/bots/chats/bot-chat-session.ts#L189-L217) can start a turn without that metadata.

An automation invocation and a Fleet Run can each describe work toward a goal. They count different things. Three daily summaries of one design chat give three occurrences. They may produce three chat turns and zero Fleet Runs. A separate implementation and its in-scope repairs remain one Fleet Run. A Task is one unit of planned work inside it. Use **occurrence** in Fleet for the execution history of a rule, including skipped work.

## Five lifetimes in Fleet

| Concept | Durable identity and responsibility | Lifetime |
| --- | --- | --- |
| Chat | User interface to a Conversation. Draft, selection and scroll belong to the client. | A blank window needs no record. Multiple windows can open one history. Closing a window only ends the subscription. |
| Conversation | Workspace and conversation ID. Owns messages, queue, participants, read positions, chat turn history and the reference to its native session. | Persist on first accepted input. Can have zero or many linked Runs. Survives completion, native session replacement and disconnect. A Home reset retires the binding. |
| Session | Native context keyed by tool, storage scope and confirmed native ID. One writer and one assignment at a time. | A chat can reuse its session across turns. Each managed Run leader and worker assignment starts fresh. A session record may outlive its process. |
| Turn | One attempt by an agent. Identify its owning conversation or Run and the attempt ID. | Claim eligible input, stream, settle once. A turn can consume a batch. A failed start can leave no confirmed session. A retry of execution creates a new attempt. |
| Run | One objective with its own ID, leader, execution policy, mailbox and outcome. Governed changes require a plan, tasks, worktrees, audit and gate even with one developer. | Created on accepted delegation. Can span many turns, waits and repairs. Ends according to its own checks. History survives. An existing CLI Run can have no originating Conversation. |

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

**Follow Orca's three records and its one working role.** The owner keeps talking to one recipient in a long-lived Conversation, with or without a Bot. Work leaves that Conversation as items.

| Orca | Fleet | Who sees it |
| --- | --- | --- |
| [Item](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/main/bots/items/bot-items-schema.ts#L31-L49): one deliverable with a title, what done means, a status, an open question and links | **Work item** in the Conversation, shown as “#42 · In progress”. It links to its Run and PR. | The owner. It is the only unit of work in the interface. |
| [Worker](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/shared/bots/settings/bot-work-choice-texts.ts#L106-L115): a long-lived session that owns one piece of work. A follow-up continues it. It may start workers of its own up to a depth limit. | The Run's **leader**. | Internal. |
| [Run and Tasks](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/cli/skills/guides/orchestration/references/coordinator-loop.md#L3-L15): a graph, created only when work is split | The **plan** of a Run. Unlike Orca, Fleet needs a plan even for one implementation task. | Internal. |

A work item can exist before any Run and without one: planned work, a decision, or a change the chat agent made itself on the Self route. The Run stays the governed record behind an item: base, branch, tasks, review evidence, gate and PR.

**One leader, one plan.** The fresh leader reads the code and decides how to divide the work before editing. The simple case is a [one-task plan](../../src/store/plan.ts#L16-L18), not an edit in the integration checkout. Keep the plan internal. Retain independent design review before dispatch where required. Workers never delegate.

| Implementation | Sessions |
| --- | --- |
| One task, leader execution proven for this adapter and transport | Leader implements and self-tests; fresh independent reviewer |
| Split work or unsupported leader execution | Leader dispatches one or more fresh developers; fresh independent reviewer |

**Keep [dispatch even for one developer](../../skills/fleet/SKILL.md#L16) until the first row passes these checks.** The current [native claim and bind](../../src/runtime/orchestration/workers.ts#L115-L156) reserve a worktree and record host evidence. They neither move a running leader into that worktree nor prove a managed execution. Changing role text or binding the leader's session as a second writer is not a solution.

1. Reserve the task and isolated worktree from the pinned base. Link the task attempt to the active leader turn under its existing exclusive session claim. Verify the actual working directory and restrict writes to the assignment before editing. Do not launch a second controller or run concurrent coordination turns.
2. Use the same task completion, unread input and ACK checks, retained worktree validation, integration and [exact-commit audit](../../src/governance/audit.ts#L40-L78) as dispatch. Attribute the change to the actual author session, count usage once and reject that session as reviewer. A successful leader turn alone cannot pass the task.
3. Test live and detached execution, interruption, reconnect, stale completion, out-of-scope edits and self-review. If unsupported, select dispatch before starting. After a possible edit, reconcile the original attempt before reassignment. Enable by capability, not by prompt.

Three things are not taken from Orca. Review is required, not on request. Authority stays tied to one Run, so no session acts for two. Transcripts are not copied into a journal ([RFC 0003](0003-chat-schema.md)).

**No shared coordinator.** Do not let the Conversation session plan and dispatch for several Runs, including as a prototype. A single writer prevents concurrent use, not use of A's context or authority while acting for B. One model context cannot be partitioned, so only a prompt could keep [Home-only notes](0001-memory.md) or another Run's details out of worker instructions. Such a session also queues user questions behind leader turns. Orca does allow [one agent to hold several Runs](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/cli/skills/guides/orchestration/references/coordinator-loop.md#L17-L21). It relies on a thin coordinator and on Run state in its database, and it ties no authority to a Run. Fleet does.

Three rules keep the handoff cheap and the chat informed.

1. **The chat agent stays thin.** For code work on the Workers route it proposes the objective and ends its turn. It does not read the repository to plan. Reading the code and planning belong to the Run's leader.
2. **Eligible results return as input.** Queue each authorized local result and open owner question once in the originating Conversation. [Exclude passive results](#what-crosses-the-boundary) and recheck eligibility before waking the agent. This is agent input: it cannot satisfy a gate or count as a person's request. Progress updates the work card and wakes nothing. Rule results follow [automation routing](#automation-routing) and stay passive.
3. **A follow-up continues an existing session.** It goes to the Run's leader, which keeps its session for the life of the Run. A resumed task continues its confirmed session under the [existing resume checks](../../src/runtime/orchestration/workers.ts#L381-L399). A new assignment still starts fresh.

**Native Fork is a later option, outside Phase 0.** A leader branched from the Conversation would carry the discussion whole. It changes the quality of the handoff, not routing or storage, so it can be added for one adapter at a time. The parent never sees later child turns, so the way back is still rule 2. Before proposing it, pass this gate. [CLI fork arguments](../../src/agents/agents.ts#L253-L257) are not evidence that a managed protocol supports Fork. For each real adapter version and transport, verify explicit branch creation, distinct confirmed parent and child IDs, independent writer claims, unchanged parent history and reconnect to the exact child after restart. Test refusal and an uncertain response without creating a second child. Never substitute Resume, transcript replay or keystrokes. Reject a branch if its inherited context exceeds the destination's grant; a new session ID is not a privacy boundary. Show that the child follows the leader role and not the chat role it inherited, and that it leaves an earlier Run's objective alone. Measure the cost of a long discussion as the starting context of every leader turn. Adoption needs a separate review of the [fresh-session rule](../../AGENTS.md).

**Check with the core.** In an isolated profile use synthetic discussions with known constraints. Ask for “the second option” after a long discussion, start A and B, hold A for a decision, ask an unrelated question while both run and finish B. Ask why B chose a detail introduced only during execution. Interrupt after dispatch, restart, deliver A's late report and try A's stale credentials on B. Require one delivery per input, no wrong-Run effects and no unauthorized disclosure. Run with one dispatched developer and with split work. Repeat with leader execution before enabling that capability. Record constraints lost in the brief, rationales answered correctly, the length of chat turns on the Workers route, user wait, sessions, calls and tokens per delivery. Mark unavailable telemetry unknown. Nothing here changes worker freshness, independent audit or publication gates.

## Who edits

The local owner chooses a code-work preference in the shared profile. It selects a route, **not** a permission. Questions stay in chat. Show the effective route before a code request. Keep ordinary direct editing available without setup; an explicit **Start work** requests governed work regardless of preference.

| Route | Behavior | Limits |
| --- | --- | --- |
| Self | The current native agent edits under its existing workspace and tool permissions. Default for ordinary local chat. Available in plain folders. | No Fleet leader identity, dispatch, audit credit or publication authority. Serialize conflicting edits or use a separate worktree. |
| Workers | The chat agent can inspect to answer a question. For code work it proposes the objective and ends its turn. The Runtime admits a Run on a verified committed base and starts [its leader](#who-coordinates). | Require an enforceable tool policy on the chat route. In a plain folder explain the missing base and offer Self explicitly. Never silently switch routes. |

**A chat agent is not the local owner.** The [current caller check](../../src/runtime/orchestration/protocol.ts#L15-L22) treats an absent role as the user. Simply omitting the leader environment would be unsafe. The [conversation host](../../src/runtime/orchestration/conversation.ts) supplies `FLEET_ROLE=:chat`. Fleet rejects that identity on owner and Run operations. The Claude CLI Workers route accepts typed proposals from the native result. Only explicit owner confirmation can launch a Run. Real adapter qualification remains separate. This protects Fleet entry points, not the host filesystem from another process with the same OS access.

Pin the choice and permission scope on admission. A preference change cannot retarget pending sends, change an active Run or widen a session's permissions. Require an explicit fresh session when its policy cannot safely change. A local preference cannot grant a phone or rule native write access. If an adapter cannot enforce a mode, disable that mode only. Keep standalone native panes independent.

## From discussion to delivery

1. **Ask.** “How does login work?” creates C, queues a message and starts a chat turn. The reply and a follow-up share S1 when the provider supports it. A direct answer has no Run, plan, Git base or worker. A standalone native pane remains outside this flow.
2. **Delegate.** “Fix it and open a PR” can lead the native agent to propose an objective using a typed Runtime operation. The user can also choose **Start work**. Show the objective, checkout, committed base, allowed actions and selected inputs. Require confirmation unless an existing scoped grant covers them. An agent's prose cannot authorize work. An ambiguous request stays in chat for clarification.
3. **Launch.** Recheck the workspace and HEAD outside the database write. [Commit the objective, Run, link and receipt together](0003-chat-schema.md#one-queue-per-participant) before starting its fresh leader. Send only the approved brief and attachments. Keep the original conversation session available. A lost response returns the same Run. If HEAD drifts before [branch creation](../../src/store/plan.ts#L88-L92), pause planning, reconcile claimed or unread work and require a fresh base decision. Never convert a folder chat into governed work.
4. **Continue talking.** “Why this approach?” goes to C. Only authorized status and result events enter its timeline. Direct instructions for A use the labelled **Follow up on #42** action. The agent may propose that target. Require selection when ambiguous. Revalidate the Run, participant, applicable attempt and binding at commit. A chat reply cannot satisfy a gate.
5. **Start another objective.** Create B against a newly checked base. Opening #42 does not put its changes on HEAD. A may still be monitored. Isolate concurrent edits in separate worktrees or queue conflicting work. Show the queue to the user. Keep both Runs' budgets, evidence and approvals separate.
6. **Return to A.** A repair for #42 targets A under the [existing repair checks](../../src/runtime/orchestration/delivery.ts#L247-L268). Reject an obsolete PR head or ineligible repair. No context, claims or approvals move from B. A late result updates its own card. Only eligible results become [queued input](#who-coordinates), at most once.

### What crosses the boundary

- **Into a Run.** The owner can write the brief directly or the chat agent can draft it from selected discussion. Include the objective, chosen approach, constraints, acceptance checks and selected files. Resolve “the second option” to actual text before launch. Show exactly what leaves chat. If private context was available to the drafter, require the owner to review and release the exact brief and attachments. Never auto-export memory or the transcript. An explicit local request within an existing grant needs no duplicate prompt when the inputs and scope are already authorized. Bind the receipt to that content, action and base. Launch does not authorize publication.
- **Clarification.** A [leader question before planning](../../src/runtime/orchestration/leader.ts) ends its turn. Show the attributed question on its work card. **Answer** opens a draft bound to the Run, participant and question ID. Recheck that the question is still open and the binding valid, queue the answer once for that participant in orchestration and wake only that participant. A normal send still goes to chat. A gate uses its own decision action, never this reply path.
- **Back to chat.** Publish an authorized summary with the objective, outcome, rationale supplied by the leader, checks and commit or PR reference. Recheck the audience on read. Queue each eligible local result and open owner question [once](#who-coordinates). Progress stays passive. The [implemented gate result](../../src/store/db/conversations.ts) is keyed by Run and audit. Only the original objective and structured evidence enter the automatic prompt. Leader rationale is for display only. PR-linked results stay passive; never inject provider text. For “why Redis?” cite the selected rationale or offer **Follow up on #42** if missing. Do not infer a reason from status or expose internal mail, raw logs or a diff by default. If the destination closes, hold the result for inspection; never redirect it to Home.

**Navigation.** Keep bare startup and **/new** blank. **/resume** can list conversations and existing Runs with distinct labels. A conversation opens its transcript. An explicit Run ID, **fleet --resume ID**, **--run**, worker link or decision still resolves the exact Run. **fleet resume leader** remains recovery. Keep drafts separate by conversation generation and optional Run and participant. Previewing history cannot retarget a draft.

## Automation routing

**Available now.** A local owner can [save and run a manual rule](../guide.md#manual-automation) in an existing Workers Conversation. Choose **Run once** for one turn or explicitly [enable a recurring timer](../guide.md#scheduled-automation). The immutable rule pins the instruction, the source Conversation and the choice of the current chat or a new chat each time. In the latter case each confirmed request creates a fresh Workers Conversation in the same workspace. It keeps the agent route, storage scope, permissions and timeout. Its session starts empty. The source chat shows the status and a short identifier for `/resume`. The reply stays in the execution chat. The owner may separately approve delivery of its full text to an exact Workers Conversation with the same workspace, owner, route and native storage scope. A queued turn checks revocation at claim and again before submission. A result card is passive and excluded from agent input. A failed delivery can be retried independently. A structured work proposal from this turn carries no action. Revoking a rule cancels waiting turns and leaves submitted turns under the ordinary stop and recovery controls.

**Local timers.** The Runtime holds the approved launch environment in memory while the timer is online. It records missed intervals, interrupted checks and admission outcomes in [schema v13](0003-chat-schema.md#source-and-scope). A restart requires explicit reconnection. A check runs outside the database transaction. Admission checks its pinned commit again after the check and the host verifies the commit before sending a queued prompt. Only scheduled turns run the check. Only a saved work rule can start a Run with edit access.

**Start work.** The owner can save [a work rule](../guide.md#automate-work) with a pinned commit and vendor policy. A manual request or timer starts a fresh Auto Run using the same keyed launch as interactive delegation. A new execution Chat may report a passive gate result to the originating Chat. A rule objective cannot reset the idle limit. The first leader turn rechecks the commit and authorization. Existing Runs keep their independent lifecycle. Reopening either Chat reconciles queued Runs without reissuing an objective.

**Work publication.** A rule can opt into `draft`, `ready` or `merge` on a specific GitHub repository. The existing delivery path checks the grant again. An automatic merge also needs a confirmed creation receipt and a live grant at the merge claim. Unverified external feedback pauses a rule's monitor. Independent user grants and the ordinary interactive follow-up workflow retain their existing behavior.

The following design also covers future destinations and triggers. Manual requests denied before admission return errors. Home and authenticated external events remain open.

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
| Diagnose a failing check on an outside contributor's PR | New Chat | Chat turn on a [qualified diagnosis route](0001-fleet-bots.md#unattended-writes) or hold | Passive report in the authorized project Chat |
| Repair a failing check on a collaborator's PR | New Chat | Start work · publish to that PR | Original authorized project Chat |
| Schedule an independently tracked report | New Chat | Start work under a scoped rule | Home |
| Update dependencies every Monday and open a PR | Home | Start work · publish `ready` | Home |

**Unattended writes.** Apply the [same input checks](0001-fleet-bots.md#unattended-writes) to a manual rule, a timer and a PR event. A chat turn cannot use Self to bypass them. Only Start work may request governed writes. [Delivery](#publication-and-merge) checks the effective grant again, independently of source eligibility.

**Existing context is authority-sensitive.** Show the owner which prior context the rule can use and who can read its answer. A reused session can recall earlier turns. Permit that mode only for a trusted source authorized for the full session, effective tools and audience. Keep the ordinary execution transcript visible under its own access rules. A different result destination needs separate approval to release the output. A results setting cannot hide the execution transcript. Reject incompatible combinations during configuration and again before execution. Do not silently switch to Home or a fresh chat. External PR text stays out of Home's native context. Its result card is passive data and excluded from prompt replay and automatic memory.

**Target identity.** Bind an existing Chat by workspace, recipient and conversation ID. Verify the Bot binding when present. Pin Home to its approved generation, including an unused Home that may be created on first delivery. A reset requires explicit retargeting. A new Chat gets a fresh ID and session per admitted occurrence. An authorized retry resolves the saved ID. Result delivery to the execution Chat reuses its existing event when possible.

**Check first.** Orca's [`--precheck`](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/docs/site/content/docs/cli/automations.mdx) skips a scheduled run when a shell command fails, so nothing starts when there is nothing to do. Take the rule and tighten the form. The owner saves one command as a named argv array with the rule, as [setup and check commands are pinned](../../src/governance/git.ts#L183-L188). No shell string. The owner wrote it, as they wrote the pinned checks. Run it in the rule's workspace as [the project's program, without a Fleet identity](../../src/governance/audit.ts#L173-L176), under a time limit. Its exit code is the only thing read. Its output goes to a log and never into a prompt. Record the skipped occurrence with the exit code or the timeout, so a rule that always skips is visible. A manual occurrence does not run the check. A passing check grants nothing: admission still rechecks the rule and its grants.

**One occurrence, one admission.** Deduplicate by rule and stable scheduled slot, manual request ID or authenticated event key. Pin the rule revision, source, workspace, route, target generations and result scope on first acceptance. A rule edit cannot turn a retry into a new occurrence. Persist skipped and rejected outcomes without starting a model. Commit the exact Conversation ID, input or delegated Run and admission receipt with the occurrence in orchestration. A duplicate returns that original authorized destination. Never look up a renamed handle on retry.

**Busy, revoked or offline.** For a chat turn, queue behind the current turn with a distinct operation ID. For Start work, use the same keyed launch as an interactive delegation. Keep raw event text out of the chat session. Never batch a rule with human input or another occurrence. Recheck the rule and grants at claim and before delivery. A reset, deleted target, stale head, revocation or changed audience holds pending work for inspection. Cancellation withdraws unclaimed work or requests a stop of its exact attempt. Reconcile uncertain effects before retry. Host restart must recover the committed target and pending wake.

**Completion and delivery.** Track execution outcome and result delivery separately. Correlate a turn by its operation and attempt, or work by its Run ID. Commit a pending result with the outcome. Deduplicate delivery by occurrence, result version and destination. A lost receipt retries only that delivery. A blocked result stays inspectable by the authorized owner. A receipt, result card or status update never triggers another rule or grants publication rights.

## Publication and merge

**Planned shared policy**, not a claim that both publication paths already enforce it. Keep five separate actions. Neither owning the change nor receiving approval gives an agent credentials. Enforce these rules in shared governance and delivery, not in the chat prompt, CLI or phone.

| Action | Authority and evidence |
| --- | --- |
| Edit and self-test | Assigned developer in the isolated task worktree. |
| Commit a candidate | Local task commit within plan scope. No remote write. Integration and checks produce evidence for a specific SHA. |
| Publish a PR | Runtime checks the exact audit, gate, repository, base, branch, head and [publication grant](../../src/runtime/orchestration/delivery.ts#L32-L96). Default none. `draft` and `ready` never authorize automatic merge. |
| Approve | Independent Fleet review of the integration SHA, plus independent GitHub review of the current PR head for merge. Neither replaces the other or a required human decision. |
| Attempt merge | Explicit `merge` policy for the monitor or a separately authorized human action on the bound PR. The PR author may be the caller. GitHub decides whether that identity can merge. |

**Author may merge, never self-approve.** Share one final check across [automatic follow-up](../../src/runtime/orchestration/follow-pr.ts#L202-L258) and [one-shot phone merge](../../src/runtime/orchestration/delivery.ts#L271-L341). Keep their grants distinct and mutually exclusive. Recheck the local gate, caller, unchanged target and complete live review state immediately before submission. Require a ready, open, clean PR, successful CI, no outstanding review requests, changes requested or unresolved threads, and at least one valid independent approval on this head. Honor stricter repository rules, including required reviewers. No fixed two-vote rule. Comments such as `+2` are not approvals. A new head needs fresh evidence. Missing or stale data means wait, not a merge attempt.

Submit one ordinary [SHA-bound request](../../src/integrations/github.ts#L164-L177) with the authorized identity. No bypass, account switching or direct push to the base. Serialize admission by repository, PR and head. Record the attempt before sending. An automatic repair budget is not a merge retry budget.

| Outcome | Required behavior on both paths |
| --- | --- |
| Still awaiting review or checks | Show what is missing. No merge call or failure alert. |
| Confirmed merged, including after a lost response | Record success once. No failure alert. |
| Confirmed rejection, including insufficient permissions | Stop. **Notify the PR author**, even if someone else is assigned. Include the PR link, head, safe reason and next action, such as asking a committer to merge. No automatic escalation or retry. |
| Timeout, crash or contradictory evidence | Reconcile the exact PR and head read-only. If still uncertain, show **Merge unconfirmed** and ask the author to check GitHub. Never infer rejection from a timeout or repeat the write to find out. |

Commit the outcome and pending author notice together. Deduplicate by merge attempt, outcome and verified recipient. Use an authorized author channel or a permitted PR mention; never copy raw provider errors into a comment. If the author is a service account, surface the notice to its configured human owner. If routing or delivery cannot be confirmed, retain it in **Needs you** for the Run owner. Reconcile uncertain sends before resending. A notice cannot wake repair or trigger a merge.

**Acceptance.** Extend the [offline GitHub fixtures](../../tests/github.test.ts) for both paths: author allowed after one approval, repository requiring more, self-only or obsolete approval, revocation, permission denial with a different assignee, lost success response and restart between rejection and notification. Assert exact merge and notice counts. Today's [terminal mentions](../../src/runtime/orchestration/follow-pr.ts#L127-L155) cover merge and repair exhaustion, not this failure contract.

## Client cutover

**Implemented.** [Conversation turns](../../src/runtime/orchestration/conversation.ts) run without a Run. [Offline tests](../../tests/conversations.test.ts) cover separate linked Runs, directed replies, stale attempts, result delivery and recovery. The [TUI composer](../../src/tui/dashboard/composer.ts) uses Conversations for ordinary messages and explicit Run actions for managed work. The [linked work commands](../../src/tui/dashboard/linked.ts) keep each launch, follow-up, question and repair tied to its Conversation and target. The [offline tests](../../tests/conversation-runtime.test.ts) exercise the Runtime and terminal controls with stand-ins. The checks below cover specific routes.

| Current constraint | Proposed change and proof |
| --- | --- |
| [Run creation and watch](../../src/runtime/rpc/methods/runs/dashboard.ts#L34-L116) use Run directories. [Messages](../../src/store/db/schema/create-core-tables-sql.ts#L21-L40) require a Run foreign key. | Move all new human input to [participant queues](0003-chat-schema.md#one-queue-per-participant). Keep explicit Run navigation separate from ordinary sends. Prove startup, streaming, read positions, file handling, rename, search and restart with zero Runs. |
| [Live admission](../../src/runtime/orchestration/live-leader.ts#L232-L269), [background turns](../../src/runtime/orchestration/leader.ts) and recovery use leader state. | Extract shared queue reservation, attempt settlement and wake rules with an explicit owner. Keep leader prompts, task checks, Run environment and publication paths exclusive to Runs. Test disconnect, interruption, stale completion, busy sessions and retry on both transports. |
| Chat and Run hosts share [writer claims](../../src/runtime/orchestration/session.ts) keyed by tool, storage scope and native ID. | Verify two clients, a conflicting native writer, child survival and release after failed persistence on each supported transport. |
| Chat capabilities and agent tools can outlive a client. | Ship a route only after proving tool and permission enforcement, usage accounting, prompts, logs and recovery for both owners. A chat turn never receives a Run leader identity. Prove the [selected route](#who-edits) independently for each adapter and transport. Prompt text is not enforcement. |
| A send may target a participant whose binding changed after the draft was created. | Preserve the draft. Reject unsupported targets without replay. Never redirect to another participant, import a Run session or interpret a team ID as a room ID. |

**Local verification on schema v7**

- The [dispatch test](../../tests/leader.test.ts) sends the owner's answer to A while B's worker is running. It checks both leaders' prompts, session separation and A's session continuity. The [repair test](../../tests/github.test.ts) separately holds B in a running turn and checks that asking for a PR fix wakes A once and leaves B unchanged. GitHub and the agents are simulated.
- [Runtime tests](../../tests/conversation-runtime.test.ts) remove an open preview, kill a host with a second input queued, retry receipts, reject a changed base and exercise the terminal. [Restore tests](../../tests/conversations.test.ts) check paused recovery, read positions and prevention of replay. [Storage tests](../../tests/storage.test.ts) reject a damaged snapshot.
- [Two-turn checks](../development.md) used the real Codex, Pi and agy (ACP) routes in Self and the Claude CLI in Workers. Each recalled the identifier without creating a Run or editing the fixture. Claude returned a structured proposal on the second turn. These checks cover recall and proposal handling only. Permission enforcement, usage and recovery still need separate qualification for each transport. No support tier changes follow from these results.

Release Automation independently of Bots. Verify each destination manually before enabling it for a timer or external event. Add Home as a destination when available. Phone access to individual Bots does not depend on rooms.
