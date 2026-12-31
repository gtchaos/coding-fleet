# RFC 0004 — Fleet Server, remote Conversations and independent PTY sessions

**Accepted** · [P0–P4 implemented, P3 deployment check pending](#implementation-status) · [RFC index](README.md) · [Glossary](../glossary.md)

## 1. Decision

A workspace exposes three views in **Fleet Web** and, later, **Fleet Mobile**. Open a **Conversation** to talk to an agent, a **Run** to manage delegated work, or a **Terminal** to use a shell. The first and third work with zero Runs.

**Fleet Server** serves the Web UI and controls remote access to one Host. **Fleet Runtime** owns the work, including its Terminal Daemon. Each UI connects directly to the Server. The local TUI uses Runtime directly. A client is code inside a UI. There is no separate client product or installation.

**Stopping remote access leaves work running.** Pressing Ctrl+C in the `fleet serve` terminal closes the Server’s listeners, disconnects clients and exits the Server. It never cancels an agent, terminates a PTY, clears a pairing or stops Runtime or the Terminal Daemon. Grant expiry and revocation remain independent of Server availability (§5–6).

**Give the agent a goal once.** On a trusted phone the same authorized task should need no more prompts than in the TUI. Let the agent choose tools, plan, delegate, test and repair within the approved scope. Fleet asks for a decision only when the target is unclear, the scope changes or an existing policy or delivery gate requires it (§3).

**Make one Host reliable first.** Pair the phone directly with a development machine. Open a shell alongside a running agent. After sleep, a network change or a Server restart, the user should return to the same live shell without pairing again while the grant is valid.

Multi-host support repeats that workflow in one trusted page. Pair with each additional machine separately. Switching from AWS to the office machine and back changes the selected connection without reloading the page.

The phone must reach Fleet Server on every selected Host. Tailscale chooses the network path. Hosts need no connections to one another.

**PTY management belongs to Fleet core.** Runtime starts one detached Terminal Daemon per user profile on demand. Each managed shell or embedded agent has a separate PTY and child. Closing a view releases its input control. The Daemon can keep eligible sessions alive across Server and Runtime restarts. Runtime can manage independent shells with Fleet Server disabled, without a Run or agent login.

**Local interaction stays unchanged.** Ghostty and iTerm2 own ordinary local terminals. Fleet keeps its existing native agent panes. Only Fleet Web adds a multi-shell interface. No new local terminal picker, tabs, splits or shell-management commands.

### Fleet Server commands

Follow Orca's [serve][orca-cli-serve] and [pair][orca-cli-pair] structure. Start `fleet serve --tailscale` and pair in a second terminal on the target Host. Choose once based on what the Device should be able to do.

| Command | Purpose |
| --- | --- |
| `fleet serve` | Start Fleet Server in the foreground with a loopback listener. |
| `fleet serve --tailscale` | Start with private HTTPS through Tailscale Serve. Keep the listener on loopback. |
| `fleet serve --tailscale --allow-page-origin ORIGIN` | P3. Accept a trusted HTTPS page origin on this target. Repeat for additional origins. |
| `fleet pair` or `fleet pair --qr` | Issue a single-use invitation for status only. QR requires a configured HTTPS origin. |
| `fleet pair --qr --allow read` | Follow Conversations and Runs without sending instructions or changing work. |
| `fleet pair --qr --allow chat,create` | Continue or start Conversations in the selected workspace (§3). |
| `fleet pair --qr --allow chat,create --agent-policy` | Also allow autonomous execution within the policy displayed on the Host. |
| `fleet pair --qr --allow chat,approval` | Send messages and answer individual tool prompts. Each approval is single-use. |
| `fleet pair --qr --allow terminal` | Grant independent shells. Add `terminal` to an explicit capability list to combine the two workflows. |
| `fleet pair --qr --allow-all` | Grant every capability and the workspace Agent policy, including full OS account access. |
| `fleet pair --page-origin ORIGIN --allow read` | P3. Bind this invitation to one page origin allowed by the running Server. |
| `fleet pair devices` | List grants even when offline. Show verified Server status and the supervisor PID for managed launches (§6). |
| `fleet pair revoke DEVICE_ID` | Revoke locally without opening a listener (§5). |
| Ctrl+C or service manager stop | Stop remote access only (§6). |

**Full OS account access.** Treat shell access, autonomous Self execution and even a single command approval as full access to the Host user’s account. Show the account, target and this warning before issuing `terminal`, `--agent-policy` or `approval`. Grant these individually or together through explicit `--allow-all`. No extra confirmation during work already covered by the Agent policy.

In P2, `--allow-all` includes [every capability](../../src/shared/protocol/actions.ts) and the workspace Agent policy so the flag matches its name. Expand the flag when creating a new invitation. Existing and renewed grants keep their recorded scope. Use `--allow read,chat,create,decision,stop` for the former limited scope. Reject combinations of `--allow-all` with `--allow` or `--agent-policy`. Require explicit `chat,create` for `--agent-policy` and effective read access for `approval`, `stop` and `decision`. Validate all flags before side effects.

Help works offline. Issuing and renewing invitations require the running Server's [local control socket][fleet-control]. Never start Server implicitly. Bare `fleet` opens the TUI. `fleet stop TASK` still targets a managed attempt.

**P2 CLI cutover.** Replace `fleet remote serve` with `fleet serve`, pairing and Device administration with the commands above, and remote stop with §6. Reject the old group, `fleet server`, `fleet gateway`, `fleet serve start` and `fleet serve stop` without aliases. Update [command definitions][fleet-cli], [user-only checks][fleet-cli-main], help, generated instructions, service units and tests together. In the same P2 change document this specific breaking exception in [AGENTS.md][fleet-agents]. Preserve unrelated commands and settings. Pair again once at P2 (§8).

## 2. Architecture

### One page, independent connections

```mermaid
flowchart TD
  Web["Fleet Web loaded from A"] --> CA["Connection to A"]
  Web --> CB["Connection to B"]
  Web --> CC["Connection to C"]
  CA -->|HTTPS| A["Mac A · Fleet Server"]
  CB -->|HTTPS| B["AWS B · Fleet Server"]
  CC -->|HTTPS| C["Office C · Fleet Server"]
  A --> RA["Runtime A"]
  B --> RB["Runtime B"]
  C --> RC["Runtime C"]
```

A serves the page and can also be a target. When the user selects B, the browser sends B's requests directly to B. No request for B passes through Fleet Server on A. A failure at B affects only B. If A goes offline after the page loads, the open page can still use B and C. Loading the page again requires its origin to be available.

### Inside one Host

```mermaid
flowchart TD
  Web["Fleet Web or future Fleet Mobile"] -->|HTTPS| Server["Fleet Server"]
  Local["Local TUI and CLI"] -->|Private RPC| RPC
  Server -->|Authorized RPC| RPC
  subgraph Runtime["Fleet Runtime"]
    RPC["RPC admission"] --> C["Conversations"]
    RPC --> R["Orchestration"]
    J["Jobs"] --> A["Automations"]
    A -->|Admitted input| C
    J -->|Wake| C
    J -->|Wake| R
    A -->|Auto Run| R
    C -->|Authorized objective| R
    C --> Agent["Agent session ownership"]
    R --> Agent
    RPC -->|Independent shell| T["Terminal operations"]
    Agent -->|Managed pane only| T
    T -->|Private IPC| D["Terminal Daemon · detached process"]
  end
```

Arrows show calls. The box shows ownership across processes. Runtime starts its detached Daemon on demand and may retire while shells live. Structured agent I/O bypasses PTYs. Only Runtime opens the Daemon socket.

### Source layout

```text
src/
  cli/                     # main.ts, help.ts and mailbox.ts
  tui/                     # local views and keystrokes
  web/                     # app.js and browser client/
  server/                  # http, auth, pairing, Tailscale and supervision
  runtime/
    runtime.ts             # profile process entry and composition
    rpc/                   # client.ts, private IPC, admission and handlers
    jobs/                  # background execution, timers and wake-ups
    automations/           # rule admission, occurrences and result delivery
    conversations/         # messages, turns, history and Run links
    orchestration/         # Runs, Tasks, Dispatch, Workers and mailbox
    agent-session/         # native bindings, single writer and recovery
    terminal/              # binding.ts, service.ts and private Daemon client.ts
      daemon/              # entry.ts, inventory.ts, native.ts, pty.ts and screen.ts
  agents/                  # native CLI adapters and ACP
  governance/              # checks, approvals and delivery gates
  integrations/            # external systems
  store/
    db/                    # work records and transactions
      schema/              # tables and one numbered upgrade step per version
  devices/                 # Device registry, scope and remote provenance
  shared/                  # protocol/, connection/, pairing/, terminal/
mobile/                    # future app shell and platform transport
```

Runtime owns all execution domains, including `src/runtime/orchestration/`. Create a directory only when it has an implementation. Use Host for a machine, Conversation process for the agent driver and Terminal Daemon for the process that owns PTYs. Existing filenames such as `conversation-host.ts` and `leader-host.ts` are exempt from this vocabulary rule. Keep these contracts separate.

| Contract | Consumers | Boundary |
| --- | --- | --- |
| `shared/protocol/` | Web, Mobile and Server | Public request, response and event shapes. No private RPC envelope, process environment or native handles. |
| `runtime/rpc/` | Server, local CLI and TUI via `client.ts` | Same-user IPC. Map allowed public operations explicitly. Remote callers cannot assert local authority. |
| `runtime/terminal/` | Runtime service and Daemon via private `client.ts` | PTY operations, frames, leases and launch evidence. No browser credential or arbitrary RPC forwarding. |

### Dependency rules

| Module | Responsibility and allowed calls |
| --- | --- |
| Web and Mobile | Render views and connect to Server via the public protocol. Keep networking, credentials and lifecycle hooks on each platform. No Node or Host implementation imports. |
| CLI and TUI | Use the private RPC client for work per [project conventions][fleet-agents]. CLI starts Server, issues invitations via local control and uses the same local Device registry for offline listing and revocation. |
| Server | Serve built assets, manage access and its own listeners, authenticate, validate requests and bridge events. Call only the Runtime client and Device registry for Host operations. |
| Runtime RPC and Jobs | Admit callers, invoke domain operations and schedule follow-up work. Wire handlers in `runtime.ts`. Domain modules return outcomes and wake requests without importing RPC handlers or the scheduler. |
| Automations | Validate saved rules and occurrences. Queue a Turn or start one Auto Run per eligible occurrence via Orchestration. Jobs owns timer execution. Reuse the saved base, vendor limits, publication target and keyed launch (§3). |
| Conversations | Own the input queue and Turns. Use Agent Session and Store. Call Orchestration for an authorized objective or an addressed follow-up. |
| Orchestration | Own Run, Task, Dispatch and recovery. Use Agent Session, Governance, integrations and Store. Never call Conversation handlers to publish a result. |
| Agent Session | Own native bindings, writer claims and recovery. Call adapters for provider I/O and Terminal for managed panes. Adapters never choose policy, retry work or schedule Runs. |
| Terminal | Runtime validates access and launch intent. Its Daemon owns PTYs, screens, limits, leases and receipts. No network listener, orchestration, agent routing or Run writes in the Daemon. |
| Store and Governance | Store enforces transactional invariants. Governance evaluates delivery rules. Neither schedules work or calls Runtime. Runtime checks process liveness and supplies evidence for conditional Store updates. |
| Shared | Portable data, validation and pure policies only. No I/O, platform imports, global state or dependencies on consumers. |

**One transactional handoff.** Reuse [Run transactions][fleet-run-store] for the Run, Conversation link and receipt, and for recording eligible results alongside the state change. Wake the recipient after commit. Jobs reconciles a missed wake under §3. Keep private mail and approval authority on the Run. No event bus or duplicate transcript.

### Moving existing responsibilities

| Stage | Change of ownership |
| --- | --- |
| P0 | Add the private Terminal service and Daemon, extracting PTY and screen operations. No public CLI change. |
| P1.1 · Reverse imports | Remove the five static reverse imports in [arguments.ts][fleet-conv-args], [routing.ts][fleet-router], [runs/remote.ts][fleet-remote-rpc] and [remote-code.ts][fleet-code]. Also remove the dynamic Device lookup import in `runs/inspect.ts`, which otherwise keeps observation dependent on the remote layer. Use portable action definitions and the local grant reader. No directory shuffle in this change. |
| P1.2 · Mechanical move | In a standalone change between features, use `git mv src/orchestration src/runtime/orchestration`. Update imports and source references only, including tests. No behavioral changes, extractions, forwarding modules or old-path aliases. |
| P1.3 · Domain extraction | Extract [Conversation logic][fleet-conv-method], [native ownership][fleet-writers] and Automation decisions where ownership changes. Leave the [leader][fleet-leader] and Run logic in `src/runtime/orchestration/`. Bind transport callbacks in RPC or Jobs. |
| P2 | Move [HTTP][fleet-server], [control][fleet-control] and [Device administration][fleet-devices] to Server and the Device registry. Move browser assets to Web. Replace [HTTP-owned shells][fleet-shell] with Terminal. Route [Host actions][fleet-host], [worktrees][fleet-projects] and [Agent maintenance][fleet-updater] through Runtime. |
| P3 | Extend Web connections per target. Reuse public contracts and per-Host handlers. |
| P4 | Route [native panes][fleet-panes] through Runtime and retire the per-pane process (§7). |

Before P1.2, check open changes touching either path and coordinate the move between feature merges. The pinned tree has 26 files. Recount importers at implementation time. Update the ownership table in `AGENTS.md` and current-tree references in `docs/design.md`, `docs/glossary.md`, `CHANGELOG.md`, `THIRD_PARTY_NOTICES.md` and RFCs 0001–0003 in the same change. Keep historical commit links pinned. Verify the rename diff and typecheck before P1.3. Migrate remaining external callers to the RPC client in the behavioral stages, never in the mechanical move.

## 3. Implementation and remote Conversations

The references pin the comparison to Fleet [fe93e0c](https://github.com/gtchaos/coding-fleet/commit/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424), Orca [39a8d5f](https://github.com/stablyai/orca/commit/39a8d5f68bf96c2d2750f9c3ec8975aa052a6f20) and Oh My Term [1efdde4](https://github.com/oh-my-term/oh-my-term/commit/1efdde4e4b0a66b203c2b9cade8682a88e4c48cd). The pinned Fleet links describe the baseline before the cutover. See the [Runtime guide](../design.md) for the current implementation.

Orca separates [Web networking][orca-web-client], [mobile transport][orca-mobile-client], [desktop connections][orca-env] and [RPC types][orca-contract]. Adopt platform-specific connections and shared contracts. Fleet has no Electron main or renderer boundary to reproduce. Keep the Host list on the device and omit relay, delegated authorization and a second execution Host.

| Reference | What Fleet adopts |
| --- | --- |
| Oh My Term [direct setup][omt-direct], [device selection][omt-devices] and [connection pool][omt-pool] | Select a device in the client and isolate callbacks by connection generation. Fleet uses browser HTTPS and Tailscale. |
| Oh My Term [holder][omt-holder] | Separate transport from live PTY ownership. Keep agent orchestration in Fleet Runtime. |
| Orca [mobile profiles][orca-mobile-host], [credential storage][orca-mobile-store] and [multiple clients][orca-multi] | Keep one client context per saved target. Fleet Web connects directly to multiple Hosts. Orca's [browser API][orca-web] retains one directly paired server. |
| Orca [terminal creation][orca-launch], [listing][orca-list], [PTY registry][orca-pty] and [TerminalHost][orca-daemon] | Runtime presents authorized views from a shared persistent process. [Attach-only][orca-create-attach] never creates a missing PTY. [Runtime shutdown][orca-supervision] releases the IPC connection without killing the PTY. |
| Fleet [native panes][fleet-jobs] use a [detached process][fleet-pane] per pane. [Current actions][fleet-host] own [one shell per Device][fleet-shell] with a five-minute timeout. | Reuse the [PTY binding][fleet-pty] and screen parser. Move independent shells first and migrate native panes after ownership checks pass. |

**Cut the shutdown dependency.** Before P2, [closing the HTTP listener][fleet-server] called [the shell cleanup path][fleet-host], which [stopped all its children][fleet-shell]. Runtime now manages the shells through the Terminal Daemon. A Server disconnect only disposes its views. See §6 for the process boundary.

### Reuse Fleet Web

Keep the existing JavaScript UI and serve its built assets from Fleet Server. Move browser fetch, event streams, storage and visibility handling to `web/client/`. Put public request and reply types in `shared/protocol/`, pure reconnect and receipt decisions in `shared/connection/`, invitation parsing in `shared/pairing/` and frame and sequence rules in `shared/terminal/`. Keep the PTY binding and screen parser inside Runtime. No new framework or package split.

| Existing code | Keep in the Web UI | Browser client and shared logic |
| --- | --- | --- |
| [app.js][fleet-app] | Pairing form, navigation, conversation rendering and reading position | Pairing exchange, event stream, reconnect backoff, history requests, actions and receipt lookup |
| [inbox.js][fleet-inbox] | Draft editing, send consent and delivery indicators | Scope pending requests to the original grant, reuse the existing claim and withdrawal checks and reconcile uncertain delivery |
| [workbench.js][fleet-workbench] | Host picker, shell screen, shortcut keys and stop confirmation | Resolve saved targets, manage terminal attachments, polling, input sequencing and lease renewal per §4 |

### Remote Conversations

[Local Conversations][fleet-conv-rfc] already support ordinary chat without a Run. Before P2, the [remote chat action][fleet-actions] required a Run ID and [remote history][fleet-server] followed a Run. Expose the existing [Conversation handlers][fleet-conv-method] and [Store transactions][fleet-conv-store] through a narrow public contract. Use the same contract on Web and Mobile.

**Chat** is the interaction. A **Conversation** is its durable history and input queue. A **Turn** is one attempt to answer. The native **Session** supplies provider context. A Conversation can link to zero or many Runs. Each Run owns its leader, Tasks, Dispatches and approvals. An independent PTY has no Conversation or Run parent.

### Which Conversations a Device can see

- **Status only** is the default. Show the authenticated Host, workspace, supported features and connectivity. Return no Conversation or Run identifiers, counts, titles, messages, previews, prompts, notifications, attachments or shell inventory. A terminal-only Device gains only its own shells (§5).
- **Read-only progress** uses `read`. Show the Owner's past and future Conversations and saved Runs in the exact paired workspace, including Self history and work started later in the TUI. Display this scope when pairing. Allow listing, history, streams, visible attachments and result summaries. Reading alone cannot send, start, mark read, decide, approve, stop, wake an agent or attach to a PTY.
- **Workspace chat** adds sending to an eligible Conversation. `chat` implies `read`, so existing chat examples need no extra flag. `create` still requires `chat`. A Session may be readable even when its execution policy prevents a send.
- Apply scope checks to every resource and linked result. Links never expose other workspaces, private Run mail or native transcripts. Action permissions alone confer no visibility. Return the same result for invisible and missing IDs.

| Public resource in one workspace | Behavior and authority |
| --- | --- |
| `GET /conversations` | Require `read` and filter by workspace. Return stable IDs, summaries, unread state and allowed actions. Opening New Chat creates a local draft only. |
| `POST /conversations` | Require `chat` and `create`. Send the first message with a request ID and an allowed agent choice. Runtime binds the route and storage, creates the Conversation and queues its input atomically. |
| `POST /conversations/{id}/messages` | Require `chat`, a visible destination and a compatible execution policy. Enqueue behind any active Turn using the same writer as the TUI. |
| `GET /conversations/receipts/{requestId}` | Require `chat`. Look up the original send under its grant, even before the phone knows the Conversation ID. Return the accepted Conversation and input IDs, or an unknown outcome. Never enqueue. |
| `GET /conversations/{id}/history` and `GET /conversations/{id}/events` | Require `read`. Page durable items by cursor and stream the active attempt. Only an explicit mark-read with `chat` advances the owner cursor. Scrolling position stays local. |
| `GET /conversations/{id}/attachments/{item}/{marker}` | Require `read`. Fetch a single verified image by its visible input and marker. Keep bytes out of history, events and browser storage. |
| `POST /conversations/{id}/permissions` | Require `read` and explicit `approval`. Match the active Turn, prompt ID and one offered choice. Consume the answer once across all views. Reject persistent escalation, mismatches and stale prompts. |
| `POST /conversations/{id}/stop` | Require `stop` and the exact active attempt. Report requested, stale or already finished. Never stop a successor, a linked Run or a shell. |
| `GET /runs`, `GET /runs/{id}` and Run history and event streams | Require `read` for both direct and linked access. Apply the same workspace filter as Conversation reads, including saved Runs without a Conversation link. |
| Run actions | Require `read` plus the specific permission for each addressed action. Verify participant and attempt where applicable. A decision cannot substitute for command approval. |
| `/terminals` | Independent shell operations only (§4). No chat or Run routing. |

### Autonomous execution

The optional `--agent-policy` flag means **Use this workspace’s Agent policy**. Snapshot the workspace identity, work mode (Self or Workers), allowed vendors and maximum permission mode (`ask` or `auto`) at pairing. Display all four. Follow the selected mode and vendor limits within that ceiling. A later settings change cannot widen it. Publication and merge are never included. These choices leave local defaults unchanged.

For ordinary `chat` without `--agent-policy`, require an adapter that can enforce `ask` for execution and writes without inheriting standing approvals. Otherwise keep read access and decline the send. A pending prompt can go to the local Owner or a Device explicitly granted `approval`. That grant answers one prompt without changing the Session policy. Neither `chat` nor `--agent-policy` alone lets a Device answer a pending prompt. Covered automatic actions continue without prompting.

| User intent | Behavior within the approved scope |
| --- | --- |
| “Explain this failure” | The agent investigates and answers in the Conversation. No Run and no confirmation just because the user is remote. |
| “Fix it and run the tests” | In Self mode the native agent can edit and test directly. In Workers mode it can propose the objective and Runtime can start the authorized Run without another click. The leader decides the plan, worker assignments, models, retries and review within the project's limits. |
| “Continue fixing the failed test in Run A” | Route to the identified Run after checking the link. Ask once if the intended target is ambiguous. Never guess from recency. |

Apply [the existing scoped delegation rule][fleet-conv-rfc] to trusted remote work. The agent chooses how to accomplish the goal. Runtime checks authority silently. Reuse in-scope native auto-approval. Verify any publication or merge separately against its own policy and delivery evidence. Never make the owner approve routine steps twice. A native prompt or an unresolved gate is one decision shared across views. Continue independent authorized work while waiting. An invitation, a model response or a reconnect cannot expand the grant.

### Remote authority and delivery

The **Owner** is the local user whose Conversation and native context are being accessed. The **Device** identifies the paired caller. The **grant** limits what that Device can do on one target (§5). Keep the same owner when continuing a local conversation from a phone. This supersedes the separate-phone-owner assumption in [local RPC][fleet-conv-method]. Derive all three on the Host. Default to denial for missing scope, hidden resources or incompatible bindings. Renewal keeps the same workspace boundary, including future Conversations in it.

- **At admission**, resolve workspace, route, storage and environment on the Host. Apply the common scope of Host policy, pinned Conversation policy and grant. A trusted phone can continue the same [native Session][fleet-conv-host] in its approved `auto` or `ask` mode. A narrower grant can use any operation the adapter can safely enforce. If the retained Session exceeds that scope, offer a fresh restricted chat. Keep the original Session and its single writer intact.
- **At enqueue**, commit the input and its immutable remote provenance together (§8). Keep credentials out of the queue. A receipt means the input is queued. At claim and before native submission, silently check that the operation remains covered. A same-scope renewal needs no user action on the message. Reject revoked pending input and keep its receipt. Hold uncertain submissions for recovery.
- **During execution**, leave tool selection and ordinary retries to the native agent. Never add a remote approval round per tool, file, worker or command. The permissions endpoint only answers an actual pending prompt. Revocation closes streams and blocks further Device actions. Submitted work follows ordinary stop and recovery rules. Disconnects do not cancel it. Preserve independent review and the existing publication and merge rules.

**Idempotency.** The [schema][fleet-schema] enforces `UNIQUE(caller, request_id)` and ties the caller to the Conversation owner. Preserve both. Runtime derives a canonical request key from the verified target, stable grant ID and client request ID in a namespace distinct from local requests. Exclude token, revision and connection generation. Apply the same derivation to send, lookup, delegation and follow-up. Keep `caller` as the owner. Compare operation, recipient, content, options and attachment digests on reuse. Return the same IDs on an exact retry, reject conflicts and respect retired keys after restore. Check current access before disclosing a receipt. A lost reply triggers lookup, never blind resubmission. No separate remote outbox on the Host.

**One automatic Run per user input.** Manual Start work and a typed proposal use the same [work operation][fleet-conv-client]. For automatic delegation require an authorized Workers grant and a proposal from the Turn answering that exact remote user input. Verify the checkout, objective, committed base, selected inputs, vendor and Host policy. If covered, proceed without a second click. Ask only for the missing decision.

Derive the automatic launch key from the Owner, workspace, Conversation and persisted input ID. Bind it to the Run, link and receipt in one transaction. Duplicate proposals, competing tabs and retried Turns return that Run for identical work. A different proposal for the spent input cannot launch another. Multiple Tasks, reviews and retries can still run inside it. New independent objectives require a new user input or explicit Start work. Results, tool messages, Automation cards and model prose cannot create a fresh entitlement. Recheck the destination on follow-up.

### Passive observation and automation

The [local stream][fleet-conv-method] can start a Conversation process and wake work. A passive subscription must never start Runtime, acquire an Agent lock or keep a process alive. Server owns the HTTP stream. When Runtime retires, retain the cursor and mark the preview stale. Share one bounded, backed-off endpoint check per target with active listeners. Probe the existing socket in connect-only mode, outside idle accounting. Bypass the [auto-starting RPC path][fleet-ipc-client]. Stop probing with the last listener. On a new verified instance, subscribe, buffer updates, refresh committed items and merge by item ID and Turn. Drop obsolete deltas. Explicit user navigation may request a one-shot history read without waking an agent.

Use the same audience checks for history, events, linked results, attachments and [Automation result cards][fleet-reports]. Honor the approved destination and source disclosure policy. Suppress unauthorized content and links. A result card is passive, never queued agent input. Retrying delivery cannot rerun the Automation.

Keep [rules and schedules][fleet-conv-rfc] under `runtime/automations/`. A saved work rule can already start an Auto Run with its own occurrence key. Its separately approved publication target never comes from a phone grant. Reuse [Jobs timers][fleet-timers] and the existing Run recovery path. Do not expose schedule management to remote chat or reactivate timers on reconnect.

### Recovery without a viewer

1. After durable admission, Jobs wakes the Conversation process and holds pending work until drained or held. Use the existing [queue and attempt records][fleet-conv-store]. Never enqueue a replacement message.
2. At `fleet serve` startup, Server asks Jobs for one bounded recovery pass per served workspace with chat grants. Only Jobs inspects work records. Track writes independently of viewers. On unexpected Runtime loss with outstanding remote work, coalesce recovery with backoff. These control requests can start Runtime. Idle retirement, reads and passive subscriptions cannot trigger recovery.
3. **Recover only grant-originated work.** Open the existing database only if present. Never scan on a shell-only launch. Require the persisted source record from §8 and match the target and original grant. Missing provenance never authorizes remote recovery. Recheck scope, route, storage and current authority at every atomic claim, including retries and subsequent iterations of the drain loop. A Conversation ID alone is insufficient. Skip live attempts, hold uncertain submissions and reject confirmed revocations. Reconcile only Runs linked to those remote inputs by their original keys.
4. Preserve queue order. If local TUI input, an Automation or an item with unknown origin is next, stop this recovery pass for that Conversation. Never execute it, skip ahead or wake a general queue drain. Leave local work for its normal trigger and report remote input waiting behind it. Never restart timers or replay PTY input.

### Runtime integration

Route workspace Conversation and independent terminal operations in the [private RPC contract][fleet-rpc] and [router][fleet-router] before Run selection. Classify calls **before** the [baseline Agent lock][fleet-runtime]. A listener, an active request and an Agent reservation have different lifetimes.

| Activity | Runtime lifetime | Agent access |
| --- | --- | --- |
| History, list, receipt or passive subscription | One-shot queries may retire. Passive IPC is interruptible and connect-only. | None. Never start or wake an agent. |
| Independent shell, including active polling | Short calls only. Daemon owns the child. A view cannot veto retirement. | None. Never open the orchestration database or discover agents. |
| Job, chat Turn or managed pane | Keep the [job hold][fleet-hold] for actual work. Transfer managed pane protection under §7. | Acquire shared access before agent execution. |
| Idle Automation timer | May keep the listener available. Allow explicit retirement. | None while idle. Reacquire for execution. |
| Agent update or account switch | Runtime coordinates with active agent work. | Exclusive under §7. |

Do not let a passive stream or repeated screen reads keep an unrelated Agent lock held. Count agent users separately from all in-flight requests. Drain admitted writes before retirement. Reject new ones during the handoff. For Daemon startup release the [scheduler][fleet-start] hold on verified readiness, failure or bounded transfer to recovery.

Use one terminal handler for local and remote callers. Keep the same-user boundary, reject agent-role callers for independent shells and retain [native attachment checks][fleet-attach]. Remote callers choose an authorized workspace and supply input. Reject launch commands, arbitrary paths, environment, socket addresses, native handles and local identity claims. Resolve argv, cwd, dimensions and environment per launch. Recheck checkout, role, attempt and reservation as applicable. [cleanEnv][fleet-env] only strips turn markers. Use explicit shell environment policy and never mutate process-wide state.

## 4. Independent PTY sessions

### Open a shell without a Run

1. Open Terminals in an authorized workspace. `GET /terminals` lists the caller's shells without starting a Daemon. Require the explicit `terminal` grant for all remote shell calls. Neither `chat` nor `create` is required or sufficient.
2. Choose New Terminal twice. Each `POST /terminals` has a fresh request ID. Runtime resolves an allowed directory and default shell on the Host. The Daemon returns a distinct `terminalId` and its `daemonEpoch` for each ready child. Look up a lost reply through `GET /terminals/receipts/{requestId}`.
3. Attach to the chosen `/terminals/{id}` with its epoch. Read the screen, send input and resize under the returned controller lease. Opening an existing tab never creates a PTY. The same directory can have two independent shells with different working state.
4. Leaving a tab detaches its view. Explicit stop targets only that shell. Agent completion, chat cancellation and Run closure do not close it. A CLI typed at the shell prompt stays an ordinary child (§7).

### Discovery and startup

The [Runtime endpoint][fleet-endpoint] is build-specific. All compatible builds, workspaces and origins for one OS user and profile must find the same Daemon. Use one owner-only local endpoint independent of the build. Verify endpoint ownership, peer identity, profile, IPC compatibility and Daemon instance ID (epoch).

- Only an admitted create can start a Daemon. Serialize startup, idle exit and maintenance with a profile election lock. Recheck after election and join concurrent startups. Require proof of exit before replacing an owner. An incompatible or unverifiable endpoint blocks creation.
- A listening socket proves transport readiness only. Confirm child spawn and screen initialization with valid dimensions before acknowledging an independent shell. Bound startup and count unresolved launches until reconciled.
- List, diagnostics, reconnect and stop never spawn a replacement. Distinguish an empty inventory from an unavailable Daemon. Permit idle exit after all pending, live and unresolved work settles and the receipt window closes.

Each PTY gets a new opaque ID. The Daemon binds its kind, verified directory identity, launch provenance and any remote grant. Keep bounded receipts in memory. Runtime rebuilds filtered views from verified inventory. Keep native ownership evidence in existing records (§7). No second session database, per-shell reservation files or persistent transcript. Exclude input, screens, tokens and environment from logs.

A fatal Daemon failure can affect all PTYs in the profile. Isolate parser errors and schedule output fairly. Bound each PTY's scrollback bytes and queued I/O, each client's subscriptions and the profile's aggregate memory. Declare and test the limits before P2. Evict oldest scrollback, coalesce superseded screen frames and reject excess input before accepting it. Never silently drop an accepted input or let one noisy PTY starve siblings.

### Operations

These operations define behavior, independent of CLI syntax or wire encoding.

| Operation | Contract |
| --- | --- |
| List | Query verified inventory and filter by kind, caller and target before returning metadata. No writer acquisition. |
| Create | Runtime validates and normalizes the request. The Daemon joins a matching pending create or returns its receipt before charging quota. Serialize admission with maintenance, reserve once and revalidate the binding immediately before spawn. Return ID and epoch only when ready. |
| Lookup create | Query a caller-scoped request ID without starting anything. Return pending, ready with its original handle, confirmed failure or unknown. A missing or expired receipt is unknown. |
| Attach | Require exact terminal ID, epoch and access. Atomically acquire the writer and return an opaque `controllerId`, generation, lease duration and current screen revision with the snapshot. Missing, busy or stale targets fail without spawning. |
| Read / input / resize | Check the current attachment and access on every call. Bound frame size, apply ordered input once per sequence and allow only the current writer to resize. |
| Detach | Release only the matching attachment. Expire an abandoned writer after a short lease. Keep the PTY alive. |
| Stop | Require authorization, explicit intent, exact ID and epoch. Confirm exit or report stopping or unknown. Repeated calls cannot signal a replacement. Native cancellation remains on the managed path. |

Start with short typed Runtime calls and bounded screen snapshots for independent shells. Reuse Fleet Web's 80×26 view initially. Skip obsolete frames for slow readers. Avoid replaying raw control sequences. The lease governs the controller only. Loss of the last viewer never implies shell exit.

### Writer ownership

A pairing can have two tabs. Each view gets a distinct attachment when admitted. The Daemon binds the writer to the terminal ID, epoch, caller, `controllerId` and generation, independently of the HTTP connection or Runtime process. A second tab sees busy with a retry deadline. There is no implicit takeover or read-only spectator mode in the first release.

- Use a short lease on the Daemon's monotonic clock. Advertise its duration and renewal cadence. Only the current writer's validated foreground requests renew it. Stop polling when hidden. Listing terminals or receiving a stale callback cannot extend the lease.
- On entering the background, Host switch or close, attempt detach and stop renewals. If detach is lost, let the lease expire. A returning client can resume a still-valid attachment with its handle or explicitly reattach after release. It cannot evict a newer writer.
- Fence the previous generation before admitting a new one. Settle pending writes or mark delivery unknown. Reject stale input, resize and detach. Drop delayed frames at the client. Scope sequence numbers and input receipts to the attachment generation. See Orca's [attachment tokens][orca-attachments] and [input ledger][orca-input].

### Reconnect and uncertain outcomes

- Deduplicate creates within an epoch by Device grant, target and request ID. Compare the normalized arguments on reuse. For local requests use the local caller instead of a grant. Reject conflicting reuse. Count live, pending and unresolved independent shells against an initial profile limit of eight. Reserve separate capacity for managed agent panes.
- On a lost reply, look up the original create. Never resubmit it automatically after a miss, expired receipt or epoch change. Require explicit intent for a fresh create.
- On reconnect use attach-only and a [current snapshot][orca-replay]. Allow the same authorized caller to query a prior receipt by terminal, epoch, controller, generation and sequence without reacquiring that writer. Distinguish accepted, refused before write and delivery unknown. An acknowledgement cannot prove command success. Never replay uncertain input automatically.
- Distinguish starting, running, stopping, exited, unavailable and lost from attachment state. A Daemon crash or reboot can destroy all managed PTYs in that profile. A screen cannot restore a shell. Never infer a safe kill from PID reuse or timeout. Reconcile native ownership through Runtime before any explicit native resume.

## 5. Client-managed Hosts and direct access

### Host, workspace and Device

A **Host** is the target machine running a Server. Use a stable Host ID for display grouping. One Server may serve [multiple workspace endpoints][fleet-control]. A **workspace** is the project or folder exposed by an endpoint. A **Device** is a paired client instance as recognized by that target. No global Device identity is required.

Key a connection by verified Host ID, exact target origin and workspace scope. Bind each Device grant to that target and, for cross-origin access, the approved page origin. Two workspaces on one Host can share a Server and Daemon, but must never share a grant implicitly. Display the Host once with its workspaces beneath it. A name or URL alone cannot authorize a request.

### Client behavior

The UI selects a saved target and requests a view bound to it. All calls and subscriptions on that view retain the verified Host, workspace and Device grant. Never resolve a pending action against the currently selected tab. The client keeps credential references, cursors and attachment handles private. The UI receives display data, allowed actions, outcomes and a way to unsubscribe.

- **Conversations and Runs.** Bind each view to a resource kind and ID. Keep a draft local until the user sends it. Only drain an explicitly queued, never-submitted message under its original target, grant and destination. Retain its request ID. Query receipts for uncertain sends, including the first message. Never transfer a pending message to a linked Run.
- **Terminal work.** List shells, create explicitly or attach to an exact terminal. Keep the writer handle per view. Never send keys through the chat outbox. Closing a view cancels its reads and attempts detach. Require explicit confirmation for a user-initiated stop.
- **Recovery.** Coalesce foreground and network signals into one reconnect attempt per affected connection. Invalidate superseded callbacks, recheck identity and access, then resubscribe or reattach under §§3–4. Report busy, lost, unsupported and unknown outcomes to the UI. Never start a replacement session on reconnect.

### Connection, process and view state

| State | Authority | Meaning on disconnect |
| --- | --- | --- |
| Connection per target | Platform client | Connecting, online, offline or reconnecting. Mark cached data stale until the next verified snapshot. |
| Conversation and Turn | Runtime and Store | Retain committed items, pending inputs and linked Run IDs. Refresh the active attempt on reconnect. |
| PTY session | Terminal Daemon, reported through Runtime | Starting, running, stopping or exited. Show unavailable without evidence. Mark lost only after confirming loss of the original instance or session. |
| Attachment per view | Terminal Daemon | Detached, attaching, attached or busy. A disconnected view stops renewing. Its old lease may still be live. |

To reopen a view, save its target, workspace and resource kind with the Conversation ID, Run ID and optional participant, or terminal ID and epoch. A new draft has a local ID until the first receipt arrives. Verify the grant, refresh the inventory and reopen only the original resource. Respect a busy writer. Never persist controller tokens or raw keystrokes.

The UI owns drafts and reading position. The platform client reconciles pending requests. Runtime reads Conversation and Run history from Store and uses the provider for native context. The Daemon keeps bounded screens and scrollback in memory. A shell screen never becomes chat history.

### Pair one machine at a time

1. **Reachability.** Run `fleet serve --tailscale` on each machine. Reuse Fleet's [Tailscale integration][fleet-tailscale] and [local control path][fleet-control]. Allow the phone to reach each machine's private HTTPS endpoint through the tailnet using [private Serve](https://tailscale.com/docs/features/tailscale-serve). Keep loopback binding and the existing rejection of public Funnel. Single-host deployments retain their existing transport options.
2. **Authorize the page on each target.** Open A’s HTTPS page and tap the Host name or **Hosts** to open its picker. Separately start B and C with `fleet serve --tailscale --allow-page-origin https://a.example` using A’s actual origin. The repeatable flag defines the Server’s exact allowlist for this invocation. Without it, only same-origin access is available. This has no effect on durable grants or children. Opening the picker controls UI only. This keeps status-only pages usable without a separate setting.
3. **Add and pair.** Enter B’s canonical HTTPS origin in A’s page. On B run `fleet pair --page-origin https://a.example --allow read` for monitoring or choose the needed capabilities. Local control must verify that the running Server allows the exact origin before creating the invitation. Omission means same-origin only. Exchange directly with B. Repeat for C. Never share credentials between Hosts.
4. **Verify.** Read an authenticated descriptor containing stable Host ID, workspace scope and supported features, even for a status-only grant. Bind the saved entry to that identity and check it before enabling actions. After initial pairing and descriptor discovery, require `X-Fleet-Host` and `X-Fleet-Workspace` on cross-origin requests. The client also sends both on authenticated same-origin requests. Reject changes of origin, Host ID or scope until confirmed and paired afresh. Never send an old token to an edited address. See Orca's [instance identity][orca-instance].

Keep the existing Device pairing scope per Host, origin and workspace. Reconnecting reuses a valid pairing. Adding a different origin requires its own pairing.

### Browser state and request isolation

Replace [bookmark links][fleet-workbench] and the [global credential][fleet-app] with page-origin `localStorage` entries keyed by verified Host, target origin, workspace and grant. Keep controller handles in memory. Never import legacy credentials or route by label. Stored bearer credentials remain accessible to scripts from the page origin.

- **List.** Fetch authorized Conversation, Run and independent Terminal summaries directly from each target with bounded concurrency and independent timeouts. Group results by Host. Show offline, unpaired or unsupported separately from an empty list. Subscribe to detailed output only for the selected view.
- **Switch.** Show Host and workspace above the input. Bind the destination, credential, request ID and resource handle when the action starts. Detach the old writer, cancel obsolete reads and discard late responses by connection generation. Scope drafts, tabs, receipts and live terminal handles to their target. Never retry on a different Host.
- **Forget.** Close this client's views and delete its local credential and cached data. Explain that forgetting cannot revoke server access or stop a shell. The owner revokes on the affected machine. A different page origin, browser or cleared storage requires new pairings.

### Browser security boundary

**Trust the page explicitly.** Same-origin is the default, including for approval, terminal and autonomous work. To keep one-page multi-host control, P3 allows those capabilities across origins only when the owner of B explicitly names A's exact approved HTTPS page origin on that invitation and opts into each powerful capability (§1). Reject `--page-origin` unless it appears in the running target’s `--allow-page-origin` list. Enabling the picker alone grants no access. Reject mismatches before issuing or redeeming a code. Display that compromised code on A could act as the OS user on B. Use B's own page when that trust is inappropriate. Never export credentials to Host lists, URLs, logs or diagnostics.

The [original server][fleet-server] enforced same-origin requests. Cross-origin requests must satisfy both [Content Security Policy](https://www.w3.org/TR/CSP3/#directive-connect-src) and [CORS](https://fetch.spec.whatwg.org/#http-cors-protocol).

- **Page policy on A.** Keep scripts and application assets same-origin. On pages that support the Host picker, restrict `connect-src` to self and HTTPS under the owner’s specific tailnet DNS suffix. Never allow all of `*.ts.net`. Within that boundary the client contacts only user-added exact origins. Accept only HTTPS origins. Reject embedded credentials, non-root paths, queries, fragments and redirects. Never derive an endpoint from an agent response or terminal output.
- **Request policy on B.** Retain B's own Host header and workspace checks. Allow only explicitly configured HTTPS page origins for pairing, scoped reads and typed actions. Match the full origin. Reject wildcard, null and unapproved origins. Reject a missing Origin on cross-origin grants. Answer CORS preflight only for allowed paths, methods and headers. Use the matched origin for `Access-Control-Allow-Origin`, set `Vary: Origin` and expose `X-Fleet-Device` only when needed. Keep local administration private.
- **Every actual request.** Use the destination's bearer token, omit ambient cookies and recheck permissions before sending protected output. A preflight or tailnet connection supplies no application authority. Bind each cross-origin grant to the approved page origin.
- **Omitted origin.** If B starts without A on its allowlist, deny new requests from A and close any affected streams. This is a transport decision only. Do not change grant revision or expiry, cancel queued or running work, or signal a PTY. Already admitted inputs follow normal execution and grant checks. The writer lease may expire. Restore the exact flag and reuse the valid grant to reattach to the same terminal ID and epoch. No pairing or replay. If access must end permanently, revoke the Device.

### Web Push

P2 retains opt-in [Web Push][fleet-push] on the serving origin. At cutover discard old server subscriptions and clear the old browser subscription on first load. After pairing, offer fresh registration for a grant with `read` on that origin. Check status and visibility before each delivery. Stop on revocation. Keep notification payloads free of message bodies and credentials.

P3 keeps the [service worker registration][fleet-inbox] and application server key local to the page origin. A's page receives push only from A. Switching to B or C never replaces A's subscription or shares its endpoint. Use live updates for other targets while connected. For background push from B, open B's own page and opt in there. No relay or shared signing keys.

### Future iOS and Android apps

Follow Orca's [app-owned connection][orca-bridge] and [credential storage][orca-keychain] pattern. Start with Fleet's existing responsive Web views bundled in the app. Defer Orca's [separate mobile Web build][orca-mobile-build] and Host distribution. A native screen can later replace one view without changing session rules.

Use `mobile/src/transport/` for the app's connections, protected credentials and foreground signals. Reuse the portable policies in `shared/` and disable browser networking inside the bundled views. A bundled WebView calls the same scoped operations through a narrow bridge. Bind calls to a trusted view and its target, validate arguments and reject stale views, arbitrary URLs, raw RPC and token reads. Keep external pages off the bridge. On reload, remove the old subscriptions and attempt detach. Let the lease expire if detach fails. After app termination, recover from the Host with a valid grant. Assume no background connection survives.

Pair the app independently with each target. Never copy browser grants, impersonate a Web origin or relax browser checks. Specify and test native request authentication and revocation before enabling app access. App delivery and framework selection are outside P0–P4.

### PTY permissions

| Caller | Local shell | Shell created under grant G | Native agent pane |
| --- | --- | --- | --- |
| Local profile owner | Manage through Runtime | Inspect and explicitly stop through Runtime. No implicit writer takeover. | Existing native controls |
| Device with terminal grant G for this target | Hidden | List, attach, use, detach and stop | Existing authorized agent operations only |
| Any other Device or target | Hidden | Hidden | Existing authorized agent operations only |

These are API visibility rules. A [terminal grant](../../src/shared/protocol/actions.ts) permits commands with the Host user’s full OS privileges, including access outside a worktree. Grant it through `--allow terminal` or `--allow-all`. Fleet cannot enforce application-level isolation against arbitrary shell commands by the same OS user. Keep publication, decision and approval checks independent.

### Grant lifecycle

P2 replaced the [credential-only format][fleet-devices]. `devices/` owns a single versioned record set outside `orchestration.db`. Version 1 records the stable Device ID, Host, workspace, target origin, approved page origin, capabilities, optional Agent policy (§3), digest, issue and expiry times, revision and revocation status. The target-scoped Device ID is the grant ID. Keep credential revision, Daemon epoch and writer generation independent.

Restoring a work snapshot must leave revoked Devices blocked. The [Daemon](../../src/runtime/terminal/daemon/inventory.ts) checks live grants for Device-owned shells even while Runtime is offline. A revoked record tells the Daemon to stop those shells. A read failure alone cannot establish revocation. Local shells and managed panes have no Device grant.

The [Device registry](../../src/devices/registry.ts) lives in `~/.coding-fleet/fleet-devices.json`. Reader version 2 recognizes this location and the original `remote/grants.json`. The record format stays at version 1. At Server startup, validate the file under the original grant lock. Move it by atomic rename only while holding the Terminal election lock with no live Daemon. Otherwise continue using the original file for all readers and writers, including offline revocation. Refuse ambiguous profiles containing both files. This move preserves Host identity and every grant and requires no pairing reset.

For subsequent compatible grant format changes, migrate under the same repository lock and preserve grant identity, scope, revision, expiry and revocation evidence. Never widen a grant during conversion. The one-time P2 pairing exception is described in §8.

Server owns issuance and renewal. CLI listing and revocation use the same repository. Serialize all writes under a profile lock, reread current state and atomically persist each change. Replace a revoked credential with a durable marker containing its identity, revision and revocation time. Retain it until affected shells and queued work are reconciled and stale credentials have expired. A concurrent renewal cannot restore a revoked grant.

| Event | Credential and grant | Session effect |
| --- | --- | --- |
| First pairing | New Device ID and token | No access to another Device's shells. |
| Reconnect or Server restart | Reuse the valid grant unchanged | Reattach to the exact surviving PTY. |
| Page origin absent from this invocation | Refuse requests bound to that origin. Keep the grant unchanged. | Existing work and PTYs continue. Restore the origin to reconnect. |
| Explicit renewal before expiry | Require the current credential and owner approval for the same Device, target, origin and permissions. Atomically rotate the token and increment the revision. | Invalidate old requests and streams. Keep the children and reattach with the new credential. |
| Replacement | Issue a new Device ID and invalidate the previous grant | Stop only shells owned by the replaced grant. No inheritance. |
| Revocation or expiry | Deny new requests and close streams. Apply §3 to queued inputs. | Stop only the affected remote shells. Keep local PTYs, other grants and submitted agent work intact. |
| Loss of terminal permission | Deny terminal operations and invalidate affected attachments. | Stop only shells bound to that permission. Other authorized operations continue. |

Keep the 30-day validity period. Traffic does not extend it. Commit the decision before closing streams and requesting cleanup. On uncertain rotation, verify the outcome or recover with the owner. Never restore an old token.

### Offline grant enforcement

- **Server** authenticates the token and supplies verified target, grant ID and revision to Runtime. Never pass a bearer token into private IPC. Persist changes before notifying connected clients.
- **Runtime** rechecks the current scope, action and revision at execution. Bind a remote shell to its verified workspace and stable grant ID. A request uses its presented revision. The child survives renewal of the same grant. Local shells and managed panes have no remote grant binding.
- **Daemon** opens a read-only `devices/` reader in its own process. No callback to a running Runtime or Server is required. Given a scoped owner reference, the reader returns allowed, denied or unavailable with the applicable revision and deadline. Only Server applies the invocation’s page-origin allowlist. Daemon code receives no credential material. Read the versioned records directly without a second writable copy or authorization service.

Check before spawn, on protected operations, at expiry and periodically while detached. Read fresh evidence before enforcing an old deadline. Deny stale requests. On unavailable evidence block access and retry the check. Keep explicit revocation evidence until related shells are reconciled. Only confirmed denial triggers scoped termination. Bound and test the detection delay. Report denied access separately from verified exit. Already accepted commands and independently detached descendants may continue.

With Server down, `fleet pair devices` and `fleet pair revoke DEVICE_ID` still work. Use local control when available. For direct offline access, acquire the same serving lock used for startup, then use the Device registry. If the instance is starting or stopping, retry discovery. Never open a listener to revoke a lost phone. Report durable revocation separately from pending shell cleanup. An ordinary Server stop records no denial.

## 6. Shutdown and maintenance

### Stopping remote access

In the foreground press Ctrl+C. For a service unit, use its service manager. For a detached launch, `fleet pair devices` queries live local control for the launch mode and stop PID. Use the [supervisor][fleet-supervisor] PID for `--managed` and the Server PID for an unsupervised process. Verify the process identity before SIGTERM. Never suggest a cached PID or a managed child. Report offline or unknown when the target cannot be verified. A managed stop suppresses restart before signalling the child.

Refuse new requests, close listeners and streams, release this instance's temporary forwarding resources and exit. Do not stop Tailscale or touch unrelated routes. Repeated signals are harmless.

- Drop subscriptions and let abandoned leases expire. Never signal the Daemon, terminate a PTY, cancel a Turn or Run, revoke a grant or shut down Runtime.
- Admitted work can finish. On a lost reply reconcile by receipt (§§3–4). Restart with the original endpoint settings and revalidate identity and grants. Attach to surviving PTYs without pairing again.
- Tell the user that remote access closed and work continues. Use explicit terminal stop for one shell, agent cancellation for one attempt and Device revocation to remove authority. Apply §5 even during downtime.

### Maintenance boundaries

1. Server owns its [supervisor][fleet-supervisor] and Web assets. Negotiate features per target. Disable unsupported operations without redirecting them. A Server-only update leaves work running.
2. Replace [local shell counts][fleet-maintenance] with verified Runtime inventory. A compatible Runtime reconnects to the existing Daemon. For an incompatible or unknown change, fence new creates across builds and drain affected live, pending and unresolved PTYs before replacing their owner. Apply the same check to rollback. Release the fence on completion or cancellation. Never start a second Daemon or silently kill children. The grant format is part of this compatibility check. Before a writer changes the format, verify that all live readers, including a detached Daemon from an older build, understand the new version and revocation semantics. Block an incompatible writer until those readers drain and are replaced. An unexpected version means unavailable evidence. Deny access, surface the incompatibility and never overwrite the record or infer a revocation.
3. Runtime coordinates [Agent maintenance][fleet-updater] under §7. Ordinary shells and passive views cannot block it. For a combined update satisfy every affected component's checks.
4. The Store upgrades itself when it opens ([§8](#in-place-store-upgrades)). A Server restart never changes the schema. A build refuses a database newer than itself.

## 7. Native agent ownership and recovery

A [Session][fleet-glossary] belongs to a native CLI. A manually launched CLI remains a shell child. Preserve [observation][fleet-observe], [session streams][fleet-session], explicit fork and idle resume. Leave structured protocols and [full-screen attach via inherited stdio][fleet-stdio] unchanged. Follow Orca’s separation of [agent records][orca-session] and [leases][orca-lease] from PTY inventory.

### Native pane transport

Before P4, [TUI panes][fleet-panes] connected directly to a dedicated pane process. In P4 the TUI opens a bidirectional stream via `runtime/rpc/client.ts`. Runtime verifies the native reservation, then the terminal service attaches through private Daemon IPC. Stream ordered keys and resize requests downstream and bounded frames, status and exit evidence upstream. Keep controller handles private to Runtime. Never expose a Daemon socket to a UI.

A closed stream releases only the viewer. Keep the native writer and agent maintenance lock for the child's lifetime. Reconnect by exact reservation and epoch after Runtime restart. Respect an existing controller and never respawn from attach. Keep the remote shell snapshot path in §4. No local shell picker, new TUI tabs or second native terminal transport after cutover.

### Bind each managed pane to its own lifetime

Before P4, [reserve][fleet-attach] recorded the pane process PID, [attached][fleet-alive] checked that process and [pane discovery][fleet-panes] used the PID to locate the socket. A shared Daemon may still be alive after one worker exits. Conversely, Runtime can die while the worker continues. Neither PID proves that the pane is still attached.

Store `TerminalBinding { terminalId, daemonEpoch, reservationId }` in the versioned native attachment record after the P4 Store upgrade (§8). The stable `reservationId` identifies the native reservation for this attempt. Rotating the viewer’s `controllerId` cannot release it. Keep Run, participant, provider Session, checkout and writer token checks. Standalone CLIs retain checkout and tool identity. Forks never acquire the original writer.

1. **Reserve.** After initial admission, obtain the Daemon epoch outside the Run lock. Under the existing Run guard, revalidate the attempt and checkout, acquire the [native writer claim][fleet-writers] and persist the pending reservation ID and epoch before spawn. Use that ID for idempotent native launch and lookup across Runtime restarts.
2. **Launch.** The Daemon checks the supplied binding and acquires shared agent access before spawn. Runtime records the child PID and start evidence from the launch result or reconciliation query. Commit the exact binding only if reservation and attempt still match. The pending claim blocks other writers throughout this gap, even if Runtime dies. The Daemon never edits Run or writer records.
3. **Reconcile.** Before reconnect, resume, dispatch, recovery or a competing claim, resolve native bindings by reservation and epoch. Consult pending launches, live inventory and exit receipts. Repair a pending binding only from a verified matching launch. Replace PID-only checks for all managed panes. Missing evidence, unavailable IPC or a surviving child after Daemon loss blocks automatic resume. Never kill a PID read from disk.
4. **Release.** On verified exit, Runtime compares the attempt, reservation ID, binding and writer token. Make cleanup idempotent, including retry after a missed event or partially completed release. Preserve the existing checkout inspection and wake rules. A late exit from an earlier attempt cannot clear its successor. Missing exit evidence requires explicit recovery. Keep checkouts and claims intact while ownership is unresolved.

### Agent maintenance lock

Reuse the cross-build [agent access lock][fleet-lock]. Runtime keeps the existing shared protection for structured agent work. The Daemon acquires shared access before the first Fleet-managed agent PTY starts and holds it until the last such pending or live child settles. Keep protection continuous during handoff and Runtime retirement. Release on confirmed launch failure or exit. An idle Daemon or ordinary shell needs no agent lock. Detaching all views leaves a live agent protected.

Daemon death can release the process lock while a child survives. Under exclusive access, check unresolved launches and native claims again before updating or switching accounts. Keep the lock until completion. For managed panes without a Run, retain pending and child evidence in writer storage by launch identity without reserving a provider Session. Block maintenance if ownership remains unresolved.

## 8. Delivery and acceptance

Ship P0–P2 as one single-host workflow. Follow the source changes in §2 at each stage. P2.1 gates P3. P3 reuses each target's connection and recovery logic.

| Stage | Deliverable | Acceptance |
| --- | --- | --- |
| P0 | Terminal Daemon | One Daemon, two shells in the same directory, separate children and snapshots, isolated stop and bounded output. |
| P1 | Runtime integration | Complete P1.1–P1.3 in order. Land and test the upgrade path before any new schema is required. With Server disabled and zero Runs, retire Runtime and reattach to both shells. Verify startup election, admission and maintenance. Exercise Conversation handlers without a Run. |
| P2 | Fleet Server and Web on one Host | Upgrade a populated profile in place. Pair, open a fresh Conversation, send and recover its first reply. Use two shells with zero Runs. Verify automatic delegation for an authorized goal and independent cancellation. |
| P2.1 | Real-phone resilience checks | Pass the single-host scenarios below before enabling multi-host work. |
| P3 | Direct multi-host access | Pair one page independently to A, B and C over Tailscale. Switch targets in place. Block all inter-Host traffic and verify that the client still works. |
| P4 | Managed native panes | Upgrade attachment records in place. Use the same Daemon after passing ownership and maintenance tests. Preserve TUI behavior and structured provider I/O. |

### Implementation status

P0–P4 are implemented on `main`. The [dependency checks](../../tests/dependencies.test.ts) cover the §2 import rules, including access to Runtime through the [RPC client](../../src/runtime/rpc/client.ts). Fleet Mobile remains future work.

- **P0–P2 and P4.** Linux checks used real PTYs and offline agent fixtures to exercise independent shells, managed panes and reattachment after a Runtime restart. See the [Runtime guide](../design.md) and [phone access guide](../remote.md).
- **P2.1.** The owner confirmed the [single-Host check on a real phone](../remote.md#check-one-host-on-a-real-phone) before P3.
- **P3.** Chromium connected to three HTTPS origins on one Linux machine with inter-Host traffic blocked and a Tailscale CLI fixture. The [deployment check on three physical Hosts](../remote.md#check-a-three-host-deployment) over Tailscale remains open.

### In-place Store upgrades

**Upgrade the existing profile when the Store opens.** Keep the same `~/.coding-fleet/orchestration.db` and its durable work. Follow Orca's [orchestration database][orca-migrate]: one numbered step per schema version, every pending step in one transaction and the version written last. No new profile, export and import round trip or old binary for everyday access.

1. **Open.** The pinned [Store][fleet-store] accepts only schema v13. Keep that exact check for a current profile. For a known earlier version, run the pending steps before anything else reads or writes. Refuse a newer or unknown version without writing, as today. Any open by the new build upgrades first, including one that serves a remote request. Shell-only activity never opens the database.
2. **One transaction.** Under [BEGIN IMMEDIATE][fleet-tx], read `user_version` again, apply each pending step in order, validate the resulting schema and foreign keys, set `user_version` last and commit. On any failure roll back and leave the profile as it was. A second opener waits on the lock and finds the work done. No external calls, agent dispatch or wake-ups inside the transaction.
3. **Steps.** Keep one file per version beside the [schema][fleet-schema], as Orca [does][orca-migrate-step]. A step returns when the stored version already includes it. Prefer a nullable column, a new table or a new index, and check for presence before adding. Rebuild a table only when a constraint on existing columns must change. A fresh profile initializes directly at the latest schema.
4. **A running earlier build.** The version is checked when a connection opens, so a process of the previous build may still hold one. An additive step is safe beside it because that process leaves the new column NULL. Run a step that rebuilds a table only when no such process has the database open. Otherwise report what is still running and upgrade on the next open. No cross-build lock or drain.
5. **Lifetime.** The minimum supported source is the pinned v13 schema. Leave earlier profiles untouched and name the build that opens them. Each step states when it can be deleted. Raise the minimum and delete those steps together. Replace the fresh-profile note in the [README][fleet-readme] in the change that lands the first step.

Server, UI and Daemon never run a step. Use the next free version numbers at implementation time. The examples assume no intervening schema release.

| Stage | Upgrade | Existing data |
| --- | --- | --- |
| P1 | Add the open-time upgrade and its fixtures. No schema change. | A current profile opens as before. |
| P2 · v13 → v14 | Add nullable `remote_source` to [conversation_items][fleet-schema] with a JSON validity constraint for non-NULL entries. Store a versioned object with target identity, stable grant ID, admitted revision and scope. Persist it atomically with every remote input and its receipt, including linked work requests. | Existing rows remain NULL. Never infer a grant from the Owner, workspace or request ID. Retain queue order, Run links, attempts, native context, read positions and spent request keys. |
| P4 · v14 → v15 | Version the attachment payload in [leader metadata][fleet-leader-state] and [task data][fleet-task-state]. Advance the schema even if only JSON semantics change, so PID-only readers cannot write the new format. | Require legacy panes to finish and release their claims before cutover. Absent attachments remain absent. Block unresolved records for reconciliation with their owner. Never manufacture a terminal ID or epoch from a PID. New reservations use §7. |

NULL means no proof of remote origin. Pre-upgrade input retains its existing handling and stays outside Server-triggered recovery. Reject any new remote insert without provenance. Hold a malformed record or a scoped remote key missing provenance for investigation. Never promote it to local authority. Validate scope again against live grants, including for remote input that a restore brings back, before any explicit resume. Never persist credentials in this field. Restore keeps its [current rules][fleet-backups] and accepts snapshots of the current schema only. A snapshot cannot grant access or resurrect a PTY.

### One-time pairing cutover

P2 upgrades work in place. Only the old remote credentials require a fresh pairing because their records cannot prove the new scope. To retain the [previous Observe workflow][fleet-remote], use `fleet pair --qr --allow read`. A bare pairing now shows status only. Request `approval` explicitly if needed. Never accept old bearer tokens. Clear stale push registrations and quarantine unsent drafts for manual recovery. Keep durable work and unrelated settings. Ordinary Server restarts after cutover keep valid grants. Drain only the children whose owner is being replaced in P2 or P4. Remove superseded commands and launch paths with their replacements. No implicit adoption, fallback or parallel storage.

### P2.1 — single-host checks required before P3

Pair a real phone once. Send a first message in a new Conversation and open two shells with distinct directories and environment markers. Confirm zero Runs. Then give the agent a covered Workers objective and keep the resulting Run active. Record Conversation, attempt and Run IDs, terminal IDs, epochs and child PIDs. Keep the grant valid and the Daemon running unless a case says otherwise.

1. Lock the phone for 30 minutes, switch between Wi-Fi and cellular with Tailscale enabled, then test browser process eviction and cold reopen. Recover the selected target, session, draft and reading position after revalidation.
2. With active sessions, press Ctrl+C in the `fleet serve --tailscale` terminal. Verify the process exits and all Server listeners and streams close. From the Host verify that the same agent work and PTYs continue while access is unavailable. Run `fleet serve --tailscale` again and reattach without pairing. Repeat with a deliberate managed stop (verify no relaunch), a Server crash, an upgrade and an independent Runtime restart.
3. Race two tabs for one writer. Drop detach, delay an old resize and flood a sibling PTY. Verify exclusive control, bounded queues, responsive input on the other terminal and a current snapshot after reconnect.
4. Drop a create reply and an input acknowledgement, including during Server shutdown. Verify one child and at most one command execution. Show unknown delivery if no receipt confirms the result. Never resubmit to guess.
5. Renew a grant before expiry. Reject the old credential and keep its children past the old deadline. Separately persist revocation or replacement, interrupt cleanup and stop Server and Runtime. Verify Daemon enforcement while both are offline. Test natural expiry separately. Only affected shells may exit.
6. Kill the Daemon in a separate test. Report lost or unavailable sessions accurately. Do not substitute a new shell or restart an agent automatically.

### Additional verification

- **Server CLI** — verify offline help, user-only commands, verified supervisor PID, offline listing without stale PIDs, managed stop without restart, QR pairing and issuance with no listener restart. Reject retired commands, invalid flags, implicit high-risk grants and unapproved page origins before side effects. Test offline listing and revocation against simultaneous startup and renewal. No network listener may open for either operation.
- **Dependency boundaries** — check imports and re-exports. In the target layout, production modules outside `src/runtime/` access Runtime domains only through `src/runtime/rpc/client.ts`. Track remaining callers through the staged cutover and reject new bypasses. Fail on public access to private IPC, Server execution or Run storage, domain imports of RPC handlers or schedulers, Orchestration callbacks into Conversations, and Daemon imports of Server, orchestration or the work database. Keep portable modules free of platform imports. Verify a missed post-commit wake recovers without duplicating a result.
- **Platform clients (P2)** — exercise portable policies without a DOM using a fake clock and transport. Run [Web regressions][fleet-web-tests] against browser wiring. Race foreground signals with a stale stream. Verify one active subscription per view, no duplicate chat submission, no replayed keys and no stop on disposal.
- **Future app acceptance** — repeat the single-host checks with WebView reload and app termination. Reject calls from an old view or another origin. Verify that the page receives no token, only one reconnect loop runs per target and the original PTY survives.
- **Daemon and Runtime** — extend `tests/terminal.test.ts` and `tests/runtime.test.ts`. Race startup, idle exit and maintenance from two builds. Drop create and input replies. Test expired receipts, incompatible peers, PID reuse and loss of the Daemon. Assert no duplicate launch, replay or guessed kill. Flood one PTY, stall a reader and fail a parser. Verify isolation of sibling input, screens, cwd, environment and limits.
- **Server and grants** — confirm that old tokens fail at P2, fresh pairings survive restart, and stop never cancels work. Block a new grant writer against an incompatible live reader. Simulate unreadable evidence and distinguish renewed, expired and revoked records after recovery. Verify cleanup and rollback.
- **Store upgrades** — extend [SQLite tests][fleet-sqlite-tests] with an actual v13 profile holding committed WAL data. Open it with the new build and compare it with a fresh profile: layout, IDs, messages, images, claims, Runs, receipts, Automations and cursors. Exercise v13 → P2 → P4 and both steps in one open. Start two openers together and expect one upgrade. Refuse a newer version and a version number patched onto the wrong schema without writing.
- **Failure recovery** — fail a step, interrupt before and after commit and fill the disk. Verify the profile is the complete source or the complete target and that a retry converges without duplicate work. Hold a table rebuild while a process of the previous build has the database open. Test an unresolved pane blocking P4, NULL provenance and an expired grant. Keep the existing no-write test for unsupported WAL profiles. No implicit execution or credential restoration.
- **Managed panes** — race reserve, spawn and bind with Runtime exit. Interrupt the TUI stream while resizing and verify attach-only recovery with one writer. Lose or delay an exit past a new attempt. Confirm exact cleanup and checkout retention. Block competing launches and maintenance after Daemon death with an unresolved child.
- **Remote Conversations** — extend [Runtime coverage][fleet-conv-tests] and `tests/conversations.test.ts`. Lose a first receipt and race duplicate sends. Verify one input and zero Runs. Reject changed content. Reuse the same client ID across two grants without collision and across renewal without duplication. Race local and remote sends. Link two Runs, lose the delegation response and reject stale stops.
- **Agent autonomy** — compare TUI and trusted phone on the same goal and policy. Require zero extra remote confirmations for an in-scope edit, test, repair and delegated review. Race distinct proposals and retry the same input after a crash. At most one automatic Run may result. Verify many Tasks inside it. An ambiguous destination asks once. Present one native prompt to both views and accept one answer. Keep shell and publication permissions independent.
- **Remote authority** — under `--allow read,chat,create,decision,stop`, send a message that raises a tool prompt. Verify the same Device cannot answer it or inherit auto-approval. With `approval`, accept one answer and reject reuse. Verify that `--allow-all` shows the full account warning before the code, grants all capabilities and preserves the Host policy. Race revocation with claim, submission and a prompt. Ensure no unauthorized launch or cancellation of submitted work.
- **Read-only access** — hide private content by default. With `read`, follow a TUI Conversation and saved Run directly and by link. Deny write operations and verify no read-cursor movement or Agent wake. With `chat`, continue the same Conversation. Isolate workspaces.
- **Remote recovery** — crash after commit before wake and recover once without viewers. Mix local and remote inputs in both orders. Stop at the first local item even after a successful remote claim. Local-only startup executes nothing. Hold uncertain attempts. An idle tab must never launch Runtime or activate timers. Detect a later Runtime and resume from the cursor.
- **Web Push** — opt in again at cutover. While viewing B from A, retain A's key and subscription. Verify no push from B via A. Suppress delivery after revocation and retry passive result delivery without another execution.
- **Independent shells** — with only terminal access and no agent login, list, create, attach and stop two shells. The [orchestration database][fleet-store] stays absent on a fresh profile. A first chat afterwards works normally. Confirm the terminal API cannot target a native pane and chat access cannot open a shell.
- **Multi-host browser** — use three HTTPS origins. Test absent, repeated and removed `--allow-page-origin` values. Restart B without A's flag while a shell and accepted input exist. Assert denied access, unchanged grant and child PID, no lost or duplicate work, and attach-only recovery after restoring A. Repeat with an intervening revocation and require denial. Reject an unlisted `--page-origin` before invitation creation even when the picker is enabled. Test allowed and denied preflight, actual requests, pairing, event streams and expiry. Reject an untrusted page, wrong Host header, changed identity and redirect. With colliding Device, Conversation, Run and terminal IDs, prove that credentials, drafts, receipts and keystrokes for B never reach C.
- **End to end** — load the page on A. With no A-to-B, A-to-C or B-to-C connectivity, create two shells on B alongside an agent. Switch to C with a colliding terminal label and delay B’s response. Verify input, output and drafts remain scoped. Disconnect B, keep using C, reconnect B and verify the original children. Revoke B and confirm A and C are unaffected. Take A offline and exercise C from the loaded page. Check reload behavior separately.

Follow the project checks for each implementation change. Compare the [pre-cutover design][fleet-design] and [previous CLI guide][fleet-remote] with the [implementation status](#implementation-status).

[fleet-remote]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/docs/remote.md
[fleet-design]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/docs/design.md
[fleet-agents]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/AGENTS.md
[fleet-devices]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/src/remote/devices.ts
[fleet-control]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/src/remote/control.ts
[fleet-server]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/src/remote/server.ts
[fleet-actions]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/src/remote/access.ts
[fleet-host]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/src/remote/host.ts
[fleet-shell]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/src/remote/terminal.ts
[fleet-pane]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/src/terminal/host.ts
[fleet-pty]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/src/terminal/pty.ts
[fleet-observe]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/src/runtime/rpc/methods/runs/observe.ts
[fleet-remote-rpc]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/src/runtime/rpc/methods/runs/remote.ts
[fleet-session]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/src/runtime/rpc/methods/sessions.ts
[orca-mobile-host]: https://github.com/stablyai/orca/blob/39a8d5f68bf96c2d2750f9c3ec8975aa052a6f20/mobile/src/host-catalog/host-profile.ts
[orca-mobile-store]: https://github.com/stablyai/orca/blob/39a8d5f68bf96c2d2750f9c3ec8975aa052a6f20/mobile/src/host-catalog/host-store.ts
[orca-instance]: https://github.com/stablyai/orca/blob/39a8d5f68bf96c2d2750f9c3ec8975aa052a6f20/src/main/runtime/host-instance-identity.ts
[orca-session]: https://github.com/stablyai/orca/blob/39a8d5f68bf96c2d2750f9c3ec8975aa052a6f20/src/main/runtime/agent-session/records/agent-session-record-store.ts
[orca-lease]: https://github.com/stablyai/orca/blob/39a8d5f68bf96c2d2750f9c3ec8975aa052a6f20/src/main/runtime/agent-session/records/agent-session-record-leases.ts
[orca-replay]: https://github.com/stablyai/orca/blob/39a8d5f68bf96c2d2750f9c3ec8975aa052a6f20/src/main/runtime/rpc/methods/terminal/terminal-subscribe-binary-resume.ts
[orca-input]: https://github.com/stablyai/orca/blob/39a8d5f68bf96c2d2750f9c3ec8975aa052a6f20/src/main/runtime/rpc/methods/terminal/terminal-input-sequence-ledger.ts
[omt-holder]: https://github.com/oh-my-term/oh-my-term/blob/1efdde4e4b0a66b203c2b9cade8682a88e4c48cd/docs/guides/omtc-holder.md
[omt-pool]: https://github.com/oh-my-term/oh-my-term/blob/1efdde4e4b0a66b203c2b9cade8682a88e4c48cd/crates/omtn-desktop/src/device_pool.rs
[fleet-workbench]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/src/remote/web/workbench.js
[fleet-maintenance]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/src/remote/maintenance.ts
[fleet-supervisor]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/src/remote/supervisor.ts
[fleet-jobs]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/src/runtime/rpc/methods/jobs.ts
[fleet-router]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/src/runtime/rpc/methods/routing.ts
[fleet-rpc]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/src/runtime/rpc/protocol.ts
[fleet-runtime]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/src/runtime/server.ts
[fleet-endpoint]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/src/runtime/rpc/endpoint.ts
[fleet-start]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/src/runtime/jobs/scheduler.ts
[fleet-store]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/src/store/db/orchestration-connection.ts
[fleet-glossary]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/docs/glossary.md
[orca-pty]: https://github.com/stablyai/orca/blob/39a8d5f68bf96c2d2750f9c3ec8975aa052a6f20/src/main/runtime/terminal/lifecycle/pty-registry-part.ts
[orca-launch]: https://github.com/stablyai/orca/blob/39a8d5f68bf96c2d2750f9c3ec8975aa052a6f20/src/main/runtime/rpc/methods/terminal/terminal-lifecycle-methods.ts
[orca-list]: https://github.com/stablyai/orca/blob/39a8d5f68bf96c2d2750f9c3ec8975aa052a6f20/src/main/runtime/rpc/methods/terminal/terminal-query-methods.ts
[orca-daemon]: https://github.com/stablyai/orca/blob/39a8d5f68bf96c2d2750f9c3ec8975aa052a6f20/src/main/daemon/terminal-host/terminal-host.ts
[orca-supervision]: https://github.com/stablyai/orca/blob/39a8d5f68bf96c2d2750f9c3ec8975aa052a6f20/src/main/orcad/daemon/orcad-daemon-supervision.ts
[fleet-hold]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/src/runtime/jobs/hold.ts
[orca-create-attach]: https://github.com/stablyai/orca/blob/39a8d5f68bf96c2d2750f9c3ec8975aa052a6f20/src/main/daemon/terminal-host/terminal-host-session-create.ts
[orca-attachments]: https://github.com/stablyai/orca/blob/39a8d5f68bf96c2d2750f9c3ec8975aa052a6f20/src/main/daemon/server/daemon-session-attachments.ts
[fleet-attach]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/src/orchestration/attach.ts
[fleet-writers]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/src/orchestration/session.ts
[fleet-alive]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/src/agents/agents.ts
[fleet-panes]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/src/tui/panes.ts
[fleet-lock]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/src/runtime/agent-access.ts
[fleet-updater]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/src/remote/agents.ts
[fleet-stdio]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/src/runtime/rpc/session.ts
[fleet-env]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/src/agents/stream.ts
[orca-web]: https://github.com/stablyai/orca/blob/39a8d5f68bf96c2d2750f9c3ec8975aa052a6f20/src/renderer/src/web/preload-api/runtime/web-runtime-environments-api.ts
[orca-multi]: https://github.com/stablyai/orca/blob/39a8d5f68bf96c2d2750f9c3ec8975aa052a6f20/mobile/src/transport/connection/use-all-host-clients.ts
[fleet-tailscale]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/src/remote/tailscale.ts
[fleet-app]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/src/remote/web/app.js
[omt-devices]: https://github.com/oh-my-term/oh-my-term/blob/1efdde4e4b0a66b203c2b9cade8682a88e4c48cd/web/src/js/sessions.js
[omt-direct]: https://github.com/oh-my-term/oh-my-term/blob/1efdde4e4b0a66b203c2b9cade8682a88e4c48cd/docs/deploy-omtc.md
[fleet-inbox]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/src/remote/web/inbox.js
[fleet-web-tests]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/tests/remote-web.test.ts
[orca-bridge]: https://github.com/stablyai/orca/blob/39a8d5f68bf96c2d2750f9c3ec8975aa052a6f20/mobile/src/transport/connection/client-context.web.tsx
[orca-keychain]: https://github.com/stablyai/orca/blob/39a8d5f68bf96c2d2750f9c3ec8975aa052a6f20/mobile/src/host-credentials/pairing-keychain.ts
[orca-mobile-build]: https://github.com/stablyai/orca/blob/39a8d5f68bf96c2d2750f9c3ec8975aa052a6f20/config/scripts/build/mobile-web-app/build-mobile-web-app-bundle.mjs
[fleet-cli]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/src/cli/help.ts
[fleet-cli-main]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/src/cli/main.ts
[orca-cli-serve]: https://github.com/stablyai/orca/blob/39a8d5f68bf96c2d2750f9c3ec8975aa052a6f20/src/cli/specs/serve.ts
[orca-cli-pair]: https://github.com/stablyai/orca/blob/39a8d5f68bf96c2d2750f9c3ec8975aa052a6f20/src/cli/specs/pair.ts
[fleet-conv-args]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/src/runtime/rpc/arguments.ts
[fleet-conv-method]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/src/runtime/rpc/methods/conversation.ts
[fleet-conv-store]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/src/store/db/conversations.ts
[fleet-conv-rfc]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/docs/rfcs/0002-conversations.md
[fleet-conv-tests]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/tests/conversation-runtime.test.ts
[fleet-code]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/src/orchestration/remote-code.ts
[orca-web-client]: https://github.com/stablyai/orca/blob/39a8d5f68bf96c2d2750f9c3ec8975aa052a6f20/src/renderer/src/web/runtime/client/web-runtime-client.ts
[orca-mobile-client]: https://github.com/stablyai/orca/blob/39a8d5f68bf96c2d2750f9c3ec8975aa052a6f20/mobile/src/transport/rpc/direct-rpc-client.ts
[orca-contract]: https://github.com/stablyai/orca/blob/39a8d5f68bf96c2d2750f9c3ec8975aa052a6f20/src/shared/rpc-contract/rpc-typed-call.ts
[orca-env]: https://github.com/stablyai/orca/blob/39a8d5f68bf96c2d2750f9c3ec8975aa052a6f20/src/main/runtime/environments/connections/runtime-environment-request-connections.ts
[fleet-projects]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/src/remote/projects.ts
[fleet-leader]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/src/orchestration/leader.ts
[fleet-schema]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/src/store/db/schema/create-conversation-tables-sql.ts
[fleet-reports]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/src/store/db/automation-reports.ts
[fleet-timers]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/src/runtime/jobs/automations.ts
[fleet-run-store]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/src/store/db/runs/run-store.ts
[fleet-conv-host]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/src/orchestration/conversation.ts
[fleet-conv-client]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/src/runtime/rpc/conversation.ts
[fleet-push]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/src/remote/push.ts
[fleet-ipc-client]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/src/runtime/rpc/client.ts
[fleet-leader-state]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/src/store/db/runs/leader-attempts.ts
[fleet-task-state]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/src/store/db/tasks/task-store.ts
[fleet-backups]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/src/store/db/backups.ts
[fleet-tx]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/src/store/db/lifecycle-transition.ts
[fleet-sqlite-tests]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/tests/sqlite.test.ts
[fleet-readme]: https://github.com/gtchaos/coding-fleet/blob/fe93e0c4365b4b70aa4865dc3798ce0f1a4b0424/README.md
[orca-migrate]: https://github.com/stablyai/orca/blob/39a8d5f68bf96c2d2750f9c3ec8975aa052a6f20/src/main/runtime/orchestration/db/schema/migrate.ts
[orca-migrate-step]: https://github.com/stablyai/orca/blob/39a8d5f68bf96c2d2750f9c3ec8975aa052a6f20/src/main/runtime/orchestration/db/schema/migrate-v56.ts
