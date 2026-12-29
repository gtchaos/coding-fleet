# Glossary

[Design](design.md) · [Developer setup](development.md) · [Contributor guide](../AGENTS.md)

Each word has one meaning in code, messages and documentation. Use these words for new names, and never reuse one for something else.

## Work

| Word | Meaning | Defined in |
| --- | --- | --- |
| Run | One collaboration on one objective: the conversation, its leader, its tasks, its reviews and its delivery. The first message creates it. A Run has a global ID and a short name that `--run NAME` selects within a project. | [`Run`](../src/types.ts), table `runs` |
| Leader | The agent that plans a Run and coordinates its workers. A Run has at most one. | [`Leader`](../src/types.ts) |
| Task | One unit of delegated work, with its own assignment, worktree and attempts. | [`Task`](../src/types.ts), table `tasks` |
| Worker | The agent assigned to a task. | [`workers.ts`](../src/orchestration/workers.ts) |
| Attempt | One execution by one agent: a worker's try at a task, one turn of the leader or one review. It records how the agent was started, which session it used and how it ended. | [`Attempt`](../src/types.ts), table `worker_dispatches` for workers |
| Turn | An attempt, seen from the agent inside it. `FLEET_TURN` carries its ID and a message's `turn` names the attempt that took it. The leader's attempts are called turns. | [`leader.ts`](../src/orchestration/leader.ts) |
| Dispatch | Starting an attempt at a task. The host process first reserves the task, and the reservation's ID becomes the attempt's ID once the agent starts. A start that fails leaves a `dispatch_failed` message and no attempt. | [`dispatch.ts`](../src/orchestration/dispatch.ts), table `task_claims` |
| Session | The native CLI's own conversation, named by that CLI's session ID. An attempt records the session it used and how far its log confirms it. One process writes to a session at a time, across Runs. | [`session.ts`](../src/orchestration/session.ts) |
| Verification | One run of the project's required checks against a task's commit. | [`CheckRecord`](../src/types.ts) |
| Audit | One independent review of a commit, or of a design before implementation: its checks, the reviewer's attempt and the verdict. | [`Audit`](../src/types.ts) |
| Gate | A decision that waits for a person. A message cannot satisfy one. | [`protocol.ts`](../src/orchestration/protocol.ts) |

## Places

| Word | Meaning | Defined in |
| --- | --- | --- |
| Workspace | The folder Fleet was opened in: a Git repository or a plain folder. Its Runs are listed together. | [`workspace.ts`](../src/store/workspace.ts) |
| Worktree | A task's own Git checkout, on its own branch. Workers never share one. | [`workers.ts`](../src/orchestration/workers.ts) |
| Runtime | The background process that all windows of one profile share. It owns dispatch, wake-ups and recovery, and starts a host process for each job. | [`runtime`](../src/runtime) |

## States

A task, an attempt and the leader each have their own states. Fleet's checks decide `done`, never an agent's reply.

| Type | States | Meaning |
| --- | --- | --- |
| [`AttemptState`](../src/types.ts) | `running`, then one of `passed`, `failed`, `interrupted`, `timed_out`, `no_output`, `inspection_required`, `modified`, `mismatch` | Whether one attempt is still going, or how it ended. |
| [`TaskState`](../src/types.ts) | `pending`, `claimed`, `dispatching`, `dispatch_failed`, `native`, an attempt state, `verification_failed`, `done` | Before work starts the task is waiting, reserved or starting. During and after an attempt it shows that attempt's state. `done` means the checks passed on its commit. |
| [`LeaderState`](../src/types.ts) | `queued`, `idle`, `running`, `blocked` | Not started yet, free, in a turn, or stopped until someone acts. |
