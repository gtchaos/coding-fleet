# RFC: Fleet Remote — multi-host and session ownership

- **Status:** Proposed (documentation only)
- **Date:** 2026-12-30
- **Scope:** Fleet Remote host selection, agent conversations, and independent shell PTYs.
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
| Host selection | [Remote guide][fleet-remote] and [control][fleet-control]: HTTPS origin bookmarks; one gateway per local user profile; configured project origins and ports. Switching navigates to another origin. | Real installation identity, target distinction and explicit lifecycle/status; keep isolated origins. |
| Pairing | [Device registry][fleet-devices]: credential digests; scoped to origin and canonical workspace identity; short-lived single-use offer, 30-day device validity, selected grants. [Gateway][fleet-server] and [Remote RPC][fleet-remote-rpc] recheck access. | Do not turn a host bookmark into a credential, or share bearer tokens across origins. |
| Managed agent work | [Runtime observation][fleet-observe], [session RPC][fleet-session] and [design][fleet-design]: shared host-local Runtime with persistent Run state, independent client read cursors, attach/resume and owner admission. | Reuse those projections and operations; no Remote-specific copy of work history or dispatch. |
| Agent conversations | [Phase-0 conversation schema][fleet-conv-schema] and [store][fleet-conv] already model owner, workspace, route, native scope/session, items, work/follow links, send receipts and a single active turn. The schema explicitly is **not installed by the deployed initializer**. | Integrate only after the existing conversation rollout is ready. Do not introduce another Conversation/AgentSession database or imply production support. |
| Embedded native terminals | [Terminal host][fleet-pane] runs a detached CLI/PTY, holds its parsed screen, verifies private socket directory and permits a single attached client; native pane identity is checkout/tool or Run/attempt. | Reuse its process/socket/screen primitives, not its launch identities or automatic launch-on-attach path. |
| Independent Remote shell | [Remote actions][fleet-host] own [shells][fleet-shell] in the gateway, keyed by device; one shell, 80x26 text snapshot, input sequence, five-minute contact timeout, close on revoke and gateway shutdown. | Multiple addressable shells, detached lifetime, reconnect, explicit stop, bounded resource policy and authorization independent of connection. |
| Security | [Remote allowlist][fleet-actions] separates terminal from chat, projects, decision, approval and publication; shell grant is full host-user OS access and excluded from allow-all. | Preserve that separation and the high-risk grant; never use shell to bypass managed agent reservations or publication policy. |

Fleet already has the expensive parts: shared execution control, persistence, native session ownership and a detached terminal host pattern. The largest new lifecycle gap is **the independent Remote shell**, not managed Runtime work. The other gap is identity and navigation across hosts, not connectivity plumbing.

## 3. Target architecture

```text
Client (TUI / Remote PWA)
  Host catalog (client-side metadata; switch target explicitly)
       |
       +-- Host A / authorized HTTPS origin --> Remote gateway A
       |                                          |
       |                      +-------------------+------------------+
       |                      |                                      |
       |                 existing Runtime A                 shell holder(s) A
       |              Conversations*, Runs, Tasks,        independent PTYs, screen,
       |              Attempts, Native Sessions,          leases/receipts, metadata
       |              decisions, delivery                 (private local sockets)
       |                      |                                      |
       |                  native agents                             shell
       |
       +-- Host B / independently paired origin --> same layout on B

* Conversation production availability follows the existing rollout.
```

- Each host is authoritative for admissions, execution, process identity, status, history and receipts. A client owns only navigation, drafts and read/subscription state; the gateway is a narrow, authenticated API, not a session owner or scheduler.
- Reuse the existing connection (HTTPS actions and SSE observations), gateway supervisor, per-origin registry and Unix-socket trust model. No new networking layer. Pair to a host through the existing Tailscale/HTTPS path or an already supported authenticated origin.
- Independent shell holders can live under the terminal layer outside the Runtime job scheduler. Use the [existing native PTY binding][fleet-pty] and screen parser. Share small process/socket utilities only where their security and behavior agree. Do not route independent shell creation through leader/worker dispatch.
- Planned changes must not weaken existing Run/Task/Attempt checkouts, admission, review, regression or publication. The RPC action names below describe proposed semantics, not a new public generic RPC.

## 4. Host catalog and target identity (P0)

