# Glossary

[Design](design.md) · [Developer setup](development.md) · [Contributor guide](../AGENTS.md)

Each word has one meaning in code, messages and documentation. Use these words for new names, and never reuse one for something else.

## Work

| Word | Meaning | Defined in |
| --- | --- | --- |
| Chat | The view for reading and sending messages. A blank Chat can exist before anything is saved. | [TUI](../src/tui/chat.ts) |
| Conversation | One recipient's durable messages, turns and links to zero or more Runs in a workspace. The first ordinary message in a blank Chat creates it. | [Conversation store](../src/store/db/conversations.ts), table `conversations` |
| Self | The native agent handles a Conversation under its existing permissions. | [Work modes](rfcs/0002-conversations.md#who-edits) |
| Workers | The chat agent can inspect and propose a goal. The owner confirms delegation to a fresh Run. | [Work modes](rfcs/0002-conversations.md#who-edits) |
| Work item | A deliverable tracked in a Conversation, with a title, completion criteria, status, open questions and links to the Run and PR that deliver it. | [RFC 0002](rfcs/0002-conversations.md) |
| Run | Managed work on one objective with its own leader, execution policy, mailbox, tasks, reviews and outcome. A Run has a global ID and a short name that `--run NAME` selects within a project. | [`Run`](../src/types.ts), table `runs` |
| Leader | The agent that plans a Run and coordinates its workers. A Run has at most one. | [`Leader`](../src/types.ts) |
| Task | One unit of delegated work, with its own assignment, worktree and attempts. | [`Task`](../src/types.ts), table `tasks` |
| Worker | The agent assigned to a task. | [`workers.ts`](../src/runtime/orchestration/workers.ts) |
| Attempt | One execution by one agent: a worker's try at a task, one turn of the leader or one review. It records how the agent was started, which session it used and how it ended. | [`Attempt`](../src/types.ts), table `worker_dispatches` for workers |
| Turn | One agent execution in a Conversation or Run. A Run leader's turn is an attempt. | [Conversation controller](../src/runtime/conversations/conversation.ts), [leader](../src/runtime/orchestration/leader.ts) |
| Dispatch | Starting an attempt at a task. The job process first reserves the task, and the reservation's ID becomes the attempt's ID once the agent starts. A start that fails leaves a `dispatch_failed` message and no attempt. | [`dispatch.ts`](../src/runtime/orchestration/dispatch.ts), table `task_claims` |
| Session | Native context for a Conversation or assignment, identified by tool, storage scope and session ID. Only one process writes at a time. Each managed assignment starts fresh. | [`session.ts`](../src/runtime/agent-session/session.ts) |
| Verification | One run of the project's required checks against a task's commit. | [`CheckRecord`](../src/types.ts) |
| Audit | One independent review of a commit, or of a design before implementation: its checks, the reviewer's attempt and the verdict. | [`Audit`](../src/types.ts) |
| Gate | A decision that waits for a person. A message cannot satisfy one. | [`protocol.ts`](../src/runtime/orchestration/protocol.ts) |

## Places

| Word | Meaning | Defined in |
| --- | --- | --- |
| Workspace | The current Git worktree root or, outside Git, the folder opened in Fleet. It scopes Conversations and Runs. Opening a folder requires no setup. | [`workspace.ts`](../src/store/workspace.ts) |
| Worktree | A task's own Git checkout, on its own branch. Workers never share one. | [`workers.ts`](../src/runtime/orchestration/workers.ts) |
| Runtime | The background process that all windows of one profile share. It owns dispatch, wake-ups and recovery, and starts a process for each job. | [`runtime`](../src/runtime) |

## Proposed terms in [RFC 0006](rfcs/0006-workspaces.md)

At RFC 0006 P2 replace the current Workspace definition with the proposed one, scope Run names to the workspace and update pairing, shell and Agent policy wording to use **workspace root**. Keep **binding** for Bots and Conversation recipients.

| Word | Proposed meaning |
| --- | --- |
| Project | An optional, named collection of repositories and folders with defaults for creating workspaces on a Host. |
| Project source | A Git repository or plain folder. Use `ProjectSource` in code and **Repositories and folders** in the interface. A source may stay ungrouped. |
| Workspace | A working environment with a stable ID on one Host. It can include several roots. |
| Workspace root | One directory association in a workspace. Each active workspace has one primary root. An imported root waits for local verification before use. A retired root preserves local history only. |
| Shared folder | A reference to an existing folder root. All linked workspaces see edits to the same files. Sharing grants no access to that folder's conversations or terminals. |
| Agent | A configured native tool and route. Several Sessions can use the same Agent concurrently. |
| Run origin | The exact workspace and starting root, fixed before setup. Short names are local to that workspace. Managed agents use the global Run ID. Each participating repository has its own base and delivery evidence. |

## Proposed term in [RFC 0007](rfcs/0007-workspace-cleanup.md)

A **temporary checkout** is a linked Git worktree Fleet creates for one assignment. Cleanup targets the recorded checkout and preserves the workspace where work began.

## States

A task, an attempt and the leader each have their own states. Fleet's checks decide `done`, never an agent's reply.

| Type | States | Meaning |
| --- | --- | --- |
| [`AttemptState`](../src/types.ts) | `running`, then one of `passed`, `failed`, `interrupted`, `timed_out`, `no_output`, `inspection_required`, `modified`, `mismatch` | Whether one attempt is still going, or how it ended. |
| [`TaskState`](../src/types.ts) | `pending`, `claimed`, `dispatching`, `dispatch_failed`, `native`, an attempt state, `verification_failed`, `done` | Before work starts the task is waiting, reserved or starting. During and after an attempt it shows that attempt's state. `done` means the checks passed on its commit. |
| [`LeaderState`](../src/types.ts) | `queued`, `idle`, `running`, `blocked` | Not started yet, free, in a turn, or stopped until someone acts. |

## Architecture terms in [RFC 0001](rfcs/0001-fleet-bots.md#identity-and-scope)

The [accepted lifecycle](rfcs/0002-conversations.md) uses the terms above throughout Fleet. The following features are planned.

| Word | Meaning |
| --- | --- |
| Self | Code-work preference for direct editing by the native chat agent under existing permissions, without a governed Run. |
| Workers | Code-work preference for delegating an objective to a governed Run. It does not grant authority to start or publish work. |
| Automation | A rule specifying a trigger, execution Chat, action and result destination. |
| Result card | A passive reference to an authorized Automation result in a Chat. Reading it cannot launch work. |
| Occurrence | One invocation of an Automation, including skipped work. An admitted invocation targets a chat turn or a Run. |
| Bot | A recurring teammate with a profile identity and separately granted workspace access. |
| Home | The owner’s default conversation with one Bot in an authorized workspace. |
| Room | A shared view of separate recipient conversations. Each recipient can have independent Runs. |
| Binding | An explicit association of a Bot with a workspace or a recipient with a conversation. |
| Generation | A counter that invalidates stale references after workspace rebinding, conversation reset or member replacement. Starting a Run leaves it unchanged. |

## Proposed terms in [RFC 0004](rfcs/0004-fleet-server.md)

| Word | Meaning |
| --- | --- |
| Host | The target machine. Use Conversation process, job process or Terminal Daemon for a running program. |
| Owner | The local user whose workspace, Conversations and native context Fleet uses. |
| Device | One browser or app instance paired independently with a target. |
| Grant | The Device's authority for a Host, workspace and origin, with capabilities, revision and expiry. |
| Fleet Server | The optional network entry point on a Host. It serves Web, handles pairing and calls Runtime. |
| Terminal Daemon | A detached process owned by Runtime that manages independent shells and native panes for one user profile. |
| PTY session | A live pseudoterminal, its child process and screen state. A shell can start in a workspace without a Run or native Agent Session. The workspace owns the shell. Terminal access lets a Device control existing workspace shells. |
| Native pane | An interactive native CLI in a PTY. Its reservation outlives the viewer and binds the child to its checkout, tool and any managed attempt. |
| Attachment | A viewer's temporary connection to a PTY session. Releasing it leaves the child running. |

## Proposed terms in [RFC 0005](rfcs/0005-fleet-mobile.md)

| Word | Meaning |
| --- | --- |
| Fleet Mobile | The iOS and Android client that pairs directly with each Host and owns the local list of targets. |
| Template | A reusable starting point for an editable message or Bot role. Applying one starts no work and grants no access. |
