# RFC 0001 · Conversations, Runs and Automation

[Bot design](0001-fleet-bots.md) · [Storage](0001-storage.md) · [Current Runtime](../design.md)

**Proposed decision.** A Conversation owns the ongoing exchange. A Run owns one independently tracked objective. Ordinary messages go to the Conversation even while a Run is active. A person or an authorized rule can start work from that exchange. Results come back as attributed events. Opening a chat or reading a result starts no work.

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
| Run | One objective with its own ID, leader, execution policy, mailbox and outcome. A plan can add tasks, worktrees, audits and gates. | Created on accepted delegation. Can span many turns, waits and repairs. Ends according to its own checks. History survives. An existing CLI Run can have no originating Conversation. |

```text
Terminal Chat ─┐
               ├── Conversation C · Mina's Home
Phone Chat ────┘      ├── chat session S1 · turns T1, T2, T3
                      ├── objective A → Run A · leader S2, worker S3 → PR #42
                      ├── objective B → Run B · leader S4           → PR #43
                      └── result from A · repair requested on #42

Rule Q → occurrence 1 → C · queued chat turn on S1
       → occurrence 2 → C · another turn on S1
Rule R → occurrence 1 → new Conversation D · fresh S5 → result card in C
```

The arrows to Runs are references. No default Run owns the composer. The chat agent cannot claim a Run's session, act as its leader or read its internal mail through the link.

## From discussion to delivery

1. **Ask.** “How does login work?” creates C, queues a message and starts a chat turn. The reply and a follow-up share S1 when the provider supports it. A direct answer has no Run, plan, Git base or worker. A standalone native pane remains outside this flow.
2. **Delegate.** “Fix it and open a PR” can lead the native agent to propose an objective using a typed Runtime operation. The user can also choose **Start work**. Show the objective, checkout, committed base, allowed actions and selected inputs. Require confirmation unless an existing scoped grant covers them. An agent's prose cannot authorize work. An ambiguous request stays in chat for clarification.
3. **Launch.** Recheck the workspace and HEAD outside the database write. Commit the new Run, C's work reference, objective and caller receipt together. Start its fresh leader after commit. Send only the approved brief and attachments. Keep the original conversation session available. A lost response returns the same Run. If HEAD drifts before [branch creation](../../src/store/plan.ts#L88-L92), pause planning, reconcile claimed or unread work and require a fresh base decision. Never convert a folder chat into governed work.
4. **Continue talking.** “Why this approach?” goes to C. Only authorized status and result events enter its timeline. Direct instructions for A use the labelled **Follow up on #42** action. The agent may propose that target. Require selection when ambiguous. Revalidate the Run, participant, applicable attempt and binding at commit. A chat reply cannot satisfy a gate.
5. **Start another objective.** Create B against a newly checked base. Opening #42 does not put its changes on HEAD. A may still be monitored. Isolate concurrent edits in separate worktrees or queue conflicting work. Show the queue to the user. Keep both Runs' budgets, evidence and approvals separate.
6. **Return to A.** A repair for #42 targets A under the [existing repair checks](../../src/orchestration/delivery.ts#L247-L268). Reject an obsolete PR head or ineligible repair. No context, claims or approvals move from B. A late result updates its own card once without creating a chat turn.

**Navigation.** Keep bare startup and **/new** blank. **/resume** can list conversations and existing Runs with distinct labels. A conversation opens its transcript. An explicit Run ID, **fleet --resume ID**, **--run**, worker link or decision still resolves the exact Run. **fleet resume leader** remains recovery. Keep drafts separate by conversation generation and optional Run and participant. Previewing history cannot retarget a draft.

## Automation routing