### 4.1 Vocabulary and storage ownership

| Entity | Identity and authority | Lifetime |
| --- | --- | --- |
| Host | Opaque installation/profile ID, generated once on host, held in private Fleet profile storage. Not hostname, IP, DNS, SSH target, URL or physical-machine identity. | Across gateway and compatible Runtime restarts. Rotate on explicit identity reset or clone provisioning; do not deduplicate unverified installations. |
| Client host profile | Client-local profile ID, label, canonical HTTPS origin, last verified Host ID, last successful contact, cached capability/compatibility indication. | Client metadata; may be renamed, forgotten, exported/imported **without credentials**. Offline entries remain listed. |
| Target | Host ID + authenticated existing workspace/origin scope. Host reports an opaque scope reference, not a client-supplied path. Worktree selected by existing checked tree identity. | A scope change invalidates old selections; a different origin remains a distinct authorization boundary even if same host. |
| Device pairing | Existing scoped device ID and token digest/grants on host; browser credential scoped by origin. | Existing TTL/re-pair/revoke policy. Never use a bookmark as authorization. |

Generate a stable host ID once via an atomic, private, existing profile storage convention; do not generate per gateway, workspace, or network. Keep this separate from the current device ID and process/build identity. No change to the existing settings format unless needed for an explicit identity reset; do not store rapidly changing health there. A cloned profile copied with credentials is security-sensitive: provisioning must reset host identity and invalidate copied pairings before serving it; document this limitation rather than promising hardware-level uniqueness. A reset is a deliberate local owner operation; fail closed on malformed identity. Host name is a label. Neither ID nor HTTPS alone replaces pairing.

Reuse the existing `scope()` computation and registry on the host, including origin, canonical directory and home identity. Add a minimal authenticated descriptor to the existing snapshot/status path (installation ID, target reference, label/platform if available, protocol features/build). No unauthenticated inventory endpoint, no raw machine identifiers, no secrets in the descriptor. Read-only devices can see only their already authorized target. Bind every operation to the active origin, verified host and revalidated target; a target mismatch must not fall back to the current checkout.

### 4.2 Connection and UX

1. Keep **More → Hosts**, evolve bookmarks to a small catalog. Add host by HTTPS origin, navigate to it, pair there, and confirm its authenticated identity. The current host and target stay visible on Work, Sessions and Terminal screens. Prefer one's known reachable Tailscale address; do not probe arbitrary networks.
2. Distinguish `not paired`, `connecting`, `online`, `offline / last seen`, `access expired/revoked`, `incompatible`, and `identity changed` for the *selected target*. Offline and never checked must not look online. Connection transport status is not agent/process health. Show last-known values as stale; do not invent live health for unopened origins.
3. Changing label, selecting another host, disconnecting, or closing a tab never stops work. Forgetting a client bookmark is not host-side revocation, and revoking one device is not deleting a host. Provide the existing host-side revoke path; keep local forget/re-pair explicit. A different endpoint requires pairing under that origin and verifying the host. If a known origin reports a different Host ID, freeze sends and stop its subscriptions, show the mismatch and require explicit repair/new profile. Do not move credentials, pending writes, native session IDs, or drafts to a different target automatically.
4. PWA storage is origin-scoped. P0 is a **home-origin host directory**, not a multi-host transport: users can keep a chosen home tab and open each paired host independently; use existing bookmark navigation and local metadata in each origin. The destination origin records its own authenticated Host ID and pairing status. The home origin cannot inspect that storage: its other-origin entries remain bookmarks with unknown/unverified status unless they have separately obtained trustworthy evidence. A user can still rename, switch and forget them from the home directory. No callback or metadata import is treated as proof of pairing. There is no claim of automatic cross-origin catalog synchronization, cross-origin token reuse, active health polling across all hosts, or an all-host session inbox. Metadata-only export/import is optional after the core flow (no credentials, no private paths/history, no use as a trust proof). Never put bearer tokens or pairing codes in a switching URL; do not relax CORS or embed another origin to make a dashboard.
5. Keep project/workspace origins and credentials as today. Host A may expose project X and project Y via independent targets without those target grants becoming interchangeable. Selecting a host does not imply selecting a different repository or mutating the host's default checkout. A multi-profile native or browser client that can directly maintain separate valid host connections is a potential later UX, not required to ship P0.

