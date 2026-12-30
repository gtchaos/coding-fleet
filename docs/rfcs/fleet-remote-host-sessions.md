# RFC — Fleet Server, remote Conversations and independent PTY sessions

**Proposed · 2026-12-30 · Design only**

## 1. Decision

A workspace exposes three views in **Fleet Web** and, later, **Fleet Mobile**. Open a **Conversation** to talk to an agent, a **Run** to manage delegated work, or a **Terminal** to use a shell. The first and third work with zero Runs.

**Fleet Server** serves the Web UI and controls remote access to one Host. **Fleet Runtime** owns the work, including its Terminal Daemon. Each UI connects directly to the Server. The local TUI uses Runtime directly. A client is code inside a UI. There is no separate client product or installation.

**Stopping remote access leaves work running.** Pressing Ctrl+C in the `fleet serve` terminal closes the Server’s listeners, disconnects clients and exits the Server. It never cancels an agent, terminates a PTY, clears a pairing or stops Runtime or the Terminal Daemon. Grant expiry and revocation remain independent of Server availability (§5–6).

**Make one Host reliable first.** Pair the phone directly with a development machine. Open a shell alongside a running agent. After sleep, a network change or a Server restart, the user should return to the same live shell without pairing again while the grant is valid.

Multi-host support repeats that workflow in one trusted page. Pair with each additional machine separately. Switching from AWS to the office machine and back changes the selected connection without reloading the page.

The phone must reach Fleet Server on every selected Host. Tailscale chooses the network path. Hosts need no connections to one another.

**PTY management belongs to Fleet core.** Runtime starts one detached Terminal Daemon per user profile on demand. Each managed shell or embedded agent has a separate PTY and child. Closing a view releases its input control. The Daemon can keep eligible sessions alive across Server and Runtime restarts. Runtime can manage independent shells with Fleet Server disabled, without a Run or agent login.

**Local interaction stays unchanged.** Ghostty and iTerm2 own ordinary local terminals. Fleet keeps its existing native agent panes. Only Fleet Web adds a multi-shell interface. No new local terminal picker, tabs, splits or shell-management commands.

### Fleet Server commands

Follow Orca's [serve][orca-cli-serve] and [pair][orca-cli-pair] commands. Run `fleet serve --tailscale` on the target Host for phone access. From a second terminal on that Host, use `fleet pair --qr` for observation. To start and continue ordinary chats and open shells, explicitly grant `fleet pair --qr --allow chat,create,terminal` only to a Device trusted with the full OS account (§5).

| Command | Purpose |
| --- | --- |
| `fleet serve` | Start Fleet Server in the foreground with a loopback listener. |
| `fleet serve --tailscale` | Start with private HTTPS through Tailscale Serve. Keep the listener on loopback. |
| `fleet pair` | Request a single-use pairing code from the running Server. Terminal access requires an explicit grant. |
| `fleet pair --qr` | Display the invitation as a QR code for a configured HTTPS origin. |
| `fleet pair devices` | List paired Devices on this Host. |
| `fleet pair revoke DEVICE_ID` | Revoke the selected Device on this Host (§5). |
| Ctrl+C in the serving terminal | Stop remote access only (§6). |

`fleet serve --help` and `fleet pair --help` work offline without side effects. Pairing commands use the [local control path][fleet-control]. If the Server is unavailable, report how to start it. Never start or restart it implicitly. Issuing an invitation leaves existing sessions and connections intact. Bare `fleet` opens the interactive TUI. `fleet stop TASK` targets a managed attempt.

**Breaking CLI change in P2.** Remove the entire `fleet remote` group. Reject `fleet gateway`, `fleet server` and obsolete forms such as `fleet serve start` and `fleet serve stop`. No aliases, translation or transition period. Validate the full invocation before binding a port or issuing an invitation. Update the [command definitions][fleet-cli], [user-only checks][fleet-cli-main], managed launches, generated instructions, help, docs and tests together. Preserve settings and valid Device grants.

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
    C -->|Explicit delegation| R
    C --> Agent["Agent session ownership"]
    R --> Agent
    RPC -->|Independent shell| T["Terminal operations"]
    Agent -->|Managed pane only| T
    T -->|Private IPC| D["Terminal Daemon · detached process"]
  end
```

The box shows responsibility. Runtime starts its Daemon on demand and can exit without it. Structured agent I/O bypasses the PTY path. Only Runtime accesses the Daemon socket. Server, TUI and CLI may import the private RPC client, never the handler implementations.

### Target source layout

```text
src/
  cli/                     # serve.ts, pair.ts and command dispatch
  tui/                     # local views and keystrokes
  web/                     # browser assets, views and web/client/
  server/                  # HTTP, pairing, Device grants, Tailscale, supervision
  runtime/
    runtime.ts             # profile process entry and composition
    rpc/                   # client.ts, private IPC, admission and handlers
    jobs/                  # background execution and wake-ups
    conversations/         # messages, turns, history and Run links
    agent-session/         # native bindings, single writer and recovery
    orchestration/         # Run, Task, Dispatch, Worker, Attempt and mailbox
    terminal/              # service.ts and private Daemon client.ts
      daemon/              # entry, inventory, attachments, pty.ts and screen.ts
  agents/                  # native CLI adapters and ACP
  governance/              # checks, approvals and delivery gates
  integrations/            # external systems
  store/                   # durable records and transactions
  shared/                  # rpc-contract/, connection/, pairing/, terminal/