Orca [chooses an existing chat or starts one](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/main/automations/bot-automation-launch.ts#L270-L309), [queues a turn](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/main/bots/chats/bot-chat-delivery.ts#L33-L71) and [tracks result routing separately](https://github.com/stablyai/orca/blob/de5bc7c5498ae5293dd28b0db9537a15f58db83c/src/main/automations/bot-automation-launch.ts#L205-L258). Fleet proposes the following choices for local rules. External thread connectors remain future work.

| Setting | Options | Meaning |
| --- | --- | --- |
| Trigger | Manual, scheduled, authenticated event | Determines occurrence identity and source. |
| Runs in | Home, selected existing Chat, new Chat per occurrence | Resolve a pinned Home binding, an exact conversation ID or create an independent conversation once. Opening a UI is optional. |
| Action | Chat turn or start work | A turn uses the destination's queue and permitted context. Start work uses the destination as the originating conversation and creates a separate Run with a fresh leader. |
| Results to | Execution Chat, Home or another approved Chat | Deliver a passive result card. Each destination has its own read, audience and delivery checks. |

| Example | Runs in | Action | Results to |
| --- | --- | --- | --- |
| Summarize this week's design discussion | Selected design Chat | Chat turn | Same Chat |
| Morning reminder based on personal context | Owner Home | Chat turn | Home |
| Diagnose a failing PR check | New Chat | Start work · read-only | Original authorized project Chat |
| Schedule an independently tracked report | New Chat | Start work under a scoped rule | Home |

**Existing context is authority-sensitive.** Show the owner which prior context the rule can use and who can read its answer. A reused session can recall earlier turns. Permit that mode only for a trusted source authorized for the full session, effective tools and audience. Keep the ordinary execution transcript visible under its own access rules. A different result destination needs separate approval to release the output. A results setting cannot hide the execution transcript. Reject incompatible combinations during configuration and again before execution. Do not silently switch to Home or a fresh chat. External PR text stays out of Home's native context. Its result card is passive data and excluded from prompt replay and automatic memory.

**Target identity.** Bind an existing Chat by Bot, workspace and conversation ID. Pin Home to its approved generation, including an unused Home that may be created on first delivery. A reset requires explicit retargeting. A new Chat gets a fresh ID and session per admitted occurrence. An authorized retry resolves the saved ID. Result delivery to the execution Chat reuses its existing event when possible.

**One occurrence, one admission.** Deduplicate by rule and stable scheduled slot, manual request ID or authenticated event key. Pin the rule revision, source, workspace, route, target generations and result scope on first acceptance. A rule edit cannot turn a retry into a new occurrence. Persist skipped and rejected outcomes without starting a model. After prechecks, atomically resolve or create the conversation and store the occurrence's message or Run link and receipt. A duplicate returns that original authorized destination. Never look up a renamed handle on retry.

**Busy, revoked or offline.** For a chat turn, queue behind the current turn with a distinct operation ID. For Start work, commit the work reference and fresh Run directly. Keep raw event text out of the chat session. Never batch a rule with human input or another occurrence. Recheck the rule and grants at claim and before delivery. A reset, deleted target, stale head, revocation or changed audience holds pending work for inspection. Cancellation withdraws unclaimed work or requests a stop of its exact attempt. Reconcile uncertain effects before retry. Host restart must recover the committed target and pending wake.

**Completion and delivery.** Track execution outcome and result delivery separately. Correlate a turn by its operation and attempt, or work by its Run ID. Commit a pending result with the outcome. Deduplicate delivery by occurrence, result version and destination. A lost receipt retries only that delivery. A blocked result stays inspectable by the authorized owner. A receipt, result card or status update never triggers another rule or grants publication rights.

## Feasibility and migration

**Feasible as a staged core change.** Bot addressing and routing are straightforward once the conversation can execute independently. The expensive part is removing the assumption that every chat has a Run. A history index alone cannot support a discussion with zero Runs. A shared native session for chat and delivery would couple credentials, instructions and retries across assignments.

| Current constraint | Proposed change and proof |
| --- | --- |
| [Chat creation and watch](../../src/runtime/rpc/methods/runs/conversation.ts#L34-L116) use Run directories. [Messages](../../src/store/db/schema/create-core-tables-sql.ts#L21-L40) require a Run foreign key. | Add typed conversation operations and a [journal](0001-chat-schema.md) with turn items, incremental changes, queue cards and submission attempts. Leave Run mail intact. Prove startup, streaming, read positions, file handling, rename, search and restart with zero Runs. |
| [Live admission](../../src/orchestration/live-leader.ts#L232-L269), [background turns](../../src/orchestration/leader.ts#L605-L656) and recovery use leader state. | Extract shared queue reservation, attempt settlement and wake rules with an explicit owner. Keep leader prompts, task checks, Run environment and publication paths exclusive to Runs. Test disconnect, interruption, stale completion, busy sessions and retry on both transports. |
| [Writer claims](../../src/orchestration/session.ts#L82-L139) currently identify a Run directory and agent. | Add a conversation owner reference without changing the global tool, storage scope and native ID lock. Test two clients, a conflicting native writer, child survival and release after failed persistence. |
| Chat capabilities and agent tools can outlive a client. | Ship a route only after proving tool and permission enforcement, usage accounting, prompts, logs and recovery for both owners. A chat turn never receives a Run leader identity. Restrict its tools to approved inspection and typed proposals. Block direct mutation, dispatch and publication. If a route cannot enforce those limits, do not enable this mode on it. |
| Older hosts and clients assume a Run exists. | Negotiate conversation support separately from Bot support. Keep legacy Runs and IDs intact, resume them in place and never import their native sessions into a new conversation. Reject unsupported targets without replay. Apply the [migration guard](0001-fleet-bots.md#persistence-and-downgrade) before new writes. |

**Rollout.** The [current contributor guide](../../AGENTS.md) still requires a Run for first-message history and recovery. Update that rule, the glossary and client capability contract together when enabling independent conversations. Preserve the fresh-session rule for each new managed assignment. First prove a conversation with no Bot and no Run in an isolated profile. Then launch two independent Runs, repair A while B is present and verify stale-base handling. Add Home and selected chats. Test both automation destinations with manual fixtures before a scheduler or external event can invoke them. Keep existing direct Runs available during rollout. Retain old execution paths for legacy work until a separate migration is approved.