P0 requires descriptor identity plus client routing/status changes and tests, not a new system-wide host registry on the server. Existing bookmarks migrate as unverified metadata; never silently bind a legacy bookmark to a different verified host. Pairing continues to work with older gateways using the existing flow, but new identity-dependent actions are disabled until supported. No breaking reinterpretation of old IDs.

## 5. Session model (P1, then Conversation rollout)

### 5.1 Keep three lifetimes separate

| Record | What it means | Owner / relation |
| --- | --- | --- |
| Conversation (proposed surface over existing phase 0) | Stable Fleet conversation address and durable user-facing text history. | Host-local existing Conversation store; owner, workspace, route; optional bound native Session. |
| Session (existing Fleet glossary) | A provider CLI's conversation/context, identified by native scope + provider session ID; its live controller may change. | Existing native reservation and provider history. Never identify it by tool name, UI tab or PID alone. |
| Run / Task / Attempt / dispatch | Governed collaboration, required work and a particular execution attempt/claim. | Existing host Runtime. A Run can be linked via explicit work; follow-up refers to the exact linked Run. Not a shell and not a client connection. |
| Terminal | Independently created OS shell PTY with stable Fleet terminal ID, separate from an embedded native agent pane. | Host-side holder; no Run/Task/Attempt/native agent ID. |
| Attachment / connection | Ephemeral viewer or input authority for one of the above. | Client; scoped grant and generation. Dropping it is not process termination. |

A native Agent Session may itself use a PTY or structured transport. That is an implementation choice behind the existing native-agent route, not a reason to make the new Terminal API a universal agent interface. ACP, provider-specific structured APIs and native CLI execution can coexist behind Fleet's current adapters; prefer structured routes where already supported, never execute programmatic agent prompts by faking shell keys.

In P1 the existing Remote work view remains the real source of Run and participant information; add access to independently managed terminals, not a second registry of managed agents. Opening or selecting a Run/participant continues to use its existing snapshot/history/decision admission. Standalone native CLI panes continue following current local behavior; exposing arbitrary external native panes or arbitrary provider transcript imports to Remote is outside P1. In P2, after the existing Conversation design is active in production, add a Sessions/Chats view backed by that store and explicit linked-work operations. Until then, do not label Run history as a new standalone agent conversation or change when a Run is created.

### 5.2 Agent conversation and work (P2, dependent on existing rollout)

Orca's useful distinction is that a stable chat can be assigned work; a Run coordinates the work and dispatch binds a specific assignee. Fleet already has the beginnings of this separation in phase 0. Use only that path:

- Address the existing Conversation by host + authorized target + conversation ID. Use its authoritative owner and route checks, `UNIQUE(native_scope,session)`, queue/receipt and active-turn rules. The owner is a server-admitted principal, not a browser-supplied string or hostname. A Remote pairing does not automatically become a Conversation owner or gain access to another owner's history. Define and test the owner-to-pairing bridge in the Conversation rollout; no permissive default or cross-origin owner inference.
- Resume First: attach to an exact live owner if support exists, observe a busy protocol turn, then resume confirmed idle context through the existing exclusive native reservation; otherwise show unavailable/needs action. New conversation creates a fresh route binding; fork is explicit, not implicit recovery. External provider /resume may conflict; best-effort external-process detection is not a global lock.
- Preserve request receipts and the distinctions between queued, accepted by the native route, completed, refused, and uncertain/mismatch. A receipt that the host stored a prompt is not proof the model received or executed it. Reconnect checks receipts/history rather than resending a user message under a new ID. Keep per-client read position and owner read semantics separate as already designed; observe must not mark the owner's conversation read.
- Use existing `work` linking and `follow` targeting semantics, not a new Run/Chat/Dispatch hierarchy. A work item explicitly links one Run; a follow-up targets that exact still-valid link. Keep fresh native sessions for new managed leader/worker assignments and existing Run/Task/Attempt fencing. Unlike Orca's coordinator rebinding, do not adopt implicit reuse or migration of managed sessions across Runs. Never allow a Remote host switch to rebind a coordinator.
- Only enable independent Chat when its production migration, owner policy, native route lifecycle, receipts and end-to-end tests are complete. Any intentional change to the current first-message-creates-Run contract needs its own implementation change and update to AGENTS.md, glossary, guide and design. This RFC leaves the deployed behavior intact and is subordinate to that rollout. P0/P1 do not depend on it.