mobile/                    # future app shell and platform transport
```

Name by responsibility. `server/` is the network boundary. `runtime/rpc/` is private to the Host. `web/client/` connects a page to Fleet Server. `runtime/terminal/client.ts` connects Runtime to the local Daemon. Reserve **Host** for the target machine and **Session** for native agent context unless qualified as **PTY session**. An **attachment** is temporary view control.

### Dependency rules

| Caller | Allowed dependencies and responsibilities |
| --- | --- |
| Web and Mobile | Use the public Server contract and platform networking, storage and lifecycle hooks. Never import Server, Runtime, Store or a Node-only module. |
| CLI and TUI | Use `runtime/rpc/client.ts` for work per [project conventions][fleet-agents]. Only Server startup and local pairing administration need the Server control path. |
| Server | Serve built Web assets, authenticate, validate the public allowlist and call Runtime RPC. Only Server writes Device grants via Store. No direct agent, Run database or PTY execution. |
| Runtime | Recheck scope, grant revision, resource and attempt before acting. Call domain handlers, Store, Governance and agent adapters. No Server, HTTP or UI imports. |
| Terminal Daemon | Own children, screens, limits, leases and receipts. Consume the narrow lifetime check in §5. No network listener, Device credentials, Run mutations or orchestration imports. |
| Agent adapters | Translate native CLI or ACP I/O. Runtime owns Session claims, routing and retries. |
| Store and Governance | Store owns persistence and atomicity. Governance evaluates delivery rules. Neither calls UI, Server or Runtime handlers. |
| Shared | Reuse portable wire types, validation and pure policies across actual consumers. No I/O, global state, platform dependencies or imports back into callers. |

**Break the reverse imports.** Today [RPC arguments][fleet-conv-args], [remote Run admission][fleet-remote-rpc] and [repository operations][fleet-code] import the remote layer. Move shared action shapes and validation to `shared/rpc-contract/`. Keep private IPC fields local. Put grant persistence behind Store and inject a read-only policy check into Runtime and its Daemon. Never forward a browser payload to arbitrary local RPC.

Move code when its owner changes. Extract the relevant parts of `orchestration/session.ts` and `attach.ts` into `runtime/agent-session/`, move Conversation logic to `runtime/conversations/`, and keep managed work in `runtime/orchestration/`. Move `remote/web/` to `web/` and the network entry to `server/`. Remove superseded paths at cutover. No parallel implementations, forwarding modules, empty packages or public SDK.

## 3. Implementation and remote Conversations

The references pin the comparison to Fleet [9acec2d](https://github.com/gtchaos/coding-fleet/commit/9acec2de6b3d4322032ef90948cb4ac82a11f22a), Orca [39a8d5f](https://github.com/stablyai/orca/commit/39a8d5f68bf96c2d2750f9c3ec8975aa052a6f20) and Oh My Term [1efdde4](https://github.com/oh-my-term/oh-my-term/commit/1efdde4e4b0a66b203c2b9cade8682a88e4c48cd). The paths in §2 and the public operations below are proposals.

Orca separates [Web networking][orca-web-client], [mobile transport][orca-mobile-client], [desktop connections][orca-env] and [RPC types][orca-contract]. Adopt platform-specific connections and shared contracts. Fleet has no Electron main or renderer boundary to reproduce. Keep the Host list on the device and omit relay, delegated authorization and a second execution Host.

| Reference | What Fleet adopts |
| --- | --- |
| Oh My Term [direct setup][omt-direct], [device selection][omt-devices] and [connection pool][omt-pool] | Select a device in the client and isolate callbacks by connection generation. Fleet uses browser HTTPS and Tailscale. |
| Oh My Term [holder][omt-holder] | Separate transport from live PTY ownership. Keep agent orchestration in Fleet Runtime. |
| Orca [mobile profiles][orca-mobile-host], [credential storage][orca-mobile-store] and [multiple clients][orca-multi] | Keep one client context per saved target. The multi-host browser design is Fleet's proposal. Orca's [browser API][orca-web] retains one directly paired server. |
| Orca [terminal creation][orca-launch], [listing][orca-list], [PTY registry][orca-pty] and [TerminalHost][orca-daemon] | Runtime presents authorized views from a shared persistent process. [Attach-only][orca-create-attach] never creates a missing PTY. [Runtime shutdown][orca-supervision] releases the IPC connection without killing the PTY. |
| Fleet [native panes][fleet-jobs] use a [detached host][fleet-pane] per pane. [Current actions][fleet-host] own [one shell per Device][fleet-shell] with a five-minute timeout. | Reuse the [PTY binding][fleet-pty] and screen parser. Move independent shells first and migrate native panes after ownership checks pass. |

**Cut the shutdown dependency.** Today [closing the HTTP listener][fleet-server] calls [the shell cleanup path][fleet-host], which [stops all its children][fleet-shell]. Remove that link when Runtime takes ownership. A Server disconnect only disposes its views. See §6 for the process boundary.

### Reuse Fleet Web

Keep the existing JavaScript UI and serve its built assets from Fleet Server. Move browser fetch, event streams, storage and visibility handling to `web/client/`. Put public request and reply types in `shared/rpc-contract/`, pure reconnect and receipt decisions in `shared/connection/`, invitation parsing in `shared/pairing/` and frame and sequence rules in `shared/terminal/`. Keep the PTY binding and screen parser inside Runtime. No new framework or package split.

| Existing code | Keep in the Web UI | Browser client and shared logic |
| --- | --- | --- |
| [app.js][fleet-app] | Pairing form, navigation, conversation rendering and reading position | Pairing exchange, event stream, reconnect backoff, history requests, actions and receipt lookup |
| [inbox.js][fleet-inbox] | Draft editing, send consent and delivery indicators | Scope pending requests to the original grant, reuse the existing claim and withdrawal checks and reconcile uncertain delivery |
| [workbench.js][fleet-workbench] | Host picker, shell screen, shortcut keys and stop confirmation | Resolve saved targets, manage terminal attachments, polling, input sequencing and lease renewal per §4 |

### Remote Conversations

[Local Conversations][fleet-conv-rfc] already support ordinary chat without a Run. The current [remote chat action][fleet-actions] requires a Run ID and [remote history][fleet-server] follows a Run. Expose the existing [Conversation handlers][fleet-conv-method] and [Store transactions][fleet-conv-store] through a narrow public contract. Use the same contract on Web and Mobile.

**Chat** is the interaction. A **Conversation** is its durable history and input queue. A **Turn** is one attempt to answer. The native **Session** supplies provider context. A Conversation can link to zero or many Runs. Each Run owns its leader, Tasks, Dispatches and approvals. An independent PTY has no Conversation or Run parent.

| Public resource in one workspace | Behavior and authority |
| --- | --- |
| `GET /conversations` | List only conversations visible to this grant. Return stable IDs, summaries, unread state and allowed actions. Opening New Chat creates a local draft only. |
| `POST /conversations` | Require `chat` and `create`. Send the first message with a request ID and an allowed agent choice. Runtime binds the route and storage, creates the Conversation and queues its input atomically. |
| `POST /conversations/{id}/messages` | Require `chat`. Validate the exact Conversation and its saved binding. Queue on the same writer as the TUI. A busy turn can finish before the next input runs. |
| `GET /conversations/receipts/{requestId}` | Look up the original send under its grant, even before the phone knows the Conversation ID. Return the accepted Conversation and input IDs, or an unknown outcome. Never enqueue. |
| `GET /conversations/{id}/history` and `GET /conversations/{id}/events` | Authorize observation. Page durable items by cursor and stream the active attempt. Only an explicit mark-read with `chat` advances the owner cursor. Scrolling position stays local. |
| `POST /conversations/{id}/stop` | Require `stop` and the exact active attempt. Report requested, stale or already finished. Never stop a successor, a linked Run or a shell. |
| `/runs/{id}` | Follow an authorized work link to its own history and addressed actions. Require the exact participant and attempt where applicable. Check decision, approval and cancellation permissions separately. |
| `/terminals` | Independent shell operations only (§4). No chat or Run routing. |

**Admission.** Derive the local owner, workspace, allowed vendors, storage and launch environment on the Host. A Device is an authorization scope, never a new Conversation owner. Authorize the resource before returning summaries, items, attachments, receipts or links. Deny access outside the grant even when IDs are known. Do not widen existing grants. Reject private RPC fields and arbitrary paths. Recheck a stale or changed binding before accepting input and fail if it cannot be verified.

**Delivery.** Scope the durable request key to the verified workspace and stable Device grant under the existing owner. Reuse the input record as the receipt. Compare operation, recipient, content, options and attachment digests on retry. Return the original IDs for an identical request and reject conflicts. Acceptance means the Host queued the input. Show the reply only when the Turn produces it. A lost reply triggers lookup, never a blind resend. Keep uncertain provider attempts held for explicit recovery.

**Observe and reconnect.** The local stream can start a chat host and wake queued work. Provide a passive subscription for remote reads. Listening, reconnecting and closing a view must never launch, resume or cancel an agent. Subscribe and buffer, refresh committed items and the active Turn, then merge by item ID and attempt. Discard stale deltas after settlement or a connection change. Refresh history on a gap. A provisional stream never becomes a second stored transcript.

**Delegation.** Ordinary sends never synthesize a Run. Require `chat` and `create` plus the existing project and vendor checks to start work from an authorized objective. A follow-up needs `chat` and access to the linked Run. Reuse Runtime's start-work and follow-up checks, link the resulting Run by ID and return its summary to the Conversation. Target one explicit link. Never select the newest Run implicitly or forward the chat Session to a leader. Keep review and publication gates on the Run.

### Runtime integration

1. Route workspace Conversation and independent terminal operations in the [RPC contract][fleet-rpc] and [router][fleet-router] before Run selection. Keep native pane ownership under [interactive attach checks][fleet-attach]. A standalone shell never opens the orchestration database, discovers agents, locks a Run, dispatches work, resumes a provider or wakes a leader. Reject agent-role callers for user shells.
2. Preserve [Runtime][fleet-runtime] idle checks and existing job holds. The [scheduler][fleet-start] takes a [hold][fleet-hold] until child exit. For Daemon startup release it on verified readiness, failure or bounded handoff to recovery. A PTY alone never pins Runtime. Standalone shells skip agent access acquisition.
3. Share one handler for local and remote shell operations. Trust the existing same-user local boundary. Derive remote identity from the local Server and repeat admission at execution as in [remote Run admission][fleet-remote-rpc]. A browser can select an authorized workspace and send terminal input. Reject caller-supplied launch commands, arbitrary paths, environment, socket addresses, native handles and claims of local authority.
4. Supply per-launch argv, cwd, dimensions and environment. Recheck checkout identity and native role, attempt and reservation at launch. Never mutate process-wide state. The current [cleanEnv][fleet-env] strips turn markers only. Build shell environments from explicit host policy to avoid inheriting another session’s credentials or hooks.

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
2. **One trusted page.** Open A's private HTTPS page. Opt into multi-host mode in Fleet Web. On B and C the owner explicitly allows the exact page origin of A. Keep same-origin access as the default. This setting authorizes browser requests from that origin only. It grants no Device permissions.
3. **Add and pair.** In A's page, enter B's canonical HTTPS origin and a local alias. Run `fleet pair` on B and exchange its code directly with B. Repeat for C. Each Host grants its own permissions. Never reuse A's token, invitation or approval on B.
4. **Verify.** Read an authenticated descriptor containing stable Host ID, workspace scope and supported features, including for observe-only clients. Bind the saved entry to that identity and check it before enabling actions. Require the expected Host and workspace on target-aware requests. Reject changes of origin, Host ID or scope until confirmed and paired afresh. Never send an old token to an edited address. See Orca's [instance identity][orca-instance].

Keep the existing Device pairing scope per Host, origin and workspace. Reconnecting reuses a valid pairing. Adding a different origin requires its own pairing.

### Browser state and request isolation

Replace [bookmark links][fleet-workbench] and the [global credential][fleet-app] with a page-origin store keyed by verified target. Keep one connection context per target and separate credential records for each grant. An unverified address has no credentials or pending actions. Never infer ownership from a label or import unscoped credentials.

- **List.** Fetch authorized Conversation, Run and independent Terminal summaries directly from each target with bounded concurrency and independent timeouts. Group results by Host. Show offline, unpaired or unsupported separately from an empty list. Subscribe to detailed output only for the selected view.
- **Switch.** Show Host and workspace above the input. Bind the destination, credential, request ID and resource handle when the action starts. Detach the old writer, cancel obsolete reads and discard late responses by connection generation. Scope drafts, tabs, receipts and live terminal handles to their target. Never retry on a different Host.
- **Forget.** Close this client's views and delete its local credential and cached data. Explain that forgetting cannot revoke server access or stop a shell. The owner revokes on the affected machine. A different page origin, browser or cleared storage requires new pairings.

### Browser security boundary

**The page origin is trusted with every paired target.** Code served by A can use the credentials saved by that page. Never include credentials in the Host list, exported settings, URLs, logs or diagnostics. Use a dedicated trusted origin. Separate credential records prevent accidental mix-ups but cannot isolate those records from compromised page code. Keep the existing single-host workflow for Hosts that cannot share that trust.

The [current server][fleet-server] enforces same-origin requests. Opt-in multi-host mode must satisfy both [Content Security Policy](https://www.w3.org/TR/CSP3/#directive-connect-src) and [CORS](https://fetch.spec.whatwg.org/#http-cors-protocol).

- **Page policy on A.** Keep scripts and application assets same-origin. In multi-host mode restrict `connect-src` to self and HTTPS under the owner’s specific tailnet DNS suffix. Never allow all of `*.ts.net`. Within that boundary the client contacts only user-added exact origins. Accept only HTTPS origins. Reject embedded credentials, non-root paths, queries, fragments and redirects. Never derive an endpoint from an agent response or terminal output.
- **Request policy on B.** Retain B's own Host header and workspace checks. Allow only explicitly configured HTTPS page origins for pairing, authorized observations and typed actions. Match the full origin. Reject wildcard, null and unapproved origins. Reject a missing Origin on cross-origin grants. Answer CORS preflight only for allowed paths, methods and headers. Use the matched origin for `Access-Control-Allow-Origin`, set `Vary: Origin` and expose `X-Fleet-Device` only when needed. Keep local administration private.
- **Every actual request.** Use the destination's bearer token after pairing, omit ambient cookies and check permissions again before sending protected output. A preflight or tailnet connection supplies no application authority. Bind new cross-origin grants to their approved page origin. Removing that trust disables those grants and closes their streams and affected shells on that Host. Preserve unrelated same-origin grants.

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

These are API visibility rules. A [terminal grant][fleet-actions] permits commands with the host user's full OS privileges, including access outside a worktree. It remains separately granted and excluded from allow-all. Fleet cannot enforce application-level isolation against arbitrary shell commands by the same OS user. Keep publication, decision and approval checks independent.

### Grant lifecycle

Fleet Server is the only writer of [Device grants][fleet-devices] through Store. The CLI uses local control. The target-scoped Device ID identifies the grant. Keep credential revision, Daemon epoch and writer generation independent.

| Event | Credential and grant | Session effect |
| --- | --- | --- |
| First pairing | New Device ID and token | No access to another Device's shells. |
| Reconnect or Server restart | Reuse the valid grant unchanged | Reattach to the exact surviving PTY. |
| Explicit renewal before expiry | Require the current credential and owner approval for the same Device, target, origin and permissions. Atomically rotate the token and increment the revision. | Invalidate old requests and streams. Keep the children and reattach with the new credential. |
| Replacement | Issue a new Device ID and invalidate the previous grant | Stop only shells owned by the replaced grant. No inheritance. |
| Revocation, expiry or loss of terminal permission | Deny further terminal access | Stop only affected remote shells. Keep other grants, local PTYs and agent work intact. |

Keep the 30-day validity period. Traffic does not extend it. Serialize renewal and revocation. Persist the decision before closing streams and requesting cleanup. On an uncertain rotation, confirm the result or recover with the owner. Never restore an old token.

**Runtime checks authorization.** The Server authenticates each request and passes its verified scope, grant ID and revision to Runtime. Runtime rechecks them before execution. For remote shells only, bind a stable opaque owner reference to that scope and grant. A read-only Runtime policy function resolves that reference against the current Store record and returns the current revision, expiry and allow or deny decision. A superseded request cannot write. A newer revision for the same valid owner keeps the child alive. Bind each in-flight operation to the revision it presented, while the PTY itself retains the stable owner reference.

**The Daemon enforces the decision.** Invoke the Runtime-supplied read-only check in process, even when the Server and Runtime processes are offline. Check before spawn, on protected operations, at expiry and periodically while detached. Refresh before acting on an old expiry so a successful renewal survives. The Daemon has no browser credentials, URL handling or pairing rules. Fail closed on missing evidence, block operations and distinguish unavailable evidence from confirmed revocation. On a confirmed denial, enforce scoped termination even when both upstream processes are down. Bound and test the detection delay. Report denied access separately from confirmed exit. Already accepted commands and independently detached descendants may continue.

## 6. Shutdown and maintenance

### Stopping remote access

Ctrl+C (SIGINT) stops the foreground Server. A deliberate service stop (SIGTERM) follows the same shutdown path. Stop accepting requests, close all workspace listeners and streams owned by this instance, release its temporary forwarding resources and exit. In managed mode, direct the stop to the supervisor so it suppresses restart. Do not stop Tailscale itself or touch unrelated routes. Repeated signals must not trigger additional cleanup.

- **No session cleanup.** Do not send a terminal stop, cancel an Agent or Run, revoke a grant, erase credentials, shut down Runtime or signal the Daemon. Runtime may still retire normally when idle. Drop view subscriptions and let abandoned writer leases expire. Do not wait for a child to exit.
- **In-flight work.** Reject new requests after shutdown begins. Already admitted work may finish. If the reply is lost, reconcile by receipt on reconnect (§§3–4). Never replay input or infer cancellation from transport loss.
- **Restart.** Restart with the original endpoint settings, including `--tailscale` when used. Verify the target and grant, refresh agent state and attach to surviving PTYs. No new pairing while the grant remains valid. No per-shell drain, admission generation or re-enable step for a Server restart.

| Event | Scope and outcome |
| --- | --- |
| Close a view, switch Host or lose connectivity | Release only that attachment or let it expire. |
| Stop, crash or upgrade the Server | Remote connections drop. Sessions and grants survive. Only an explicit stop suppresses managed restart. |
| Runtime restart | Recover from durable agent records and the surviving Daemon. Other Hosts remain independent. |
| Explicit terminal stop or agent cancellation | Runtime validates the exact target and applies only that operation. |
| Grant expiry or revocation during downtime | Apply §5 independently of the Server. |
| Daemon loss or reboot | Invalidate lost handles, report uncertain outcomes and preserve durable work records. |

The CLI must explain that remote access has closed and existing work continues. To end a shell, use the explicit terminal stop operation. To remove a Device's authority, revoke its grant.

### Component compatibility

| Change | Required action |
| --- | --- |
| Web assets | Refresh the view. Unsupported clients must refresh before new operations. Keep the PTYs. |
| Server restart or compatible update | Reauthenticate and reconnect. Preserve valid grants and PTYs. |
| Different Server versions | Check capabilities independently. Disable unsupported actions on that target without blocking other Hosts or falling back to another destination. |
| Runtime update or rollback | Honor existing job and client retirement checks. A compatible Runtime can reconnect to an older live Daemon after verifying protocol, binding formats and capabilities. |
| Daemon replacement or incompatible change | Block new affected creates, wait for live, pending and unresolved PTYs to drain, then replace the Daemon. No live PTY migration in this release. |
| Agent CLI update or account switch | Preserve the exclusive [agent maintenance check][fleet-updater] in §7. An ordinary shell alone cannot block it. |

Replace the [process-local shell count][fleet-maintenance] with a verified Runtime query. Apply the strictest rule to a bundle. Verify both candidate and rollback compatibility before [activation][fleet-supervisor]. Unknown compatibility requires a drain. Fence creates across builds during final checks, including first startup. Release the fence after safe completion or cancellation. Never kill PTYs automatically or start a second Daemon. Return only an authorized impact summary.

## 7. Native agent ownership and recovery

A [Session][fleet-glossary] belongs to a native CLI. A manually launched CLI remains a shell child. Preserve [observation][fleet-observe], [session streams][fleet-session], explicit fork and idle resume. Leave structured protocols and [full-screen attach via inherited stdio][fleet-stdio] unchanged. Follow Orca’s separation of [agent records][orca-session] and [leases][orca-lease] from PTY inventory.

### Bind each managed pane to its own lifetime

Today [reserve][fleet-attach] records the host PID, [attached][fleet-alive] checks that process and [pane discovery][fleet-panes] uses the PID to locate the socket. A shared Daemon may still be alive after one worker exits. Conversely, Runtime can die while the worker continues. Neither PID proves that the pane is still attached.

Store `TerminalBinding { terminalId, daemonEpoch, reservationId }` in the existing native attachment record. The stable `reservationId` identifies the native reservation for this attempt. Rotating the viewer’s `controllerId` cannot release it. Keep Run, participant, provider Session, checkout and writer token checks. Standalone CLIs retain checkout and tool identity. Forks never acquire the original writer.

1. **Reserve.** After initial admission, obtain the Daemon epoch outside the Run lock. Under the existing Run guard, revalidate the attempt and checkout, acquire the [native writer claim][fleet-writers] and persist the pending reservation ID and epoch before spawn. Use that ID for idempotent native launch and lookup across Runtime restarts.
2. **Launch.** The Daemon checks the supplied binding and acquires shared agent access before spawn. Runtime records the child PID and start evidence from the launch result or reconciliation query. Commit the exact binding only if reservation and attempt still match. The pending claim blocks other writers throughout this gap, even if Runtime dies. The Daemon never edits Run or writer records.
3. **Reconcile.** Before reconnect, resume, dispatch, recovery or a competing claim, resolve native bindings by reservation and epoch. Consult pending launches, live inventory and exit receipts. Repair a pending binding only from a verified matching launch. Replace PID-only checks for all managed panes. Missing evidence, unavailable IPC or a surviving child after Daemon loss blocks automatic resume. Never kill a PID read from disk.
4. **Release.** On verified exit, Runtime compares the attempt, reservation ID, binding and writer token. Make cleanup idempotent, including retry after a missed event or partially completed release. Preserve the existing checkout inspection and wake rules. A late exit from an earlier attempt cannot clear its successor. Missing exit evidence requires explicit recovery. Keep checkouts and claims intact while ownership is unresolved.

### Agent maintenance lock

Reuse the cross-build [agent access lock][fleet-lock]. Runtime keeps the existing shared protection for structured agent work. The Daemon acquires shared access before the first Fleet-managed agent PTY starts and holds it until the last such pending or live child settles. Keep protection continuous during handoff and Runtime retirement. Release on confirmed launch failure or exit. An idle Daemon or ordinary shell needs no agent lock. Detaching all views leaves a live agent protected.

Daemon death can release the process lock while a child survives. Under exclusive access, check unresolved launches and native claims again before updating or switching accounts. Keep the lock until completion. For managed panes without a Run, retain pending and child evidence in writer storage by launch identity without reserving a provider Session. Block maintenance if ownership remains unresolved.

## 8. Delivery and acceptance

Ship P0–P2 as one single-host workflow. P2.1 is a release gate for P3, with no new service or protocol. P3 reuses the same connection and recovery code per target.

| Stage | Deliverable | Acceptance |
| --- | --- | --- |
| P0 | Terminal Daemon | One Daemon, two shells in the same directory, separate children and snapshots, isolated stop and bounded output. |
| P1 | Runtime integration | With Server disabled and zero Runs, retire Runtime and reattach to both shells. Verify startup election, admission and maintenance. Exercise Conversation handlers without a Run. |
| P2 | Fleet Server and Web on one Host | Pair, open a fresh Conversation, send and recover its first reply. Use two shells with zero Runs. Delegate work separately and verify independent cancellation. |
| P2.1 | Real-phone resilience checks | Pass the single-host scenarios below before enabling multi-host work. |
| P3 | Direct multi-host access | Pair one page independently to A, B and C over Tailscale. Switch targets in place. Block all inter-Host traffic and verify that the client still works. |
| P4 | Managed native panes | Use the same Daemon after passing ownership and maintenance tests. Preserve TUI behavior and structured provider I/O. |

**Cutover.** Drain live children before replacing their owner. Never adopt or relaunch them implicitly. Remove superseded entry points, routes and launch paths in the same change as their replacements. Keep durable work and valid scoped grants. No compatibility commands, fallback dispatch or parallel storage.

### P2.1 — single-host checks required before P3

Pair a real phone once. Send a first message in a new Conversation and open two shells with distinct directories and environment markers. Confirm zero Runs. Then explicitly delegate work and keep it active. Record Conversation, attempt and Run IDs, terminal IDs, epochs and child PIDs. Keep the grant valid and the Daemon running unless a case says otherwise.

1. Lock the phone for 30 minutes, switch between Wi-Fi and cellular with Tailscale enabled, then test browser process eviction and cold reopen. Recover the selected target, session, draft and reading position after revalidation.
2. With active sessions, press Ctrl+C in the `fleet serve --tailscale` terminal. Verify the process exits and all Server listeners and streams close. From the Host verify that the same agent work and PTYs continue while access is unavailable. Run `fleet serve --tailscale` again and reattach without pairing. Repeat with a deliberate managed stop (verify no relaunch), a Server crash, an upgrade and an independent Runtime restart.
3. Race two tabs for one writer. Drop detach, delay an old resize and flood a sibling PTY. Verify exclusive control, bounded queues, responsive input on the other terminal and a current snapshot after reconnect.
4. Drop a create reply and an input acknowledgement, including during Server shutdown. Verify one child and at most one command execution. Show unknown delivery if no receipt confirms the result. Never resubmit to guess.
5. Renew the same grant and verify its original children survive the old deadline while the old credential is rejected. Separately test replacement, revocation and expiry with pending cleanup while Server and Runtime are offline. Only affected remote shells may exit.
6. Kill the Daemon in a separate test. Report lost or unavailable sessions accurately. Do not substitute a new shell or restart an agent automatically.

### Additional verification

- **Server CLI (P2)** — verify both help commands offline. Test foreground startup with and without Tailscale, then request a code and QR from a second terminal. Verify the same Server PID and existing client connections. Exercise Device listing and revocation. With the Server down, pairing must fail without starting it. Reject retired commands, unknown arguments and misplaced flags before any side effect. Check user-only restrictions, managed launches and generated pairing hints. Verify interactive `fleet` and `fleet stop TASK` retain their distinct meanings.
- **Dependency boundaries** — check imports in local architecture tests, including re-exports. Fail if Web reaches private RPC, Server calls execution code, Runtime imports Server, the Daemon imports orchestration or Shared reaches platform code. Permit the narrow RPC client and Store interfaces in §2.
- **Platform clients (P2)** — exercise portable policies without a DOM using a fake clock and transport. Run [Web regressions][fleet-web-tests] against browser wiring. Race foreground signals with a stale stream. Verify one active subscription per view, no duplicate chat submission, no replayed keys and no stop on disposal.
- **Future app acceptance** — repeat the single-host checks with WebView reload and app termination. Reject calls from an old view or another origin. Verify that the page receives no token, only one reconnect loop runs per target and the original PTY survives.
- **Daemon and Runtime** — extend `tests/terminal.test.ts` and `tests/runtime.test.ts`. Race startup, idle exit and maintenance from two builds. Drop create and input replies. Test expired receipts, incompatible peers, PID reuse and loss of the Daemon. Assert no duplicate launch, replay or guessed kill. Flood one PTY, stall a reader and fail a parser. Verify isolation of sibling input, screens, cwd, environment and limits.
- **Fleet Server** — extend `tests/remote.test.ts`, `tests/remote-host.test.ts`, `tests/remote-web.test.ts` and `tests/remote-tailscale.test.ts`. Assert zero child-stop or cancellation calls on listener close, explicit Server stop and transport failure. Keep grant and PTY state across restart. Race renewal with revocation. Test invalid scopes, stale revisions, compatible rollback and cancellation of maintenance.
- **Managed panes** — extend `tests/session.test.ts`, `tests/terminal.test.ts` and `tests/runtime.test.ts`. Exit one agent while a sibling keeps the Daemon alive. Drop its exit event, retry cleanup and deliver a stale exit after a new attempt. Kill Runtime between reserve, spawn and binding. Verify exactly one writer, correct checkout inspection and safe reconciliation. Simulate Daemon loss with a surviving child. Block duplicate resume, dispatch and exclusive updates until resolved. Verify a pure shell permits maintenance and a managed pane prevents it across Runtime restarts.
- **Remote Conversations** — extend the [Runtime tests][fleet-conv-tests] and `tests/conversations.test.ts`. Lose the first receipt, race duplicate sends and verify one Conversation, one input and zero Runs. Reject a changed payload. Concurrent TUI and Web sends share one writer. An observe-only reconnect must not wake work or advance read state. Link two Runs, reject a stale stop and verify their separate histories and approval gates. Revoke a Device mid-stream and deny further reads without cancelling work.
- **Independent shells** — with only terminal access and no agent login, list, create, attach and stop two shells. The [orchestration database][fleet-store] stays absent on a fresh profile. A first chat afterwards works normally. Confirm the terminal API cannot target a native pane and chat access cannot open a shell.
- **Multi-host browser** — use three HTTPS origins. Test allowed and denied preflight, actual requests, pairing, event streams and expiry. Reject an untrusted page, wrong Host header, changed identity and redirect. With colliding Device, Conversation, Run and terminal IDs, prove that credentials, drafts, receipts and keystrokes for B never reach C.
- **End to end** — load the page on A. With no A-to-B, A-to-C or B-to-C connectivity, create two shells on B alongside an agent. Switch to C with a colliding terminal label and delay B’s response. Verify input, output and drafts remain scoped. Disconnect B, keep using C, reconnect B and verify the original children. Revoke B and confirm A and C are unaffected. Take A offline and exercise C from the loaded page. Check reload behavior separately.

Follow the project checks for each implementation change. This proposal makes no claims of measured performance or completed runtime tests. See the [current design][fleet-design] and [current CLI guide][fleet-remote] for deployed behavior.

[fleet-remote]: https://github.com/gtchaos/coding-fleet/blob/9acec2de6b3d4322032ef90948cb4ac82a11f22a/docs/remote.md
[fleet-design]: https://github.com/gtchaos/coding-fleet/blob/9acec2de6b3d4322032ef90948cb4ac82a11f22a/docs/design.md
[fleet-agents]: https://github.com/gtchaos/coding-fleet/blob/9acec2de6b3d4322032ef90948cb4ac82a11f22a/AGENTS.md
[fleet-devices]: https://github.com/gtchaos/coding-fleet/blob/9acec2de6b3d4322032ef90948cb4ac82a11f22a/src/remote/devices.ts
[fleet-control]: https://github.com/gtchaos/coding-fleet/blob/9acec2de6b3d4322032ef90948cb4ac82a11f22a/src/remote/control.ts
[fleet-server]: https://github.com/gtchaos/coding-fleet/blob/9acec2de6b3d4322032ef90948cb4ac82a11f22a/src/remote/server.ts
[fleet-actions]: https://github.com/gtchaos/coding-fleet/blob/9acec2de6b3d4322032ef90948cb4ac82a11f22a/src/remote/access.ts
[fleet-host]: https://github.com/gtchaos/coding-fleet/blob/9acec2de6b3d4322032ef90948cb4ac82a11f22a/src/remote/host.ts
[fleet-shell]: https://github.com/gtchaos/coding-fleet/blob/9acec2de6b3d4322032ef90948cb4ac82a11f22a/src/remote/terminal.ts
[fleet-pane]: https://github.com/gtchaos/coding-fleet/blob/9acec2de6b3d4322032ef90948cb4ac82a11f22a/src/terminal/host.ts
[fleet-pty]: https://github.com/gtchaos/coding-fleet/blob/9acec2de6b3d4322032ef90948cb4ac82a11f22a/src/terminal/pty.ts
[fleet-observe]: https://github.com/gtchaos/coding-fleet/blob/9acec2de6b3d4322032ef90948cb4ac82a11f22a/src/runtime/rpc/methods/runs/observe.ts
[fleet-remote-rpc]: https://github.com/gtchaos/coding-fleet/blob/9acec2de6b3d4322032ef90948cb4ac82a11f22a/src/runtime/rpc/methods/runs/remote.ts
[fleet-session]: https://github.com/gtchaos/coding-fleet/blob/9acec2de6b3d4322032ef90948cb4ac82a11f22a/src/runtime/rpc/methods/sessions.ts
[orca-mobile-host]: https://github.com/stablyai/orca/blob/39a8d5f68bf96c2d2750f9c3ec8975aa052a6f20/mobile/src/host-catalog/host-profile.ts
[orca-mobile-store]: https://github.com/stablyai/orca/blob/39a8d5f68bf96c2d2750f9c3ec8975aa052a6f20/mobile/src/host-catalog/host-store.ts
[orca-instance]: https://github.com/stablyai/orca/blob/39a8d5f68bf96c2d2750f9c3ec8975aa052a6f20/src/main/runtime/host-instance-identity.ts
[orca-session]: https://github.com/stablyai/orca/blob/39a8d5f68bf96c2d2750f9c3ec8975aa052a6f20/src/main/runtime/agent-session/records/agent-session-record-store.ts
[orca-lease]: https://github.com/stablyai/orca/blob/39a8d5f68bf96c2d2750f9c3ec8975aa052a6f20/src/main/runtime/agent-session/records/agent-session-record-leases.ts
[orca-replay]: https://github.com/stablyai/orca/blob/39a8d5f68bf96c2d2750f9c3ec8975aa052a6f20/src/main/runtime/rpc/methods/terminal/terminal-subscribe-binary-resume.ts
[orca-input]: https://github.com/stablyai/orca/blob/39a8d5f68bf96c2d2750f9c3ec8975aa052a6f20/src/main/runtime/rpc/methods/terminal/terminal-input-sequence-ledger.ts
[omt-holder]: https://github.com/oh-my-term/oh-my-term/blob/1efdde4e4b0a66b203c2b9cade8682a88e4c48cd/docs/guides/omtc-holder.md
[omt-pool]: https://github.com/oh-my-term/oh-my-term/blob/1efdde4e4b0a66b203c2b9cade8682a88e4c48cd/crates/omtn-desktop/src/device_pool.rs
[fleet-workbench]: https://github.com/gtchaos/coding-fleet/blob/9acec2de6b3d4322032ef90948cb4ac82a11f22a/src/remote/web/workbench.js
[fleet-maintenance]: https://github.com/gtchaos/coding-fleet/blob/9acec2de6b3d4322032ef90948cb4ac82a11f22a/src/remote/maintenance.ts
[fleet-supervisor]: https://github.com/gtchaos/coding-fleet/blob/9acec2de6b3d4322032ef90948cb4ac82a11f22a/src/remote/supervisor.ts
[fleet-jobs]: https://github.com/gtchaos/coding-fleet/blob/9acec2de6b3d4322032ef90948cb4ac82a11f22a/src/runtime/rpc/methods/jobs.ts
[fleet-router]: https://github.com/gtchaos/coding-fleet/blob/9acec2de6b3d4322032ef90948cb4ac82a11f22a/src/runtime/rpc/methods/routing.ts
[fleet-rpc]: https://github.com/gtchaos/coding-fleet/blob/9acec2de6b3d4322032ef90948cb4ac82a11f22a/src/runtime/rpc/protocol.ts
[fleet-runtime]: https://github.com/gtchaos/coding-fleet/blob/9acec2de6b3d4322032ef90948cb4ac82a11f22a/src/runtime/server.ts
[fleet-endpoint]: https://github.com/gtchaos/coding-fleet/blob/9acec2de6b3d4322032ef90948cb4ac82a11f22a/src/runtime/rpc/endpoint.ts
[fleet-start]: https://github.com/gtchaos/coding-fleet/blob/9acec2de6b3d4322032ef90948cb4ac82a11f22a/src/runtime/jobs/scheduler.ts
[fleet-store]: https://github.com/gtchaos/coding-fleet/blob/9acec2de6b3d4322032ef90948cb4ac82a11f22a/src/store/db/orchestration-connection.ts
[fleet-glossary]: https://github.com/gtchaos/coding-fleet/blob/9acec2de6b3d4322032ef90948cb4ac82a11f22a/docs/glossary.md
[orca-pty]: https://github.com/stablyai/orca/blob/39a8d5f68bf96c2d2750f9c3ec8975aa052a6f20/src/main/runtime/terminal/lifecycle/pty-registry-part.ts
[orca-launch]: https://github.com/stablyai/orca/blob/39a8d5f68bf96c2d2750f9c3ec8975aa052a6f20/src/main/runtime/rpc/methods/terminal/terminal-lifecycle-methods.ts
[orca-list]: https://github.com/stablyai/orca/blob/39a8d5f68bf96c2d2750f9c3ec8975aa052a6f20/src/main/runtime/rpc/methods/terminal/terminal-query-methods.ts
[orca-daemon]: https://github.com/stablyai/orca/blob/39a8d5f68bf96c2d2750f9c3ec8975aa052a6f20/src/main/daemon/terminal-host/terminal-host.ts
[orca-supervision]: https://github.com/stablyai/orca/blob/39a8d5f68bf96c2d2750f9c3ec8975aa052a6f20/src/main/orcad/daemon/orcad-daemon-supervision.ts
[fleet-hold]: https://github.com/gtchaos/coding-fleet/blob/9acec2de6b3d4322032ef90948cb4ac82a11f22a/src/runtime/jobs/hold.ts
[orca-create-attach]: https://github.com/stablyai/orca/blob/39a8d5f68bf96c2d2750f9c3ec8975aa052a6f20/src/main/daemon/terminal-host/terminal-host-session-create.ts
[orca-attachments]: https://github.com/stablyai/orca/blob/39a8d5f68bf96c2d2750f9c3ec8975aa052a6f20/src/main/daemon/server/daemon-session-attachments.ts
[fleet-attach]: https://github.com/gtchaos/coding-fleet/blob/9acec2de6b3d4322032ef90948cb4ac82a11f22a/src/orchestration/attach.ts
[fleet-writers]: https://github.com/gtchaos/coding-fleet/blob/9acec2de6b3d4322032ef90948cb4ac82a11f22a/src/orchestration/session.ts
[fleet-alive]: https://github.com/gtchaos/coding-fleet/blob/9acec2de6b3d4322032ef90948cb4ac82a11f22a/src/agents/agents.ts
[fleet-panes]: https://github.com/gtchaos/coding-fleet/blob/9acec2de6b3d4322032ef90948cb4ac82a11f22a/src/tui/panes.ts
[fleet-lock]: https://github.com/gtchaos/coding-fleet/blob/9acec2de6b3d4322032ef90948cb4ac82a11f22a/src/runtime/agent-access.ts
[fleet-updater]: https://github.com/gtchaos/coding-fleet/blob/9acec2de6b3d4322032ef90948cb4ac82a11f22a/src/remote/agents.ts
[fleet-stdio]: https://github.com/gtchaos/coding-fleet/blob/9acec2de6b3d4322032ef90948cb4ac82a11f22a/src/runtime/rpc/session.ts
[fleet-env]: https://github.com/gtchaos/coding-fleet/blob/9acec2de6b3d4322032ef90948cb4ac82a11f22a/src/agents/stream.ts
[orca-web]: https://github.com/stablyai/orca/blob/39a8d5f68bf96c2d2750f9c3ec8975aa052a6f20/src/renderer/src/web/preload-api/runtime/web-runtime-environments-api.ts
[orca-multi]: https://github.com/stablyai/orca/blob/39a8d5f68bf96c2d2750f9c3ec8975aa052a6f20/mobile/src/transport/connection/use-all-host-clients.ts
[fleet-tailscale]: https://github.com/gtchaos/coding-fleet/blob/9acec2de6b3d4322032ef90948cb4ac82a11f22a/src/remote/tailscale.ts
[fleet-app]: https://github.com/gtchaos/coding-fleet/blob/9acec2de6b3d4322032ef90948cb4ac82a11f22a/src/remote/web/app.js
[omt-devices]: https://github.com/oh-my-term/oh-my-term/blob/1efdde4e4b0a66b203c2b9cade8682a88e4c48cd/web/src/js/sessions.js
[omt-direct]: https://github.com/oh-my-term/oh-my-term/blob/1efdde4e4b0a66b203c2b9cade8682a88e4c48cd/docs/deploy-omtc.md
[fleet-inbox]: https://github.com/gtchaos/coding-fleet/blob/9acec2de6b3d4322032ef90948cb4ac82a11f22a/src/remote/web/inbox.js
[fleet-web-tests]: https://github.com/gtchaos/coding-fleet/blob/9acec2de6b3d4322032ef90948cb4ac82a11f22a/tests/remote-web.test.ts
[orca-bridge]: https://github.com/stablyai/orca/blob/39a8d5f68bf96c2d2750f9c3ec8975aa052a6f20/mobile/src/transport/connection/client-context.web.tsx
[orca-keychain]: https://github.com/stablyai/orca/blob/39a8d5f68bf96c2d2750f9c3ec8975aa052a6f20/mobile/src/host-credentials/pairing-keychain.ts
[orca-mobile-build]: https://github.com/stablyai/orca/blob/39a8d5f68bf96c2d2750f9c3ec8975aa052a6f20/config/scripts/build/mobile-web-app/build-mobile-web-app-bundle.mjs
[fleet-cli]: https://github.com/gtchaos/coding-fleet/blob/9acec2de6b3d4322032ef90948cb4ac82a11f22a/src/cli/help.ts
[fleet-cli-main]: https://github.com/gtchaos/coding-fleet/blob/9acec2de6b3d4322032ef90948cb4ac82a11f22a/src/cli/main.ts
[orca-cli-serve]: https://github.com/stablyai/orca/blob/39a8d5f68bf96c2d2750f9c3ec8975aa052a6f20/src/cli/specs/serve.ts
[orca-cli-pair]: https://github.com/stablyai/orca/blob/39a8d5f68bf96c2d2750f9c3ec8975aa052a6f20/src/cli/specs/pair.ts
[fleet-conv-args]: https://github.com/gtchaos/coding-fleet/blob/9acec2de6b3d4322032ef90948cb4ac82a11f22a/src/runtime/rpc/arguments.ts
[fleet-conv-method]: https://github.com/gtchaos/coding-fleet/blob/9acec2de6b3d4322032ef90948cb4ac82a11f22a/src/runtime/rpc/methods/conversation.ts
[fleet-conv-store]: https://github.com/gtchaos/coding-fleet/blob/9acec2de6b3d4322032ef90948cb4ac82a11f22a/src/store/db/conversations.ts
[fleet-conv-rfc]: https://github.com/gtchaos/coding-fleet/blob/9acec2de6b3d4322032ef90948cb4ac82a11f22a/docs/rfcs/0002-conversations.md
[fleet-conv-tests]: https://github.com/gtchaos/coding-fleet/blob/9acec2de6b3d4322032ef90948cb4ac82a11f22a/tests/conversation-runtime.test.ts
[fleet-code]: https://github.com/gtchaos/coding-fleet/blob/9acec2de6b3d4322032ef90948cb4ac82a11f22a/src/orchestration/remote-code.ts
[orca-web-client]: https://github.com/stablyai/orca/blob/39a8d5f68bf96c2d2750f9c3ec8975aa052a6f20/src/renderer/src/web/runtime/client/web-runtime-client.ts
[orca-mobile-client]: https://github.com/stablyai/orca/blob/39a8d5f68bf96c2d2750f9c3ec8975aa052a6f20/mobile/src/transport/rpc/direct-rpc-client.ts
[orca-contract]: https://github.com/stablyai/orca/blob/39a8d5f68bf96c2d2750f9c3ec8975aa052a6f20/src/shared/rpc-contract/rpc-typed-call.ts
[orca-env]: https://github.com/stablyai/orca/blob/39a8d5f68bf96c2d2750f9c3ec8975aa052a6f20/src/main/runtime/environments/connections/runtime-environment-request-connections.ts
