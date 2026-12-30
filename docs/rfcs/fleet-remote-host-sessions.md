# RFC: Fleet Remote — multi-host and session ownership

- **Status:** Proposed (documentation only; revised after architectural review)
- **Date:** 2026-12-30
- **Scope:** Fleet Remote host selection, pairing, agent conversations, and independent shell PTYs. Define module ownership before implementation.
- **Baseline:** Coding Fleet main at [4e3f042](https://github.com/gtchaos/coding-fleet/commit/4e3f04256c42469c586e093217b51d328aa3cec5), Orca main at [aae9a15](https://github.com/stablyai/orca/commit/aae9a153172be3ef577297eb7ec9ad39b1ac0fba), and Oh My Term (OMT) main at [a67f709](https://github.com/oh-my-term/oh-my-term/commit/a67f709b2cb5bd56edbc48167f4b7812dc5b9aa0). These are the heads inspected for this proposal, not moving references.

## 1. Decision and motivation

Fleet Remote should become a dependable remote workspace for a user's own Fleet installations, not an SSH client, a second coding agent, or a distributed scheduler. A user may have a Mac, a persistent Linux development server and a temporary build host. They want to pair each once, return to the exact agent conversation, check ongoing work, and open multiple independent shells without disturbing the agents. Closing a phone, changing networks, switching hosts or restarting the Remote gateway should not itself cancel a conversation or shell.

Adopt Orca's **execution-host / session / orchestration boundary** and OMT's **connection / session-holder boundary**. Keep Fleet's existing Runtime, native agents, SQLite, private sockets, Remote capabilities and Tailscale-first deployment. Extend them incrementally rather than introducing a second Runtime or generic agent abstraction.

The two product surfaces are intentionally distinct:

- **Work:** existing managed Runs and their participants, decisions, tasks, attempts, delivery and history. Fleet remains the engineering-governance layer.
- **Sessions:** durable agent conversation addresses and independent shell terminals, scoped to a host and an authorized workspace. Opening a shell never creates a Run, starts a worker, or writes to agent chat.

**Host selection is not task placement.** A Remote client may navigate many hosts. A Run and its worktrees, reservations, dispatches and governance remain owned by one host. No cross-host worker dispatch or transparent session migration is required for this experience.

Non-goals: managing SSH passwords/keys or user accounts, VM provisioning, VPN/relay/cloud services, an Electron/Tauri rewrite, new agent authentication, importing arbitrary provider sessions, a universal ACP implementation, binary PTY multiplexing, replicating native transcripts, IDE/file editor expansion, or adding another database/service/dependency. Keep the current terminal-first experience, native auth, and host access rules in [AGENTS.md][fleet-agents]. This RFC does not change them.

## 2. What the source says today

### Orca: use the architecture, not the entire product

- [ExecutionHostId][orca-host] distinguishes local, SSH and remote Runtime locations; the [registry entry][orca-registry] carries health, compatibility and capabilities. A location is a first-class execution boundary rather than the URL of a window.
- Mobile [HostProfile][orca-mobile-host] holds a client profile, endpoint, last verified installation identity and personal/display names. [Host store][orca-mobile-store] serializes mutations, distinguishes pairing origins and keeps credentials in dedicated storage; [instance identity][orca-instance] handles copied installation identities. [Remote environment subscriptions][orca-env] are scoped per environment and can be retired independently of the rest.
- [Agent session records][orca-session] own stable chat identity, journal operations and process reservations; [leases][orca-lease] reconcile ownership on restart. A Run is not a terminal or a chat. [Run RPC][orca-run-rpc] and [Run binding][orca-run-bind] bind a coordinator address and fence changes; [Run schema][orca-run-schema] records the binding generation. [Assignee admission][orca-assignee] resolves a session before dispatch. [Graph schema][orca-graph] separately records tasks, dispatch contexts and federation data.
- [Terminal replay][orca-replay] resumes output where available, otherwise takes a snapshot. The [input ledger][orca-input] distinguishes applied, refused and unknown writes and changes identity on restart; unknown writes must not be blindly replayed. This is valuable even with Fleet's current simpler screen snapshots.

Take host identity, explicit routing, durable session identity, separate governance records, owner admission and recovery semantics. Do not copy Orca's SSH/managed-machine/cloud stack, federation graph or protocol. Orca can support multiple execution locations and peer dispatch; Fleet's multi-host Remote does not need the latter.

### OMT: use host-owned lifetime and a session catalog

- [omtc-holder][omt-holder] holds PTYs and ACP managers, session state and history independently of the reconnectable transport. Transport replacement leaves the running holder intact when compatible. Restarting the holder itself is different; disconnecting a client only removes its subscription.
- The [device catalog][omt-catalog] records session descriptors and their kind/status. [OMTN device pool][omt-pool] and [WebSocket proxy][omt-proxy] scope sharing and ownership by profile, generation and connection/window. The [new-session entry][omt-devices] defaults to ACP, with shell terminals as a separate option.
- [ACP persistence][omt-acp] and the [bounded history cache][omt-history] distinguish durable history from a client cache and use epochs/sequences to avoid merging incompatible histories.

Adopt these lifetime and identity principles, not OMT's wire formats, code or implementation. OMT is source-available under [MITNC-1.1][omt-license], not a permissively licensed drop-in library. This proposal is independently authored from architectural observations. In particular, PTY is an OS/process primitive; OMT's holder or transport versions are its own contracts, not a requirement to introduce a PTY protocol version or ACP-first rewrite in Fleet.

### Fleet: extend the implementation that already exists

| Concern | Fleet main (observed) | Gap / decision |
| --- | --- | --- |
| Host selection | [Remote guide][fleet-remote] and [control][fleet-control]: HTTPS origin bookmarks in [workbench][fleet-workbench]; one serving lock per local user profile; configured project origins and ports. Switching navigates to another origin. | Real installation identity, target distinction and explicit lifecycle/status; keep isolated origins. |
| Pairing | [Device registry][fleet-devices]: credential digests; scoped to origin and canonical workspace identity; short-lived single-use offer, 30-day pairing validity, selected grants. The in-memory registry is a gateway writer's snapshot, not a holder-side live authorization source. [Gateway][fleet-server] and [Remote RPC][fleet-remote-rpc] recheck access. | Do not turn a host bookmark into a credential, or share bearer tokens across origins. |
| Managed agent work | [Runtime observation][fleet-observe], [session RPC][fleet-session] and [design][fleet-design]: shared host-local Runtime with persistent Run state, independent client read cursors, attach/resume and owner admission. | Reuse those projections and operations; no Remote-specific copy of work history or dispatch. |
| Agent conversations | [Phase-0 conversation schema][fleet-conv-schema] and [store][fleet-conv] already model owner, workspace, route, native scope/session, items, work/follow links, send receipts and a single active turn. The schema explicitly is **not installed by the deployed initializer**. | Integrate only after the existing conversation rollout is ready. Do not introduce another Conversation/AgentSession database or imply production support. |
| Embedded native terminals | [Terminal host][fleet-pane] runs a detached CLI/PTY, holds its parsed screen, verifies private socket directory and permits a single attached client; native pane identity is checkout/tool or Run/attempt. | Reuse its process/socket/screen primitives, not its launch identities or automatic launch-on-attach path. |
| Independent Remote shell | [Remote actions][fleet-host] own [shells][fleet-shell] in the gateway, keyed by device; one shell, 80x26 text snapshot, input sequence, five-minute contact timeout, close on revoke and gateway shutdown; [maintenance][fleet-maintenance] tracks live shells in memory. | Multiple addressable shells, detached lifetime, reconnect, explicit stop, bounded resource policy and authorization independent of connection. |
| Security | [Remote allowlist][fleet-actions] separates terminal from chat, projects, decision, approval and publication; shell grant is full host-user OS access and excluded from allow-all. | Preserve that separation and the high-risk grant; never use shell to bypass managed agent reservations or publication policy. |

Fleet already has the expensive parts: shared execution control, persistence, native session ownership and a detached terminal host pattern. The largest new lifecycle gap is **the independent Remote shell**, not managed Runtime work. The other gap is identity and navigation across hosts, not connectivity plumbing.

## 3. Architecture and module boundaries

The central rule is **one authoritative owner for every fact and transition**. Host is an execution location, Pairing is authorization to access it, Connection is transport, Conversation is user-facing history, and Terminal is a shell process resource. Do not turn every noun into a service or a database table.

```text
Client (TUI / Remote PWA)
  local Host directory, selection, drafts, view state
    |
    +-- Host A / independently paired HTTPS origin
    |     Remote Gateway (authentication, routing, projections)
    |       |-- Pairing registry (authority for Remote grants)
    |       |-- existing Runtime (Conversation*, agent sessions, governed work)
    |       |       |-- provider/native agent
    |       |       +-- Runs -> Tasks -> Attempts / dispatch
    |       +-- Remote terminal adapter + local shell inventory
    |               +-- existing Terminal primitives -> independent shell holders
    |
    +-- Host B / independently paired HTTPS origin -> same local layout

* Conversation production availability follows the existing rollout.
```

### 3.1 Responsibility and authority

The following are logical boundaries in the current codebase, not an instruction to create one package or process per row.

| Module / existing entry point | Owns | Must not own |
| --- | --- | --- |
| **Host identity** — private profile metadata, existing Remote status/control | Stable installation/profile ID, minimal authenticated descriptor, compatibility facts about this endpoint. One immutable ID for all origins of this profile. | Pairings, per-client aliases, workspace contents, remote host inventory, distributed scheduling. No host daemon or host DB. |
| **Host directory** — `src/remote/web/workbench.js` and current UI | Client-local HTTPS origin bookmarks, aliases, selected host/target, last locally verified descriptor and connection observations. | Credentials for other origins, authoritative host health, remote process or session ownership. No server-side fleet-wide host registry. |
| **Pairing / Access** — `src/remote/devices.ts`, `access.ts`, local control | Existing origin+workspace-scoped access grant, invitation/token verification, expiry, capabilities, replacement and revocation. One authoritative registry per existing scope. | Host identity, agent or shell state, prompt history, work ownership; no implicit authorization by terminal ID or physical device. |
| **Remote Gateway** — `src/remote/server.ts`, `host.ts` | HTTPS/SSE, origin checks, authenticated principal binding, capability checks, routing, read projections, connection cancellation and response gating. | Agent/session/PTY lifetime, task scheduling, provider calls, a second conversation store, arbitrary socket/RPC forwarding. Transport replacement is not execution replacement. |
| **Conversation / native Session** — existing Conversation store, native routes and reservations | Conversation owner and durable items/receipts, phase-0 schema when enabled, native scope/session identity, exclusive agent turn/resume admission. Provider owns its native context. | Host catalog, raw shell input, device registry, new Run by implication after the independent-chat rollout. No duplicate Agent Session table. |
| **Runtime / orchestration** — existing Runtime RPC, jobs and store | Host-local Run, Task, Attempt, dispatch and coordinator/worker reservations, worktrees, decisions, verification and publication; execution admission and reconciliation. | Remote credentials outside current access checks, UI state, standalone shell scheduling or cross-host dispatch. No change to the governance domain. |
| **Remote terminal adapter and inventory** — evolve `src/remote/terminal.ts` | Admit independent shell creation/list/attach/stop with the original Pairing and target; private reservation/discovery index, bounded quota and request resolution; local owner maintenance. | PTY process or screen, native agent reservation, provider history, authoritative grants. Not a new Runtime or independent long-lived manager process. |
| **Terminal layer / shell holder** — `src/terminal/{host,pty,screen}.ts` patterns | Actual PTY child, verified private socket, parsed screen, one input attachment and sequence, process lifecycle/exit evidence. A shell holder reads current admission facts. | Pairing mutations, browser tokens, inventory writes, Runs/Tasks or agent prompts. A managed native pane and independent shell share primitives, not identities or launch policy. |
| **Host maintenance** — existing `control.ts`, `maintenance.ts`, [supervisor][fleet-supervisor] | Local administrative stop, preflight, upgrade/rollback and impact checks using actual Runtime and holder facts. | Duplicate process liveness model or a second scheduler; no implicit destruction merely to make an upgrade succeed. |

Dependency direction: UI -> Gateway -> existing access checks, then either Runtime RPC (governed work/agent routes) or Remote terminal adapter (independent shell) -> local Terminal holder. Holders depend only on terminal primitives and a narrow read-only pairing/target admission helper. The Runtime must not acquire a dependency on the Remote terminal inventory, and a holder must never call back into the browser/gateway for authorization or lifetime. Maintenance consumes existing Runtime status and terminal inventory/probes; it is not a session owner. Reuse the existing Unix-socket protection, native PTY/parser, profile locking and Tailscale/HTTPS path. No extra service, dependency or persistence engine.

A Remote shell grant intentionally has the host user's OS authority, including ordinary commands outside Fleet. Logical scope and protected Fleet actions remain mandatory, but do **not** claim shell grants create an OS filesystem sandbox or enforce Fleet governance on arbitrary shell commands. Never grant shell implicitly from chat, observe, maintain, or publication permission.

## 4. Identity and multi-host management (P0)

### 4.1 Minimal vocabulary (not five registries)

| Term | Meaning / identity | Authority |
| --- | --- | --- |
| Host | Stable installation/profile ID for a local Fleet execution environment, not physical machine fingerprint, hostname, IP, URL or gateway PID. | Host-private persisted metadata. |
| Endpoint | Canonical HTTPS origin through which this Host/target is reached. It can change and is not identity. | Existing listener configuration and client bookmark. |
| Target | Routing and authorization context = Host ID + **existing** opaque `scope()` (origin, canonical workspace/directory/home identity). Worktree selection continues to use existing verified tree identity. | Host verifies requested scope and worktree. An address, not a new resource registry. |
| Pairing | Existing persisted `Device` record: scoped ID plus token digest, validity and capabilities. A credential grant, not a physical-device ID or a global user/owner ID. | Existing device registry scoped to target. |
| Connection | Ephemeral client transport; a terminal attachment is a separate ephemeral input authorization to one Terminal. | Gateway and holder respectively; no durable Connection entity/table. |

Use **Pairing** in architecture and new interfaces/documentation for this authorization meaning. Retain existing `Device`, `device`, `deviceId`, registry path/format, existing CLI commands and the Devices UI label for compatibility. Rename a local symbol only when touching it and useful; no mechanical rename, schema migration or parallel Pairing registry. The same phone paired to three targets has three independent Pairings; two tabs with the same credential have the same Pairing but different connections/attachments. One Host may advertise multiple target origins, and each target has independently granted Pairings.

The Host directory stores one row per canonical endpoint (existing bookmark key), optionally observed Host ID/label/last connection for that **same origin**. No second client-generated Host-profile ID, separate machine catalog, persisted Connection table, or target database in P0. Do not conflate validation of a known origin with global deduplication of hosts: two origins may reach the same installation but imply different grants and routing.

### 4.2 Identity, authentication and switching

- Generate one random Host ID under existing private profile storage (atomic creation; same serving lock/local storage safety conventions), reused by every listener of this profile and unchanged across ordinary restarts/build upgrades. Create only under local provisioning/first activation; a malformed persisted identity fails closed. The local initialization path must distinguish deliberate reset from legacy first activation where evidence exists; losing/replacing previously verified identity cannot silently inherit an identity-aware client's binding. If identity is missing and prior establishment is uncertain, require explicit local initialization/reset rather than guessing. Keep legacy pairing format; an owner-authorized legacy first activation is additive, while an explicit identity reset invalidates old grants. Machine-image copies of private Fleet profiles must be provisioned with fresh identity and pairings invalidated before serving; an explicit owner reset must invalidate all old target pairings and stop any shell holders bound to the old identity. Reset is a host-local administrative operation, never a browser rename. This is not hardware attestation.
- Return the descriptor from an **authenticated existing** Remote observation/snapshot operation available to valid observe-only Pairings, not a maintenance-only or unauthenticated inventory endpoint: Host ID, opaque existing scope reference, host display label, build and supported Remote features. Absence of the new feature means legacy mode; do not enable identity-dependent operations by guessing. Client caches a descriptor after successful same-origin authenticated verification. For identity-aware Remote actions the Gateway compares the expected Host ID and opaque scope to actual local values immediately before routing; the existing internal Runtime RPC target/access checks remain in place. Terminal holder independently verifies its original Host/scope. Do not route by client-supplied path or host URL. Derive principal from the bearer token, never trust a Pairing ID in the request body. Scope change, Host mismatch, or expired authentication blocks actions, stale subscriptions and retry; if pairing cannot be authenticated, ask for explicit repair/new pairing instead of accepting an unverifiable identity. Revalidate target/worktree rather than falling back to a different checkout. Legacy paths remain limited to their existing scope and behavior.
- Keep **More -> Hosts** and existing bookmark navigation (see [workbench][fleet-workbench]). Navigate directly to the chosen origin, pair there, use the verified local descriptor. Keep selected Host/target visible before create, stop, approve or publish. Distinguish connecting, online, offline/last observed, access expired/revoked and incompatible/mismatched; do not equate process state with network health. Renaming or forgetting a bookmark is client-only; revoking a Pairing is a host-side access change, not deleting a Host.
- **Origin isolation is intentional.** P0 is a home-origin directory, not a multi-host transport. A PWA cannot read another origin's storage; the home directory shows other endpoints as bookmarks with unknown/unverified state, not live health or verified pairing. Destination origin retains its own verified descriptor and credential. Keep no automatic sync or cross-origin credential broker. Endpoint changes require independently authorized pairing/verification. Never put tokens/codes in host-switching URLs or relax CORS. No requirement for metadata export/import or native-client rewrite in P0.
- A client switch cancels old reads/subscriptions and discards stale responses; drafts and pending operations stay keyed to their original target/resource. Do not migrate pending writes, session IDs, ownership or drafts to the new target or silently resend after reconnection. The host that admitted work remains responsible for it.

P0 is deliberately additive to the existing bookmark and access code. It should not change any Run, Conversation, worktree or native Session schema. It does not yet provide one all-host live inbox. This is the least complex useful multi-host navigation and establishes the addressing contract for a possible future true multi-host client.

## 5. Conversation, native Session and governed work (P2)

The following definitions reuse Fleet's current glossary and phase-0 store; they are not new production API claims.

| Entity | Purpose and lifetime |
| --- | --- |
| Conversation | Stable host-local Fleet chat address, owner, route, durable items, receipts and optional native Session binding; can outlive a turn or connection. |
| Native Session | Provider CLI conversation/context identified by native scope + native session ID; native provider owns context, existing reservation controls the live Fleet writer. |
| Run | Governed collaboration with coordinator and work; never inferred solely from a shell or host switch. |
| Task | Unit of planned work inside its Run. |
| Attempt / dispatch | Existing attempt records and admission/dispatch of a concrete worker action; may acquire its own native reservation and checked worktree. Do not redesign this relation for Remote. |
| Terminal | Independent shell PTY with Fleet-generated terminal ID, no mandatory Run/Task/Attempt/native agent ID. |
| Attachment | Temporary authority to read/write a live terminal; a connection/attachment is not a Conversation or Run. |

A native Agent Session can itself use a PTY, ACP or a provider-specific structured route. That is the adapter's implementation detail, not a reason to make the independent shell API a universal Agent protocol. Prefer existing structured routes where supported; never simulate shell keystrokes to deliver managed agent instructions. Preserve Native Agent First, exclusive ownership, explicit fork and Resume First.

- P0/P1 keep the deployed Remote Run and participant projections and current first-message-creates-Run behavior. Exposing arbitrary external or local native panes, discovering provider transcripts, or maintaining a new Remote agent catalog is out of scope.
- After production activation of the existing [Conversation schema][fleet-conv-schema] and [store][fleet-conv], Remote should project those actual Conversation records. Address them by Host/authorized Target + Conversation ID. The Runtime/store is the authority for owner, route, native scope/session uniqueness, durable send receipts and one active turn. Define the explicit server-authorized mapping from Pairing to permitted Conversation owner in the Conversation rollout. A Pairing is not that owner by default; do not infer it from name, URL, provider account or device ID. Reuse current projection/read positions; observation must not mark owner reads or consume mail.
- Attach to the exact live native owner when supported, observe busy turns, resume only proven idle sessions through the existing exclusive reservation, fork explicitly. A failed attach must never create a replacement process or pick a session by tool/worktree name. Provider-side external resumes remain best-effort conflict detection, not a global lock.
- Keep host receipt/queued vs native accepted vs completed vs refused/unknown states distinct. On reconnect resolve existing request IDs and history, not new prompts. No duplicate history, queues or provider auth in Remote.
- Orca's separate chat and Run binding is the relevant reference: [Run binding][orca-run-bind], [Run RPC][orca-run-rpc], [assignee admission][orca-assignee]. Fleet should use existing explicit `work` links and `follow` references to the exact linked Run. Keep new managed leader/worker assignments fresh, and preserve Run/Task/Attempt and checkout fencing. Do not adopt Orca coordinator rebinding, cross-Run implicit native context reuse or federated dispatch as part of this RFC.
- Production schema activation, the owner bridge and any independent first-message behavior changes belong to the existing Conversation rollout and its tests/documentation. Do not install phase-0 tables in this Remote PR. P0/P1 are independent of P2; the existing Runtime remains unchanged.

## 6. Independent shell Terminal management (P1)

### 6.1 Host owns lifetime; Pairing grants access

Current Remote shell sessions are keyed by Device inside the Gateway, with a five-minute contact timeout (see [shells][fleet-shell]). Replace only that resource ownership path:

- One independent Terminal is one unique Fleet ID, a checked worktree/root and one live shell holder. Multiple terminals may exist under the same Pairing and even the same cwd. Host owns its holder; the creating Pairing is a **grant binding**, not the process lifetime owner. Shell creation requires the explicit terminal capability and a validated current worktree, uses the existing cleaned shell environment and never creates Run/Task/Attempt/native Session records.
- P1 remote discovery/access is restricted to the original target and originating Pairing. Different tabs using that grant may reconnect, but only one input attachment may own a terminal. An independently paired phone, browser, or origin does not automatically inherit access. Local host owner retains normal OS authority and a private way to list/stop all Remote shells. Cross-Pairing handover is deferred; no second access-control model. This is a deliberate access policy, not a claim that a Pairing is a permanent user identity. Existing replacement creates a new Device ID, so old shell grants are revoked as today; communicate impact before replacement. No silent rebind; stable credential rotation or explicit handover would need separate authorization design.
- Reuse the per-terminal detached process pattern in [terminal host][fleet-pane], the [PTY binding][fleet-pty], `screen.ts`, and private socket safeguards. Prefer a narrow distinct shell launch/attach path; only extract small safe shared helpers as actually needed. Existing native terminal keys and `connectTerminal()` (which can launch on missing address) are not suitable for attaching a known independent terminal. A native CLI pane remains independently owned by existing reservation logic. Do not implement a generalized agent/PTY holder daemon or a new global session manager.
- Closing the view, lost network, phone sleep, switching target, same-build Gateway crash/restart or Runtime idle retirement/restart should not independently kill a healthy, authorized PTY. The holder must have no lifetime dependency on an open Gateway IPC pipe, SSE subscription or Runtime lease. Actual holder/host death can lose a running process; never claim reboot continuity or recreate it silently.

### 6.2 Inventory: one discovery source, one live authority

Use a bounded private directory of **one reservation descriptor per terminal** under existing Remote profile storage. This is a small index used by the Remote terminal adapter and existing local maintenance, not another SQLite schema or service. Avoid a second JSON inventory maintained by the Gateway or Holder; the inventory must be available even without Gateway or Runtime.

- A descriptor contains immutable identity once reserved: terminal ID, Host ID, original scope/Pairing ID, verified worktree/root identity, creation request key and time, expected private holder locator/identity and a lifecycle generation. No bearer token, environment dump, command text or transcript. Actual process, output revision, writer and current exit status are holder facts. A catalog entry alone is not proof a PTY exists.
- The terminal adapter owns reservation/create admission, enumeration, reconciliation and pruning, using one narrowly scoped private filesystem lock across all target origins in the same profile. Local maintenance uses these same functions under that lock, never writes a competing catalog. Atomically reserve before spawning and count pending reservations against quota; do not hold the lock while waiting indefinitely for spawn or process exit. A reservation has one launch admission — after uncertain creation, reconcile or fail rather than starting another holder under that ID. Holder receives its expected identity from the reservation and establishes a private socket; no unauthorized client chooses a path/PID. No holder mutation of the discovery record. If exit evidence must persist briefly, let the holder publish only its own small atomic exit receipt; the adapter consumes it and never fabricates an exit code. No durable screen replay.
- Use actual holder-private socket handshake and expected ID/generation/process identity, not PID existence alone, to prove a live PTY. Resolve known terminal attach without spawn. Gateway start/recovery reads inventory and reconciles pending/running entries before admitting new terminal creation; unknown identity is unavailable, not exited. Hold unknown records against quota until death/abandonment is proven or host owner resolves them safely. Never kill missing/unverified/reused PIDs, remove live records or assume a transient socket failure proves process death. Unknown inventory may disable terminal creation/maintenance decisions; unrelated Run observation need not fail.
- Preserve create request resolution using the same reservation record (scope + Pairing + request ID); no second receipt database. Retry can resolve a retained matching record, never spawn twice. Capture and return its terminal ID; on lost response use a read-only lookup/list and do not automatically resend creation after an unresolved outcome or expired receipt. Keep request resolution for a bounded documented retry window; pruning must not be advertised as unbounded exactly-once creation. In that ambiguous case show unknown; a new terminal is explicit and uses a new request key.
- Initially use a single small profile-wide live/pending cap (proposal: eight, across origins). Existing per-origin grants still control who can list; the quota is host local, not a grant to see others' terminals. No per-project capacity hierarchy, scheduler, retention-policy DSL or independent idle-timeout configuration. Keep existing bounded screen/input dimensions, add bounded receipt retention and prune proven dead/finished metadata (starting proposal: 24 hours and 64 finished records; retain unresolved reservations until safely reconciled). Stop creating at cap, never evict unrelated live resources. Exact limits are implementation parameters, not product API commitments.

### 6.3 Minimal operations and attachment contract

Reuse the existing typed authenticated terminal action, extending only its permitted fields/operations. Logical operations (wire spelling finalized in the implementation):

| Operation | Enforced effect |
| --- | --- |
| list | Original authorized target and Pairing's visible live/pending/retained entries, with current holder facts or unknown. |
| create | Explicit request ID, checked target/worktree, live authorization, quota and maintenance admission under the reservation boundary. Return ID/receipt; a lost reply is not a license to spawn again. |
| attach | Exact terminal ID, target and verified holder; claim one attachment, return initial parsed screen and attachment generation. Missing terminal cannot create one. |
| read | Existing attachment and current grant; bounded latest snapshot. Stale generation/route is rejected. No separate multi-viewer or output-delta protocol in P1. |
| input | Exact terminal and current attachment generation, next input sequence, same holder identity, fresh grant. Bound write and remember settled/unknown result. |
| detach | Release only that attachment after fencing in-flight input. Holder stays alive. Unclean disconnect releases after a short bounded attachment lease timeout, not process timeout. |
| stop | Explicit exact Terminal ID + expected generation + permission, or host-local owner; report actual exit or stopping/unknown. Never implicit on close/back. |

The holder has one attached controller (read and write), not separate reader/writer, shared observer policies or auto-takeover. Reuse existing native pane's single-client pattern where appropriate, and existing polling/snapshot transport for Remote. An attachment's finite lease is renewed by valid activity/read, released by explicit detach or expiry. A new attachment cannot write until the previous generation is fenced and acknowledged pending writes have settled or become unknown. No implicit preemption of an active attachment. Old generation frames/commands are rejected. Resize, multi-viewer read-only attach, persisted terminal history, output deltas, share/transfer and user-driven forget can wait for evidence of need; preserve existing 80x26 parsed screen and bounded input first.

Input sequences are holder-local per attachment generation, not a global journal. Keep a bounded record of accepted/refused/unknown writes for the live generation. Duplicate known input is not executed again; if it is no longer provably unexecuted, show delivery unknown and never retry automatically or across attachment generations. A write acknowledgement confirms bytes admitted to the PTY, not shell command success. No buffering of commands across host/terminal/attachment switch. Use monotonic snapshot revisions within the holder generation, full latest parsed screen on attach, drop stale frames; do not implement raw VT multiplexing or a browser emulator in this phase.

### 6.4 Authorization, revocation and failure rules

Gateway checks the origin, identifies Pairing from existing credential and validates allowed action before routing; it also rechecks before returning protected data. Holder revalidates the original scope/Host identity and Pairing's active terminal capability **at admission to attach/read/input/stop** and on a short bounded periodic check even while detached. Host-local stop is authorized by the private local owner boundary, not the revoked Pairing. Extract the existing registry parser and validity rules into a narrow read-only fresh-load helper; [devices.ts][fleet-devices] currently caches its records in a gateway closure, so do **not** reuse that cached instance inside a detached holder. Pairing registry remains the single authority, Gateway/control the existing sole writer; any local offline administrative mutation must use the same profile serving-lock/atomic-registry discipline rather than a second concurrent writer. Holders never have a bearer token or mutate grants. Read via existing private registry identity, no client-chosen path, and verify checked target identity and original grant. Corrupt/missing/expired/ownership-invalid evidence fails closed: deny access immediately on detection and stop the affected shell.

On host revoke/re-pair/grant loss, first commit grant change atomically, stop the affected Gateway streams, invalidate holder attachment and request exact holder stop. Holder stops independently if Gateway isn't alive. Revoke completion for access means the grant is invalid; a shell already executing an admitted command may finish or have irreversible effects. Distinguish **revoked / shell stopping / stopped / unknown**; don't report all processes stopped until proven. No new admission after observing the committed revocation; in-flight admission can race with that commit, so explicitly fence and settle it before claiming stopped, and bound detached detection (reuse the current short polling interval where sufficient, test with controlled time). A shell grant is host-user access, not a sandbox, and independently detached OS subprocesses are not guaranteed to die with the PTY. If an owner deliberately removes a target/origin from configuration, revoke that scope's remote access/stop its shells through the same local cleanup path; at startup reconcile holders for scopes no longer configured without treating ordinary network outage as revocation. A formerly configured scope must not silently reappear with stale authority after explicit removal. Document this with the owner reset/target removal path. No new grant service or distributed transaction is needed.

```text
reservation: pending -> live (holder proved) -> stopping -> exited
                   |          |                   |
                   +----------+-------------------+--> unavailable/unknown
attachment:   detached <-> attached  (separate from terminal lifecycle)
```

An unavailable record is not necessarily dead; retry a read-only probe, never start/kill by inference. A proven dead holder can be reconciled as lost, without pretending it has an exit code. Fresh creation uses a new ID. Revocation remains enforced independently of connectivity.

| Event | Expected behavior |
| --- | --- |
| View detach / lost connection / target switch | Fence/release attachment only; valid holder and screen continue. |
| Same-build Gateway crash or restart | No shell stop caused by transport loss; new gateway reconciles on startup and attaches exact surviving holder. |
| Runtime restart | Run/agent retirement still follows existing Runtime checks; independent shell does not acquire a Runtime lifecycle lease. |
| Pairing expires, replaced or revoked / target identity invalid | Reject access and stop originally bound shells; host owner can inspect pending/unknown cleanup. Other Pairings/agent work unchanged. |
| Explicit local `fleet remote stop` | Preserve today's administrative meaning of stopping access **and** Remote shells; distinguish this from internal gateway shutdown/upgrade/reconnect. Use private local catalog/holder stop path even without a Gateway, show outstanding holders if cleanup cannot be proved. Do not make UI Back or transport shutdown call this operation. |
| Host/holder reboot or crash | No guaranteed process survival; reconcile known holder/exit evidence, loss or unknown, never implicit recreate. |

The explicit local stop path is important because [control.ts][fleet-control] currently uses the same shutdown for signal/network loss, stop and upgrade, and [server.ts][fleet-server] attaches shell teardown to server close. Separate **detach transport** from **administrative stop** in these existing modules. Do not quietly change the meaning of an existing administrative command. Local owner cleanup must remain available independent of the Runtime and Gateway, using existing private control/locking conventions (a narrow local command path if needed). Explicit administrative stop blocks new terminal creation before enumerating; if Gateway is absent, use the existing serving lock to exclude concurrent startup during cleanup. Never hold a profile lock through unbounded wait for process exit; if cleanup cannot be proved, report unresolved resources.

### 6.5 Maintenance and compatibility: start conservative

[Maintenance][fleet-maintenance] currently tracks terminals with an in-memory set and [supervisor][fleet-supervisor] switches builds. That set cannot prove absence after a detached holder outlives the Gateway. Read host-wide inventory plus verified holder facts; pending/unavailable records are potential occupancy, not automatically idle. Block create admission during maintenance selection/final retirement using the existing admission gate and profile reservation lock; recheck all origins under that boundary before proceeding, so a new admission cannot race a seemingly empty preflight.

P1 guarantees same-compatible-build Gateway recovery, not seamless holder upgrades. Keep existing update/rollback block/wait with live **or unresolved** Remote shells; make the blocking reason and manual stop action clear. Keep managed Runtime retirement/admission checks untouched. Validate a minimal private holder/catalog format and feature identifier before accepting an attachment. An older gateway that cannot manage these holders must not be activated by controlled rollback until terminal cleanup is proven, or a verified compatibility path exists. Do not delete a referenced active build/socket, skip a managed-work guard or force-kill shells to upgrade. Later measure demand for transparent compatible Gateway build replacement; no independent protocol-version negotiation framework in P1.

## 7. Remote experience

Reuse the existing navigation and mobile style.

- **Hosts:** existing directory with clear selected Host/target, connection evidence and pairing state. Unknown other-origin state remains honest. A device may revoke a grant only through its permitted/local path; forgetting a bookmark does not revoke it.
- **Work:** current Runs, Needs You, participants, decisions and Code. Current host/target remains visible; retain scoped drafts. Switching detaches views, never changes work ownership.
- **Terminals (P1):** existing Terminal entry becomes a list with New, attach and explicit Stop. Show title/worktree and actual live/stopping/exited/unavailable state, not an invented agent status. Ordinary Back detaches. Example: on Host A use two shells in the same project, switch to Host B, return and reattach the same first shell with existing output while agent work and second shell continue.
- **Chats (P2):** actual Conversation browsing and explicit work links using existing records, only after production rollout. Group Chats and Terminals if useful to users; no universal Session database, generic creation facade or empty placeholder Chats surface.

A single trusted client that directly maintains independently authenticated connections to several hosts could later aggregate read projections and route actions explicitly. Evaluate only when origin navigation is insufficient. It requires a separate credential/origin threat model; no central broker, permissive CORS or arbitrary reverse proxy as a shortcut. No cross-host scheduling follows from aggregation.

## 8. Implementation sequence and verification gates

A separate reviewable PR per increment; no production code changes in this RFC. Prefer editing existing modules over introducing files; names below are boundaries and entry points, not a mandatory directory tree.

| Priority | Increment | Acceptance / constraints |
| --- | --- | --- |
| P0 | Host descriptor + scoped routing + existing directory/status, retain Device wire/storage names | No Runtime/schema change; two Hosts and multiple targets per Host with independent Pairings; correct legacy behavior; malformed/reset/mismatched identity rejects writes; cross-origin state stays isolated. |
| P1a | Independent terminal reservation/holder, private inventory and existing local owner stop; single attachment, current snapshot and input, fresh grant check | Real PTY continuity through detach and same-build Gateway restart; two same-cwd shells, exact input/stop, bounded quota and request ambiguity; no duplicate process/command; revoked/expired grant with Gateway absent; no extra daemon/db or native pane regressions. |
| P1b | Terminal list/UI, verified reconnect, local/admin shutdown split and inventory-backed maintenance, rollback docs | Mobile host switch/detach/reattach; exact stop; update/rollback blocks with verified or unresolved live holders; gateway transport-only shutdown vs explicit admin stop; no weakening existing managed work. **P1 ships only once both increments pass combined security/lifecycle gates.** |
| P2 | Expose existing independent Conversation after production activation and owner admission | No parallel chat store; exact history/receipts, busy/idle resume and work/follow links; preserve governance and read semantics. Separate deployment/schema/interaction change as required by the existing Conversation rollout. |
| P3 (optional, not a release promise) | Assess true unified cross-host client, compatible live holder build handover or cross-pairing sharing only on demand | Separate design and threat model; no cross-host task dispatch or new orchestration dependencies. |

Migration/rollback: keep old bookmark URL/pairing format and legacy scope behavior; new Host identity is additive and existing bookmarks remain unverified until authenticated. P1 uses capability admission for new terminal actions, legacy clients either continue safely against their existing flow or are explicitly refused unsupported operations; never silently reinterpret open as attach. Existing Gateway-owned live shells cannot be converted in place, so finish/explicitly close them before switching. New detached holders must be safely cleaned before controlled rollback to an unaware gateway; do not activate an old build that cannot manage live holders. P2 follows its own existing schema migration, not a Remote initializer.

### Verification matrix (extend existing tests)

- `tests/remote.test.ts`, `tests/remote-host.test.ts`, `tests/remote-tailscale.test.ts`, `tests/remote-web.test.ts`: two installations with equal local IDs, different origins on one Host, identity persisted across restart/build, mismatched/reset Host, stale target/worktree, expired/revoked Pairing, invalid/missing registry, credential stays same-origin, legacy clients and stale callbacks. Check grants derive from bearer, not Pairing ID supplied by client and no cross-target visibility. The selected host's health is not borrowed from another bookmark.
- `tests/terminal.test.ts` plus existing Remote lifecycle tests: use real PTYs and distinct output/process sentinels for two same-cwd holders; proof of same process after Gateway restart while detached past five minutes; clean detach, timeout, explicit stop and second attachment denial; stale generation, duplicate/uncertain input, delayed ack, wrong target/Pairing, duplicate create, crash between reserve/spawn/ready or response, pending quota under concurrent creates, lost socket but possible live holder, reused PID and malformed descriptor. No duplicate process on uncertain recovery, no stale record deletion of a live holder, no raw input replay. Bound resources and test local stop even without Gateway.
- Security and maintenance gates: revoke/downgrade/expiry/re-pair with disconnected Gateway (fresh registry not cached), race with attach/input/create, reject protected output after revoke, stop state verified separately from grant revocation, explicit admin stop vs transport loss, previous build rollback blocked for live/unresolved holders including after Gateway restart. Preserve managed Run and native pane checks. Real PTY/recovery tests are required; inject time only for time-based edges. No guarantees about detached OS subprocesses beyond PTY ownership.
- `tests/conversations.test.ts`, `tests/session.test.ts`, `tests/runtime.test.ts` in P2: enforce owner bridge and scoped address, independently observed read positions, exact receipts, native scope/session uniqueness, busy attach vs idle resume, external conflict, explicit work/follow links to correct Run and no accidental dispatch/publish. Preserve existing fresh context and governance checks.
- Mobile acceptance: pair two Hosts independently, open two shells and a managed Run on A, switch to B and back, verify shell screen/PID and managed work continued, stop only one Terminal. Pair another browser and verify original private shells not exposed. Revoke original Pairing on host: original remote shells stop, unrelated work/Pairings unaffected. State limits of origin aggregation and snapshot rendering honestly.

Implementation PRs must follow repository [AGENTS.md][fleet-agents] test policy (format/typecheck/lint, focused offline and relevant real terminal/recovery/security tests). This document is a proposal only; it does not claim tests were run or a migration implemented.

## 9. Explicit simplifications, invariants and follow-ups

- **No new Host service or global Host database.** Stable installation ID, existing origin bookmarks, existing target scope and existing Pairing records are sufficient. Terminology is not a refactor mandate.
- **No new generic Session abstraction.** Conversation, native Session, governed work and independent Terminal have different state machines and authority. No agent message transport via shell keys.
- **No extra execution or discovery daemon.** Host-owned detached shell holder per PTY; reservation descriptors indexed by the existing terminal adapter, not a second holder-written catalog. Start with single attach, bounded screen snapshots, no deltas/history DB. No changes to native pane identity.
- **No relaxed authorization for convenience.** Pairing is not a permanent user ID or Host identity. Existing scopes, expiry and grants remain authoritative; holder revalidates fresh persisted evidence and stops on invalid grants. Host-local admin can stop even after Gateway loss. Arbitrary shell commands are not made safe by logical resource scoping.
- **No version/maintenance overengineering.** Keep existing update/rollback guards on occupied/unknown shells; distinguish normal detach and explicit shutdown. Seamless multi-version upgrades, cross-device handover, live all-host aggregation, ACP protocol changes, SSH/tmux management and cross-host orchestration are separate potential work, not P0/P1 requirements.
- Implementation details to settle in the scoped implementation PR: private reservation/holder locator format, bounded stale reservation/receipt policy, safe Host reset CLI, local cleanup command shape, attachment lease interval, test-supported caps. Architectural authorities, safety rules and release gates above are decisions, not deferred to implementers. No unproven identity, no implicit spawn upon attach/retry, no stale input and no stale cached authorization.

## Source index

All source links pin the inspected revisions. The review also checked the current Gateway shutdown, device-registry and maintenance paths against main. The comparisons describe observed code; proposed fields, operations and phases above are not current API commitments. See [current Fleet design][fleet-design] and [Remote guide][fleet-remote] for shipped behavior.

[fleet-remote]: https://github.com/gtchaos/coding-fleet/blob/4e3f04256c42469c586e093217b51d328aa3cec5/docs/remote.md
[fleet-design]: https://github.com/gtchaos/coding-fleet/blob/4e3f04256c42469c586e093217b51d328aa3cec5/docs/design.md
[fleet-agents]: https://github.com/gtchaos/coding-fleet/blob/4e3f04256c42469c586e093217b51d328aa3cec5/AGENTS.md
[fleet-devices]: https://github.com/gtchaos/coding-fleet/blob/4e3f04256c42469c586e093217b51d328aa3cec5/src/remote/devices.ts
[fleet-control]: https://github.com/gtchaos/coding-fleet/blob/4e3f04256c42469c586e093217b51d328aa3cec5/src/remote/control.ts
[fleet-server]: https://github.com/gtchaos/coding-fleet/blob/4e3f04256c42469c586e093217b51d328aa3cec5/src/remote/server.ts
[fleet-actions]: https://github.com/gtchaos/coding-fleet/blob/4e3f04256c42469c586e093217b51d328aa3cec5/src/remote/access.ts
[fleet-host]: https://github.com/gtchaos/coding-fleet/blob/4e3f04256c42469c586e093217b51d328aa3cec5/src/remote/host.ts
[fleet-shell]: https://github.com/gtchaos/coding-fleet/blob/4e3f04256c42469c586e093217b51d328aa3cec5/src/remote/terminal.ts
[fleet-pane]: https://github.com/gtchaos/coding-fleet/blob/4e3f04256c42469c586e093217b51d328aa3cec5/src/terminal/host.ts
[fleet-pty]: https://github.com/gtchaos/coding-fleet/blob/4e3f04256c42469c586e093217b51d328aa3cec5/src/terminal/pty.ts
[fleet-observe]: https://github.com/gtchaos/coding-fleet/blob/4e3f04256c42469c586e093217b51d328aa3cec5/src/runtime/rpc/methods/runs/observe.ts
[fleet-remote-rpc]: https://github.com/gtchaos/coding-fleet/blob/4e3f04256c42469c586e093217b51d328aa3cec5/src/runtime/rpc/methods/runs/remote.ts
[fleet-session]: https://github.com/gtchaos/coding-fleet/blob/4e3f04256c42469c586e093217b51d328aa3cec5/src/runtime/rpc/methods/sessions.ts
[fleet-conv-schema]: https://github.com/gtchaos/coding-fleet/blob/4e3f04256c42469c586e093217b51d328aa3cec5/src/store/db/schema/create-conversation-tables-sql.ts
[fleet-conv]: https://github.com/gtchaos/coding-fleet/blob/4e3f04256c42469c586e093217b51d328aa3cec5/src/store/db/conversations.ts
[orca-host]: https://github.com/stablyai/orca/blob/aae9a153172be3ef577297eb7ec9ad39b1ac0fba/src/shared/execution-host/execution-host.ts
[orca-registry]: https://github.com/stablyai/orca/blob/aae9a153172be3ef577297eb7ec9ad39b1ac0fba/src/shared/execution-host/execution-host-registry-entry.ts
[orca-mobile-host]: https://github.com/stablyai/orca/blob/aae9a153172be3ef577297eb7ec9ad39b1ac0fba/mobile/src/host-catalog/host-profile.ts
[orca-mobile-store]: https://github.com/stablyai/orca/blob/aae9a153172be3ef577297eb7ec9ad39b1ac0fba/mobile/src/host-catalog/host-store.ts
[orca-instance]: https://github.com/stablyai/orca/blob/aae9a153172be3ef577297eb7ec9ad39b1ac0fba/src/main/runtime/host-instance-identity.ts
[orca-env]: https://github.com/stablyai/orca/blob/aae9a153172be3ef577297eb7ec9ad39b1ac0fba/src/main/runtime/environments/saved-runtime-environments.ts
[orca-session]: https://github.com/stablyai/orca/blob/aae9a153172be3ef577297eb7ec9ad39b1ac0fba/src/main/runtime/agent-session/records/agent-session-record-store.ts
[orca-lease]: https://github.com/stablyai/orca/blob/aae9a153172be3ef577297eb7ec9ad39b1ac0fba/src/main/runtime/agent-session/records/agent-session-record-leases.ts
[orca-run-bind]: https://github.com/stablyai/orca/blob/aae9a153172be3ef577297eb7ec9ad39b1ac0fba/src/main/runtime/orchestration/db/runs/run-binding.ts
[orca-run-rpc]: https://github.com/stablyai/orca/blob/aae9a153172be3ef577297eb7ec9ad39b1ac0fba/src/main/runtime/rpc/methods/orchestration/runs/runs.ts
[orca-assignee]: https://github.com/stablyai/orca/blob/aae9a153172be3ef577297eb7ec9ad39b1ac0fba/src/main/runtime/rpc/methods/orchestration/chat-assignee-admission.ts
[orca-run-schema]: https://github.com/stablyai/orca/blob/aae9a153172be3ef577297eb7ec9ad39b1ac0fba/src/main/runtime/orchestration/db/schema/create-core-tables-sql.ts
[orca-graph]: https://github.com/stablyai/orca/blob/aae9a153172be3ef577297eb7ec9ad39b1ac0fba/src/main/runtime/orchestration/db/schema/create-graph-tables-sql.ts
[orca-replay]: https://github.com/stablyai/orca/blob/aae9a153172be3ef577297eb7ec9ad39b1ac0fba/src/main/runtime/rpc/methods/terminal/terminal-subscribe-binary-resume.ts
[orca-input]: https://github.com/stablyai/orca/blob/aae9a153172be3ef577297eb7ec9ad39b1ac0fba/src/main/runtime/rpc/methods/terminal/terminal-input-sequence-ledger.ts
[omt-holder]: https://github.com/oh-my-term/oh-my-term/blob/a67f709b2cb5bd56edbc48167f4b7812dc5b9aa0/docs/guides/omtc-holder.md
[omt-catalog]: https://github.com/oh-my-term/oh-my-term/blob/a67f709b2cb5bd56edbc48167f4b7812dc5b9aa0/crates/omtc/src/device_catalog.rs
[omt-pool]: https://github.com/oh-my-term/oh-my-term/blob/a67f709b2cb5bd56edbc48167f4b7812dc5b9aa0/crates/omtn-desktop/src/device_pool.rs
[omt-proxy]: https://github.com/oh-my-term/oh-my-term/blob/a67f709b2cb5bd56edbc48167f4b7812dc5b9aa0/crates/omtn-desktop/src/ws_proxy.rs
[omt-devices]: https://github.com/oh-my-term/oh-my-term/blob/a67f709b2cb5bd56edbc48167f4b7812dc5b9aa0/web/src/js/devices.js
[omt-history]: https://github.com/oh-my-term/oh-my-term/blob/a67f709b2cb5bd56edbc48167f4b7812dc5b9aa0/web/src/js/acp_history_cache.js
[omt-acp]: https://github.com/oh-my-term/oh-my-term/blob/a67f709b2cb5bd56edbc48167f4b7812dc5b9aa0/crates/omtc/src/acp/session/persistence.rs
[omt-license]: https://github.com/oh-my-term/oh-my-term/blob/a67f709b2cb5bd56edbc48167f4b7812dc5b9aa0/LICENSE
[fleet-workbench]: https://github.com/gtchaos/coding-fleet/blob/4e3f04256c42469c586e093217b51d328aa3cec5/src/remote/web/workbench.js
[fleet-maintenance]: https://github.com/gtchaos/coding-fleet/blob/4e3f04256c42469c586e093217b51d328aa3cec5/src/remote/maintenance.ts
[fleet-supervisor]: https://github.com/gtchaos/coding-fleet/blob/4e3f04256c42469c586e093217b51d328aa3cec5/src/remote/supervisor.ts