## 6. Independent terminal management (P1)

### 6.1 Minimal host-side changes

Today the gateway uses a Map keyed by device; switching worktree requires closing the shell; a five-minute absence or gateway exit destroys it. Change the owning identity from device to **terminal ID**, and keep the device as an authorization/ownership binding. Create multiple terminals per authorized target, including two in the same worktree. Each has its own PTY/process/screen, input sequence and lifecycle. No sharing of agent-owned PTYs.

Reuse `src/terminal/pty.ts`, `screen.ts` and the detached private-socket pattern in `host.ts`. First extract only proven common primitives (optional if no duplication or unsafe generalization); keep a distinct shell launch path using the current cleaned host environment and shell command. Do not overload `Target.name` with a magic agent/tool name, reuse a worker socket key, or call `connectTerminal()` to attach a shell: its missing-address path may create a new native CLI. A shell holder must explicitly authenticate its expected terminal identifier/generation over a private local socket before accepting an input or stop. Reused PID alone is not proof of ownership.

Prefer a small per-terminal detached process like existing native panes, not a new global OMT-style daemon or a supervisor-of-supervisors. Store shell descriptors in one bounded private Remote catalog (existing Remote directory, atomic update/lock conventions; **not** another service or database). The catalog is a discovery/index, not proof of a live PTY; live holder is authoritative for process identity, screen, input and exit. Document one writer/atomic reconciliation ownership before implementing it; gateway restart must re-open the catalog without creating competing holders. Reuse old device registry as authority. Helpers must be local and narrow, not a publicly reachable shell socket.

The minimal persistent descriptor: terminal ID, authenticated original target scope, owner pairing ID, checked worktree identity (or checked workspace root), display label, creation time, holder identity/generation, last known state and optional exit code/time. Keep no command history database, raw env, credentials, token or unbounded terminal logs. Store private metadata only, and show it only to authorized viewers. Shell contents and history are not agent conversation entries. Retain the most recent bounded screen/scrollback in the live holder; do not promise raw transcript or persistent PTY replay after host death.

Initially allow a small bounded number (proposed default eight live independent terminals per host profile, with a per-device cap no greater than that) and bounded viewport, input, pending requests and screen/scrollback memory. Measure usage and choose existing limits where sufficient. New creation refused at cap; don't kill unrelated sessions to make room. No five-minute contact expiry for healthy detached terminals; optional explicit owner retention policy is future work. Bound closed/lost descriptor retention (proposed 24 hours and 64 records per profile); preserve live records, prune finished records only. The values are starting proposals, not CLI defaults yet.

### 6.2 Narrow actions and semantics

Extend the existing authenticated terminal action (or a small adjacent typed action group), not the browser's access to arbitrary Runtime RPC. These are logical operations, with precise wire shape to be decided in the implementation PR:

| Action | Required admission and effect |
| --- | --- |
| list | Current paired target with terminal grant; return only permitted descriptors in that target. |
| create | Explicit request ID + exact authorized target/worktree; validate live scope, grant, maintenance admission and quota under the host's mutation boundary. Reserve terminal ID and receipt before spawn; retries resolve same ID. If spawn outcome unknown, reconcile or tell the user, never silently create a second shell. |
| attach/read | Exact terminal ID and expected target; verify holder identity. Return authoritative current state/screen, holder generation and output revision. No implicit creation or resume-by-name. |
| input/resize | Exact terminal ID + valid writer fence + next input sequence (for input) and holder generation; revalidate grant/scope at write boundary. Resize is bounded and writer-only; read-only viewers cannot change another terminal's viewport. |
| detach | Release only client's attachment and input authority, with inflight write settlement fenced. Keep process and descriptor alive. |
| stop | Explicit confirmed intent, exact ID/holder generation and authorization. Wait for observed exit or report stopping/unknown; never kill by a stale PID or unrelated name. |
| forget | Remove an already exited/lost record only; doesn't terminate a live terminal. Can defer UI until bounded history is implemented. |

