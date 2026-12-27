# How Coding Fleet works

[Overview](../README.md) · [User guide](guide.md) · [Developer setup](development.md)

Fleet connects the coding agents already on your machine. Each agent manages its own model, tools and conversation. Fleet coordinates their work and checks what they plan to publish.

![Fleet's terminal and CLI share a runtime that coordinates native agents and checks the integrated commit before publication.](images/architecture.svg)

## Who does what?

| Part | Responsibility |
| --- | --- |
| [Terminal UI](../src/tui) | Shows conversations, progress and decisions. Pi handles editing, selection, scrolling and layout. The [dashboard](../src/tui/dashboard.ts) connects views to the [Run monitor](../src/orchestration/run-monitor.ts). |
| [Command line](../bin/fleet.ts) | Lets agents and scripts request the same actions and read results as JSON. |
| [RPC server](../src/runtime/server.ts) | Accepts local connections, routes requests and reuses SQLite connections. |
| [Orchestration](../src/orchestration) | Assigns worktrees, delivers messages, tracks sessions and enforces delivery rules. |
| [Orchestration store](../src/store/db) | Commits Run state, task dependencies, claims, messages and receipts in a single SQLite database. |
| [Agent adapters](../src/agents) | Start or resume native agents and translate requests and progress updates. |

Both interfaces use the same rules. For example, answering a question in chat and answering it from a script record the same decision. Only the first valid answer counts.

## How windows share a runtime

Opening `fleet` starts or joins the local runtime. The first message creates a Run. Five windows using the same profile and installation share a server and can follow different Runs. Each window keeps its own selection, drafts and scrolling. Once a window opens a Run, requests carry its [database ID](../src/store/db/runs/binding.ts). The store checks this ID when reading the Run, including inside a write lock. Replacing a checkout at the same path cannot redirect a pending chat message to a new Run. Reopen Fleet to select the replacement.

```mermaid
flowchart TD
    UI["Fleet chat windows"] -->|Unix socket| RPC["Runtime RPC"]
    CLI["Fleet CLI"] -->|Unix socket| RPC
    RPC --> Methods["Runs · Messaging · Jobs · Sessions"]
    Methods --> Rules["Orchestration rules"]
    Rules --> Store["Store · orchestration.db"]
    RPC <-->|Session stream| Live["Live leader host"]
    Methods --> Terminals["PTY hosts"]
    UI <-->|Screen and input| Terminals
    Methods --> Scheduler["Runtime scheduler"]
    Scheduler --> Hosts["Worker, leader and PR hosts"]
    Hosts -->|Reservations and results| RPC
    Live -->|Turn results| RPC
    Live --> Adapters
    Terminals --> Adapters
    Hosts --> Adapters["Native agent adapters"]
    Adapters --> Agents["Codex · Claude · Gemini · Pi"]
```

The [client](../src/runtime/rpc/client.ts) connects to a Unix socket under a private directory in `/tmp`. It retries discovery before sending. Once a request leaves the client, losing the reply means the outcome may be unknown. Check the saved conversation before repeating a command. Requests are limited to 48 MiB including encoded attachments. Native authentication stays with the agent. The socket trusts processes running as the same OS user.

The [router](../src/runtime/rpc/methods/routing.ts) separates [conversation operations](../src/runtime/rpc/methods/runs/conversation.ts), [mailbox operations](../src/runtime/rpc/methods/messaging/mailbox.ts) and [host requests](../src/runtime/rpc/methods/jobs.ts). Chat uses RPC to create and rename Runs, send instructions, resolve decisions, stop attempts and read snapshots and usage history. The CLI uses the same mailbox for questions, replies and human decisions. A worker waiting for an answer reads indexed replies without holding the Run lock. Stop and recovery requests target the selected attempt. An agent must still own the active leader turn when the request acquires the write lock. The CLI and dashboard never need to open SQLite. The server reuses connections, and isolated Runtime hosts can open their own connections under the same locking and transaction rules.

The [inspection handlers](../src/runtime/rpc/methods/runs/inspect.ts) resolve Run names and assemble status, log and history views. Named queries use the workspace and Run name index. List queries load pending deliveries and run Git checks on a worker thread. Dashboard polls reuse a conversation revision while refreshing native activity and read positions. A log subscription sends ordered lines over its request socket. Closing the socket cancels that reader, leaving the native turn alone.

Foreground commands send [structured operations](../src/runtime/jobs/operations.ts) over the same socket. The scheduler starts a job host with the caller's working directory and environment. It invokes orchestration functions directly, leaving formatting and exit codes in the CLI. This keeps repository hooks, verification and publication off the server event loop. A disconnected client stops its foreground agent controller. An admitted checkout can finish recording its worktree. A leader's turn is checked under the Run lock before the first mutation.

The [scheduler](../src/runtime/jobs/scheduler.ts) starts detached hosts for worker dispatch, leader wake-ups, dashboard resumes and PR operations. After a message or worker result commits, the runtime can submit the wake even if the sender disconnects. After a dashboard posts a message, the live leader gets the first chance to stream. Two seconds later the runtime checks for unclaimed work, including when the dashboard closed before receiving the new Run name. Concurrent automatic wakes for a Run share one active host. The runtime checks again on exit when another wake arrived during startup or shutdown. PR monitors claim their work through RPC. A release must match both the process and its start time.

[Session streams](../src/runtime/rpc/methods/sessions.ts) carry live progress and release requests. Closing a dashboard detaches its stream. The live host drains queued work before exiting. A full-screen attachment leaves the terminal descriptors in the caller while a Runtime host reserves the session, tracks its child and checks the checkout on release. Embedded terminals keep their own screen and input sockets after Runtime starts them. See Orca's [terminal lifecycle](https://github.com/stablyai/orca/blob/fe38095e5c3a75c80251d8293406332fc15be388/src/main/runtime/rpc/methods/terminal/terminal-lifecycle-methods.ts) and [stream cleanup](https://github.com/stablyai/orca/blob/fe38095e5c3a75c80251d8293406332fc15be388/src/main/runtime/rpc/methods/terminal/terminal-multiplex-cleanup.ts).

Launch and foreground requests carry the invoking shell environment over the local socket. Foreground jobs preserve the invoking turn identity for authorization. Background launches remove it. Fleet pins the host home directory to the runtime profile. Each host gets its own environment. The runtime does not install those values in its own environment or save them in SQLite. This differs from Orca's [daemon environment plus overrides](https://github.com/stablyai/orca/blob/fe38095e5c3a75c80251d8293406332fc15be388/src/main/daemon/pty-subprocess/spawn-environment.ts#L156-L208).

A short command leaves the server running. Dashboards and managed hosts hold connections while active. After the last connection closes, the server waits 60 seconds before exiting. A new installation gets a separate socket. Old clients can continue using their original installation while it remains in place and both versions support the database schema. An unknown schema stops access.

### Worker startup and recovery

When a user addresses a ready worker, the dashboard sends a structured start request to the runtime. As in Orca's [local worker start](https://github.com/stablyai/orca/blob/fe38095e5c3a75c80251d8293406332fc15be388/src/main/runtime/rpc/methods/orchestration/worker/start/local-worker-start.ts#L167-L191), the runtime coordinates placement. Fleet launches a [worker host](../src/orchestration/worker-host.ts) in the Run root. The host requests a dispatch with its PID and a fresh ID. [Dispatch](../src/orchestration/dispatch.ts) checks the current assignment, dependencies and available slots under the Run lock. Git prepares the worktree on a separate runtime thread so a slow checkout leaves the mailbox responsive. The instruction and reservation commit together in SQLite. Git effects are outside that transaction.

Only the host matching both the dispatch ID and PID can start the native turn. Closing the window leaves the host running. A lost reply makes the host check its saved reservation before launching. If the host dies during checkout, Fleet retains the completed checkout and records the failed start. If it dies after reservation, inspect the task and use `fleet recover TASK` after the owner exits. A stop request names the exact attempt so a delayed request cannot interrupt the next turn.

This split follows Orca's [transport](https://github.com/stablyai/orca/blob/fe38095e5c3a75c80251d8293406332fc15be388/src/cli/runtime/connection/transport.ts), [RPC routing](https://github.com/stablyai/orca/blob/fe38095e5c3a75c80251d8293406332fc15be388/src/main/runtime/rpc/methods/orchestration/routing.ts), [start reservation](https://github.com/stablyai/orca/blob/fe38095e5c3a75c80251d8293406332fc15be388/src/main/runtime/orchestration/db/worker-dispatch/worker-dispatch-start.ts), [terminal claim](https://github.com/stablyai/orca/blob/fe38095e5c3a75c80251d8293406332fc15be388/src/main/runtime/orchestration/db/worker-dispatch/worker-terminal-claim.ts) and [recovery](https://github.com/stablyai/orca/blob/fe38095e5c3a75c80251d8293406332fc15be388/src/main/runtime/orchestration/db/worker-dispatch/worker-terminal-recovery.ts). Fleet uses local process hosts and attempt IDs in place of Orca's desktop terminal resources.

## One checkout bug, two workers

Suppose clicking **Pay** twice creates two orders. If you ask why, the leader can simply explain. If you ask for a fix, it can split the work.

1. **Plan.** The leader assigns the API and button to different workers. Fleet checks which files each can change. Tasks that write the same files need an explicit order.
2. **Work in parallel.** Each worker gets a separate Git checkout, called a **worktree**. The API worker handles repeated payment requests while the UI worker disables the button.
3. **Integrate.** The leader brings the changes together. A test that needs both fixes waits until both commits are integrated.

Worktrees separate edits. They still share the machine, credentials and Git history. Use trusted repositories and [appropriate permissions](guide.md#permissions).

## What survives when you leave?

Fleet creates `~/.coding-fleet/orchestration.db` on the first write using Node's built-in SQLite. All projects under one OS profile share this file. It contains private conversations and execution records. Keep its permissions at `0600`. Processes running as the same OS user can read it. Use SQLite's backup API for a live backup so it includes committed changes in the write-ahead log.

**This storage format starts with empty history.** Fleet leaves old JSON files alone. It cannot resume those Runs, replay their request keys or include them in usage statistics. Finish active work in the old version before switching. Choose a new Run name if its directory already exists.

Git worktrees share a directory under `fleet-node/` in Git's common directory. Other folders use `~/.coding-fleet/workspaces/<path-hash>/`. Fleet also looks there after `git init`. Logs, image attachments and process control files stay in the Run directory. Keep the original directory in place. Replacing it invalidates the binding to the saved Run. A new [Run home](../src/store/db/runs/home.ts) at the same path gets its own names and launch keys. The old records remain in SQLite. A chat started without a base commit stays a chat.

### How the store coordinates work

The [core schema](../src/store/db/schema/create-core-tables-sql.ts) and [task graph](../src/store/db/schema/create-graph-tables-sql.ts) follow [Orca's orchestration store](https://github.com/stablyai/orca/tree/fe38095e5c3a75c80251d8293406332fc15be388/src/main/runtime/orchestration/db). Adapted code includes the [upstream MIT license](../src/store/db/ORCA-LICENSE).

- Global IDs identify Runs, tasks, messages and deliveries. The CLI resolves a short Run name in the current project and a task name within that Run. Dependencies refer to task IDs. A unique claim reserves a task during dispatch.
- A sequence orders messages. Taking mail checks the active recipient in the same transaction as the claim. Each redelivery fences the prior consumer. Confirming the same delivery again returns its original receipt.
- A request key belongs to its caller and Run. Permission requests also include the attempt in the caller identity. A message and its idempotency receipt commit together. Keyed launches store the request on the Run itself.
- SQLite serializes writes with `BEGIN IMMEDIATE` and uses savepoints for nested changes. A per-Run lock protects work that also involves Git or child processes. A revision check rejects stale snapshots. Notifications run after commit. A Runtime worker reads native histories on demand and caches file checkpoints and usage metadata in a private JSON file. It prefers Codex per-response records over snapshots for the same turn and deduplicates copied responses. Existing SQLite Run records supply session attribution and fallback counts. Reading history never writes Fleet orchestration data or native transcripts.

### SQLite schema choices

| Orca reference | Fleet mapping |
| --- | --- |
| [Core tables](https://github.com/stablyai/orca/blob/fe38095e5c3a75c80251d8293406332fc15be388/src/main/runtime/orchestration/db/schema/create-core-tables-sql.ts) | `runs.id` and `messages.id` identify records globally. `messages.sequence` orders the inbox. `worker_dispatches` stores attempts, including their native session evidence. |
| [Tasks and dispatch contexts](https://github.com/stablyai/orca/blob/fe38095e5c3a75c80251d8293406332fc15be388/src/main/runtime/orchestration/db/schema/create-graph-tables-sql.ts) | `tasks` uses a global ID and a Run-local name. `task_dependencies` stores each dependency as a foreign key. `task_claims` prevents two startup reservations for one task. |
| [Mailbox delivery](https://github.com/stablyai/orca/blob/fe38095e5c3a75c80251d8293406332fc15be388/src/main/runtime/orchestration/db/messages/role-mailbox-delivery.ts) | A take commits a batch atomically. Fleet records a delivery per message because a single batch can mix instructions requiring explicit ACK, questions requiring replies and ordinary chat. `status` tracks the delivery generation and `phase` tracks Fleet's processing outcome. |
| [Mutation receipts](https://github.com/stablyai/orca/blob/fe38095e5c3a75c80251d8293406332fc15be388/src/main/runtime/orchestration/db/mutation-receipts/mutation-receipt-store.ts) | The primary key combines a caller fingerprint and a request ID. A receipt points to the resulting message. Both commit in the same transaction, so a pending receipt cannot outlive a failed insert. |

### Dashboard activity

Like [Orca's activity marks](https://github.com/stablyai/orca/blob/fe38095e5c3a75c80251d8293406332fc15be388/src/main/runtime/client/activity-marks/activity-mark-registry.ts), each window updates only the conversation it viewed. Fleet stores a [read position](../src/store/db/runs/activity.ts) per Run and sender. Opening a thread at the bottom advances the position to the displayed message sequence. Previewing it leaves the position unchanged. An older window cannot move it backwards. These positions have no effect on agent ACKs, decisions or Run revisions.

The runtime tracks each dashboard visit through a dedicated socket. Notifications stay quiet while any window has the Run open. Disconnecting releases that visit. Other hosts can check [viewer records](../src/store/presence.ts) and ignore a dead runtime. The next visit uses the last visit time for the away summary. Existing SQLite profiles gain the [activity tables](../src/store/db/schema/create-activity-tables-sql.ts) on the first activity write. Old file-based read positions and visit times are ignored, so existing messages may appear unread once.

### Structured mail

The [message protocol](../src/orchestration/protocol.ts) follows Orca's [agent message views](https://github.com/stablyai/orca/blob/fe38095e5c3a75c80251d8293406332fc15be388/src/cli/orchestration/messages/message-agent-views.ts). A sender can attach a subject, thread ID and JSON object. Fleet keeps that object under `payload`. A sender cannot change the envelope, report a successful task or authorize publication through a payload field.

```sh
fleet send api --message "Check the timeout" --subject "Regression" --thread-id issue-7 \
  --priority high --payload '{"file":"api.ts"}' --key issue-7-check
```

Use `fleet inbox --take --ack ID --ack ID` to acknowledge processed messages and claim up to 50 more in one process and transaction. Use `fleet ack ID [ID ...]` for receipts alone. A single ID retains the original response shape. Invalid receipts abort the entire call. After a lost response inspect `inbox --pending` before requesting another page. Retrying receipts is idempotent, but a new take can claim more mail.

Like [Orca's check handler](https://github.com/stablyai/orca/blob/fe38095e5c3a75c80251d8293406332fc15be388/src/main/runtime/rpc/methods/orchestration/messaging/check-worker.ts), Fleet can combine acknowledgment and retrieval. Fleet accepts individual message IDs so a partially processed batch can leave instructions open. It uses one set-based update per operation and selects outstanding deliveries through a partial index. Ordinary sends look up receipts by caller and key and skip completed history.

The inbox history stays chronological. Claims select urgent messages first, then high, then normal, with the oldest message first at each priority. A native brief includes the same structured fields and still needs explicit acknowledgment. Fleet limits the mail attached to an agent prompt to leave room for CLI arguments. Remaining mail stays available through `fleet inbox --take`.

For a managed CLI launched with a prompt argument, a structured payload or a large event can travel as a [mailbox pointer](https://github.com/stablyai/orca/blob/fe38095e5c3a75c80251d8293406332fc15be388/src/main/runtime/orchestration/mailbox/formatting/message-formatting.ts#L206-L233). Its `read` array names the arguments to append to the supplied Fleet CLI prefix. The assigned agent reads the body with `inbox --id ID --json` and then replies or acknowledges separately. A stale attempt cannot use this pointer. Live sessions and ACP can receive structured events directly.

### What keeps running

A [terminal host](../src/terminal/host.ts) keeps the CLI and screen alive in memory. Standalone terminals belong to a checkout. Embedded workers belong to one task attempt in one Run. Closing Fleet disconnects the window and leaves the worker reserved. Only one window can reconnect at a time. A reboot ends the process.

The process that starts an agent keeps its time limit and reads its stop request. The request is a marker left beside the attempt's log before the Run records it, so a stop still counts as the user's when that record was never written. If that process is killed, a small [guard](../src/agents/guard.ts) takes over both, so `fleet stop` still ends the agent and the limit still applies. The attempt then waits for `fleet recover` like any other that ended without reporting.

A live session is different. Its agent talks only to the process that started it, over that process's pipes. If that process is killed, nobody can reach the agent, so the guard ends it at once. The session is then free, and `fleet stop leader` or the next message settles the interrupted turn. Closing the dashboard is not that: the leader's host keeps running, and so does the turn.

A busy worker can read a new instruction later because Fleet saves it in an [inbox](../src/orchestration/protocol.ts). If the worker exits before confirming it, Fleet can deliver it again. The recipient checks what already happened before repeating an action.

To continue a stopped task, Fleet checks the native session ID. If it cannot confirm the session, it pauses for inspection. The same holds while a live session runs. A CLI that is asked to resume one session and opens another gets no message, and an agent that answers under another session ID ends its turn. Either way the leader waits with a session conflict, and no other process takes the turn instead. A handoff copies the changes allowed for that task to a new worktree and keeps the original checkout intact.

## Who controls a session?

Fleet allows multiple observers and [one local writer](../src/orchestration/session.ts) per tool, storage location and native session ID. An idle live leader still owns its session. Closing a pane disconnects the viewer. Exiting the CLI releases control.

Each [CLI adapter](../src/agents/adapters.ts) declares its own interactive capabilities. Pi hosts providers such as DeepSeek and MiniMax. ACP sessions use the server’s advertised recovery method. A native fork creates a separate session and worktree without copying Fleet tasks, checks, review results or publication grants.

Within a live session, only its own thread and the turn in progress can reach that turn. Events from a thread the agent opened for itself, or from a turn that already ended, are dropped. A thread that did not accept a turn is closed and resumed in a new process for the next one.

Fleet guarantees one writer among its own processes. For programs outside Fleet it can only look for a conflict. Before resuming, it checks running CLIs for the resume words each adapter declares and consults [Claude’s session list](https://code.claude.com/docs/en/agent-view) when local session records are available. A flag such as `--resume` names the session in its own value, and a subcommand such as `codex exec resume` in its first argument after its options. The process list does not keep quoting, so a prompt whose words read as a resume is taken for one. Another machine or a later in-app session switch can escape detection.

## Why check the commit again?

Imagine the reviewer approved commit **A**. A worker then changes the retry logic, creating **B**. The tests and review covered **A**. The last edit still needs checking.

A developer writes the change and its tests in one worktree and runs them there. That finds problems early, and it is the developer's own account of its work. Fleet does not take it as evidence. A dedicated verification task is optional and the leader adds one when the work needs it.

Fleet [checks the integrated commit](../src/governance/audit.ts) against the project's required commands and independent review. The commands run in a checkout Fleet creates for that commit, after any setup the project pins, such as installing dependencies. They run as the project's own programs, without the identity Fleet gives an agent, so a project that itself runs Fleet is not mistaken for a participant. When a verification task already passed the same commands on the same commit, the audit uses that result. Protected changes also require an approval record. A change in a retained worker checkout or a task file on the checked-out integration branch invalidates the audit at the gate. Before [publishing](../src/orchestration/delivery.ts), Fleet verifies that the evidence still matches the commit and that publication is authorized. See [how to open a draft PR](guide.md#open-a-pull-request).

## What does Fleet trust?

Use trusted agents and repositories. Fleet checks `FLEET_ROLE` to prevent accidental approval by an agent. A process with the same OS account can change its environment or local records. The terminal socket also trusts that account. Its directory is private to the user and clients do not authenticate separately.

Keep publishing credentials out of untrusted sessions. Enforce independent approvals and required checks on the remote repository when those controls must hold against local processes.