For first release only the **creating paired device** may attach/list/control its shells remotely; no sharing of device-private shells with other paired devices, including a differently paired origin on the same host. The local host owner retains existing OS authority and must have a documented way to list/stop authorized holders through existing local host control/maintenance, including orphan cleanup. This avoids introducing another role system. A stolen terminal ID isn't a grant. Re-pairing currently replaces the device ID: P1 deliberately does not implicitly inherit that device's terminal ownership. Make this explicit before applying a pairing replacement; stop affected remote-owned terminals under the old grant revocation policy. Later, only explicit owner-approved transfer with fencing could permit handover; not part of P1.

Enforce exactly one writer per terminal, using a holder-side attachment ID + monotonically fenced generation. Second client on the same pairing is refused writing while the first owns the lease; read-only attach may be deferred to simplify P1. Release on disconnect/short bounded lease expiration, not terminal expiry. A stale connection cannot write after detach or takeover. Pending input is settled/fenced before new writer admission. Don't auto-takeover from another active client. Preserve current managed-agent reservations; this writer lease applies only to independent shell PTYs.

### 6.3 Reconnect and failure semantics

```text
creating -> running -> stopping -> exited
    |          |           |
    +----------+-----------+--> lost (holder identity cannot be proven)

attachment: detached <-> viewing/writing (separate; never a run state)
```

- Transport loss, phone backgrounding, tab reload, switching projects/hosts and gateway restart are detach events, not shell stop. Host/holder death may lose the running process. On recovery, reconstruct the catalog by proving holder identity (private socket handshake and original terminal generation, not a PID check alone). If it cannot be proven, report lost/unavailable; don't claim an exit code or resume automatically. A fresh shell is a new ID and explicit user action. Preserve existing managed Runtime restart guards for managed work.
- Start with a bounded full parsed screen snapshot and monotonic revision, not a binary terminal protocol, raw VT replay or a new browser terminal emulator. On attach read the latest snapshot for that holder generation; discard stale frames from older connection/holder/target. Coalesce slow viewers to latest screen. An output-gap delta stream is optional only if measurement demands it; a generation change always invalidates the cursor. No claim of complete terminal history or full TUI parity on the phone. Existing screen/parser should be reused; size negotiation may be added within existing bounds after lifecycle is correct.
- Input sequence belongs to holder + writer generation; duplicate requests return previous known receipt without writing again. Bound receipt retention; if an ack cannot be resolved from the holder, or sequence history or generation cannot be established, report delivery unknown and do not automatically replay the bytes. A shell write acknowledgement does **not** mean the shell command succeeded. Unknown input requires inspect/explicit user action, which is safer than executing `rm` or `git push` twice. No silently queued input cross host, target, terminal or writer generation. Discard old transport callbacks on switch.
- Revocation/expiration/grant downgrade is not network loss. Preserve today's security behavior: remove viewer/writer access immediately; close remote-created shells owned by the revoked or expired pairing, including old pairings replaced by a new device; no silent survival on permission removal. The holder must independently check the original scope's persisted device registry for active terminal grant (and scope identity), at attachment/input/resize/stop admission and periodically while detached. Use the existing validation policy in a read-only helper, don't give holders registry mutations or the bearer token. Fail closed on corrupt/unavailable registry or target mismatch: deny input immediately and close ownership-invalid shells. Gateway revocation acknowledges completion or reports pending stop; detached holders must process revocation even when no gateway is running. Bound periodic detection and test it. Host-local owner can still stop them. Stopping the PTY cannot guarantee killing every independently detached OS subprocess; document that existing limitation.
- Gateway upgrade must check holder compatibility and catalog schema before retiring the gateway. Keep compatible running holders; reject or wait on an incompatible upgrade that would require killing them, and clearly report the impact. Distinguish gateway stop/restart/upgrade from an explicit administrative stop-all-shells operation and from Runtime retirement. Amend current maintenance checks only for the demonstrated independence of shell holders, never bypass active work or approval checks. Explicit shutdown/destructive upgrade still requires host owner consent. Host reboot, holder crash, deleted target and unsupported/incompatible state do not guarantee a live PTY; no auto-recreation. Rollback to old gateway while new detached shells still exist requires closing them explicitly or a verified compatibility path, not leaving uncontrolled processes.

This is a limited availability/security trade-off: longer-lived processes are intentional only while their original grant remains valid and bounded resources permit it. No public relay, password vault or secret caching is needed.

## 7. Remote UX and shared contracts

Keep existing Remote navigation, style and mobile layout. Do not create another standalone terminal manager application.

- **Hosts:** selected host/target, last known state, pairing/access, known build, current maintenance impact; add/rename/switch/forget with clear distinctions from revoke. Existing HTTPS origin navigation is enough for P0; never present a merely cached other-target status as live.
- **Work:** Runs/Needs You/participants and existing Code/decisions. Host and target stay visible in detail and before sensitive actions. Switching target clears old subscriptions and disables submit until validated. Keep drafts per scoped identity, never move them or auto-send them.
- **Sessions:** within the selected host/authorized target, show two distinct sections when available: Chats (P2, actual Conversation data) and Terminals (P1). For P1 use the existing Terminal entry/list; do not create placeholder Chat data. Label statuses precisely (agent busy/waiting vs shell running/detached/exited/lost). Each shell has title, worktree, state, attach and stop, with a New terminal action. The currently open terminal is a view, not the sole shell. An ordinary close/back action detaches; destructive Stop is explicit. Users can work in shell A, observe agent B, and attach shell C without affecting any of them.

Host cards in the initial browser version are local metadata, not an aggregation server. The selected origin can provide real live lists. A future true unified client may aggregate *read projections* directly over separately paired trusted connections, with independent health, pagination, cache limits, capability checks, invalidation and per-host authorized mutations. This requires a dedicated design for browser-origin constraints and credential custody (e.g. a trusted local/native client reusing the same API); no permissive CORS, proxy arbitrary URLs, central password broker, or cross-host writes as a shortcut. Do not build this until the simple navigation proves insufficient. No workspace or Run-wide fleet orchestration semantics follow from aggregation.

## 8. Implementation sequence and acceptance gates

Each phase is a separately reviewable PR; keep this RFC as documentation only. Prefer changes to existing functions over new services. Update documented behavior only when shipped. The listed paths are entry points for a scoped diff, not mandatory rewrites.

| Priority | Deliverable | Likely existing code | Acceptance |
| --- | --- | --- | --- |
| P0 | Stable host/target descriptor; verified host profiles, host/target switching and connection state; pairing/mismatch safety | `src/remote/devices.ts`, `server.ts`, `control.ts`, `web/app.js`, existing status and test helpers | Two hosts/targets, separate pairings; compatible restart preserves identity; mismatch blocks writes; same-host different origins remain isolated; old gateway degraded safely. No Runtime or schema change. |
| P1a | Shell ID, multiple shells, detached holders, catalog, authorization/writer fences, bounded snapshot/receipt | `src/remote/terminal.ts`, `host.ts`, `access.ts`, `src/terminal/{host,pty,screen}.ts`, existing private control/maintenance | Two independent shells under one device; real PTY continuity through client and gateway restarts; exact detach/stop; revocation/expiry while detached; no accidental spawn/duplicate input. Existing native pane tests unchanged. |
| P1b | Remote terminal list, exact attach, new/stop, status, safe upgrade/reconnect and documentation | Existing Remote web UI, supervisor/maintenance, remote guide | Mobile switching and reload preserve process and drafts; no shell grant escalation; migration/rollback safe. Ship only when P1a lifecycle/security gates hold. |
| P2 | Agent Conversation browsing and explicit work links after existing phase-0 rollout | Existing Conversation store/Runtime/RPC, observe and client render | Real production migration and explicit owner admission; exact resume and one active writer; existing Run/Attempt governance remains intact; no duplicate history. Separate RFC/PR for any change to deployed first-message/Run contract. |
| P3 (optional) | Unified multi-host read catalog/client, explicit cross-device terminal handover if demanded | Reuse host descriptors and scoped read/operation contracts | Separate threat model for trust/credential custody, host and grant isolation, no silent pooled credentials. No commitment to multi-host dispatch/federation. |

Suggested rollback/migration: P0 must be additive to existing bookmark URLs and pairing registries; don't rotate keys merely for metadata. P1 should have a capability gate, keep old one-shell client compatibility or refuse unsupported actions explicitly, and avoid changing native pane identity. Existing live gateway-owned shells must be intentionally closed or allowed to finish before enabling new holders; they cannot be converted to detached holders in place. New holder deployment and rollback must be documented and validated from old and new builds. P2 migration is controlled by its own schema rollout; never install the isolated phase-0 tables from a Remote-only change.

### Verification matrix

Extend existing tests rather than replacing them; verify actual process and observable outcome rather than mocked internal calls alone.

- `tests/remote.test.ts`, `tests/remote-host.test.ts`, `tests/remote-tailscale.test.ts`, `tests/remote-web.test.ts`: host A/B with identical local IDs; origin/project switches; distinct grants/expiry; host ID mismatch, cloned/reset identity, target removed and stale callbacks; validate that credential never travels with bookmark; verify expired/revoked terminal grants cannot list, attach or input. Maintain default observation, approval, publication and project grant negative tests. Old gateway feature negotiation and wrong origin must fail closed.
- `tests/terminal.test.ts` + Remote lifecycle tests: real PTYs A/B on same device, identical cwd, different IDs/processes and output sentinels. Detach/reattach, leave phone offline longer than five minutes (use injectable time for timeout logic), kill/restart gateway and reattach same live holder/PTY process and screen, stop A without stopping B or a managed agent, enforce quotas, validate stale/reused PID/socket, destroyed holder, wrong target, wrong device, old writer generation, duplicate create/input, uncertain receipt and reconnect without replay. Exercise revoke, expired token/registry while gateway absent, grant downgrade, pairing replacement, terminal exit during detach, upgrade compatibility, rollback and local owner stop. Use bounded real PTY smoke tests for launch, disconnect, restart, process identity, stop and permission revocation; time/control injection only for otherwise slow expiry.
- `tests/conversations.test.ts`, `tests/session.test.ts`, `tests/runtime.test.ts`: P2 only, two clients observing without marking owner read, explicit owner bridge and cross-owner denied, exact receipt replay, busy attach vs idle resume, mismatched ownership and native scope, external resume conflict, work/follow exact linkage, new Run's fresh managed session, failed admissions and no accidental dispatch/publication. Verify current production path before enabling schema. Retain Run/Task/Attempt and governance regression gates.
- Mobile acceptance: pair host A and B (different origins); on A start a managed Run, open two terminals (one per different worktree or both in same worktree), run commands independently and retain different screen output; switch to B, return to A and reattach the same terminals, while Run continued. Close one view, verify it remains alive; explicitly stop one terminal, verify the others keep working; revoke one pairing on host, verify its terminals stop and other devices' work remains. State honestly when full-screen TUI or all-host live aggregation is not supported.

For implementation PRs, follow the repo's test policy (format/typecheck/lint plus focused offline tests and required real terminal/permission/recovery checks). Do not merge a lifecycle change with only UI snapshots or mocks. For this RFC, no source/test execution or migration is claimed.

## 9. Rejected shortcuts and open decisions

- **SSH/tmux as the core:** would duplicate connection/authentication and shift session identity and permissions outside Fleet. tmux remains an optional external tool, not a requirement.
- **Make all sessions Runs or all terminals agent sessions:** aliases the wrong lifetimes, forces ordinary shell into governance and increases risk of attaching to the wrong native context.
- **Make the gateway or browser the owner:** exactly the failure this proposal addresses; a connection is replaceable. Conversely, a holder is not a distributed Runtime and must not own agent scheduling.
- **Start all work on a single coordinator machine:** unnecessary for multi-host navigation and introduces another trust domain, cross-host consistency and failure dependencies. Consider Orca-style federated dispatch only for a separately justified use case.
- **Adopt an external PTY/ACP protocol or reproduce OMT:** existing Node PTY/headless screen and structured/native routes are sufficient; follow upstream ideas without importing their artifacts.

Before P1 implementation, confirm holder admission/callback details, catalog locking and orphan cleanup, host identity reset UX, exact shell caps/retention, and compatibility of gateway retirement with separately owned shells. The proposal favors device-private remote shells and stop-on-revoke over shared or indefinite shells. The first release intentionally does not provide all-host live aggregation, cross-origin credential persistence, cross-device handover or guaranteed process survival across reboot. These are explicit trade-offs for Fleet's current lightweight terminal-first architecture.

## Source index

All source links pin the inspected revisions. The comparisons describe observed code; proposed fields, operations and phases above are not current API commitments. See [current Fleet design][fleet-design] and [Remote guide][fleet-remote] for shipped behavior.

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
