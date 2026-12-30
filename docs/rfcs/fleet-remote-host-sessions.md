# RFC — PTY sessions in Fleet Runtime and multi-host access through Fleet Remote

**Proposed · 2026-12-30 · Design only**

## 1. Decision

**PTY session management is a core Fleet capability. Fleet Remote is one consumer.**

A user can start Fleet in a directory with no Run, open two independent shells, switch between them and a native agent, close Fleet, then return to the same live shells. This works with Remote disabled, no listener for HTTPS, no Pairing and no agent CLI login. The TUI is the first user interface. Internal CLI operations and Remote call the same Runtime operations.

The Runtime owns the terminal registry, admission, lifecycle operations and recovery. A detached Terminal Host owns the live PTY, its child process, screen and input attachment. This division lets a shell survive a client disconnect, Gateway replacement and Runtime idle exit. A new Runtime can verify and reconnect to the surviving process. A dead shell cannot be revived from its metadata.

Keep the existing native Session, Conversation and Run models. A shell requires only a valid workspace or worktree and an authorized caller. Creating it never creates a Run, contacts a provider, launches a worker or sends agent input. Work remains on its original execution Host when the user switches views.

## 2. Architecture

```text
Local TUI / internal CLI                   Remote web or mobile client
         |                                           |
         |                                   HTTPS + SSE, Pairing
         |                                           |
         |                                    Remote Gateway
         |                                           |
         +----------- private Fleet Runtime RPC -----+
                                  |
                   Fleet Runtime on the selected Host
                   |-- Native Sessions and Conversation*
                   |-- Orchestration (Run, Task, Attempt, dispatch)
                   +-- Terminal operations and PTY registry
                         |-- detached Terminal Host A -> shell A
                         +-- detached Terminal Host B -> shell B

* Independent Conversation support follows its own production rollout.
```

One logical authority per Fleet profile. [Runtime endpoints][fleet-endpoint] vary by installation, build and protocol, so more than one Runtime process may exist. Coordinate reservations across those processes. A shared TCP listener, a global server, a second database and a permanent PTY daemon are unnecessary for this proposal.

### Responsibility boundaries

| Component | Owns | Boundary |
| --- | --- | --- |
| Local TUI and internal CLI | Terminal picker, focus, drafts, local input and layout, diagnostics and recovery | Use Runtime operations. The TUI never opens a registry file. Preserve the [terminal-first project rules][fleet-agents]. |
| Host directory and Remote client | Origin bookmarks, selected destination and connection state, scoped views and drafts | No remote process state or cross-origin credentials in the directory. |
| Pairing and Access | Invitations, scoped grant, expiry, replacement and revocation via the existing [Device registry][fleet-devices] | Applies to remote operations. A local shell has no pairing dependency. |
| Remote Gateway | Authenticate the request, check origin and allowed fields, forward a typed call, gate output and cancel obsolete views | Remove the Gateway shell map, spawn path, idle timer and lifecycle decisions once migrated. Never expose a general RPC or private socket to a browser. |
| Runtime terminal operations | Workspace checks, access policy, create receipts, quota, listing, exact attach/detach/stop, reconciliation and maintenance inventory | One path for all clients. No Run lock, leader wake-up, agent reservation or background dispatch for a standalone shell. |
| Terminal Host | Actual PTY, child and exit evidence, screen, exclusive attachment, input ordering and remote grant enforcement when applicable | Keep running independently of clients and Runtime. Never issue credentials or run agent orchestration. |
| Native Session and Conversation | Provider context, native reservation, conversation owner, items and send receipts | Preserve existing native pane identities, role checks and recovery. A PTY-backed agent stays under native ownership. |
| Orchestration | Runs, tasks, attempts, dispatch, managed worktrees, decisions, review and delivery | Switching views or opening a shell has no effect on governance. |
| Maintenance | Runtime retirement, Gateway upgrades, rollback and explicit administrative shutdown | Ask Runtime for verified occupancy and stop results. No separate lifecycle inventory. |

These boundaries describe responsibilities within existing modules. Introduce no generic Session base class or new service for each row. Keep terminal operations independent of Remote configuration. Only the remote caller path needs the existing grant policy.

## 3. Implementation basis and trade-offs

Code observations are pinned to Fleet [4660138](https://github.com/gtchaos/coding-fleet/commit/4660138ed6821fe940f8d654a0afba1344f32b73), Orca [495383e](https://github.com/stablyai/orca/commit/495383e44318fff767134a5fc2745dc2cfa76285) and Oh My Term [a67f709](https://github.com/oh-my-term/oh-my-term/commit/a67f709b2cb5bd56edbc48167f4b7812dc5b9aa0). Everything below concerning new Fleet behavior is proposed.

| Evidence | Decision for Fleet |
| --- | --- |
| Orca [terminal creation][orca-launch] deduplicates launches, [listing][orca-list] runs through Runtime, and the [PTY registry][orca-pty] refreshes workspace records from controller inventory. | Follow this management boundary. Clients get the same identity, admission and recovery rules. |
| Orca's [TerminalHost][orca-daemon] manages many sessions. [orcad supervision][orca-supervision] disconnects from persistent daemons and reports degraded persistence when unavailable. | Reuse Fleet's detached process per PTY initially. Keep the execution boundary replaceable. Evaluate a shared daemon only after measuring memory, launch latency and fault isolation at realistic concurrency. |
| OMT separates [transport and holder][omt-holder], keeps a [session catalog][omt-catalog] and scopes connections by profile and generation in its [device pool][omt-pool] and [proxy][omt-proxy]. | Preserve children across transport loss and discard stale callbacks. Use a current screen snapshot first. OMT's [session selection][omt-devices], [ACP persistence][omt-acp] and [history cache][omt-history] belong to its own model. No imported code, license dependency, protocol migration or ACP requirement. See its [license][omt-license]. |
| Fleet [already launches native panes][fleet-jobs] through Runtime. The [detached host][fleet-pane] owns a private socket and parsed screen. [Remote host actions][fleet-host] currently own [one shell per device][fleet-shell] with a five-minute contact timeout. | Extend Runtime for independent terminals, reuse the [PTY binding][fleet-pty] and parser, and replace the separate Remote shell implementation. Leave existing agent pane launch identities and reservations intact. |

### Runtime integration points

1. Add a small typed workspace-level terminal operation group to the [RPC contract][fleet-rpc] and dispatch it in the [router][fleet-router] before Run selection. The current internal `terminal` request launches a native pane with a directory, environment, name and optional attempt. Keep that contract distinct. Reject agent-role callers for independent user shells. Preserve existing native terminal behavior.
2. Reuse the safe local spawn and private socket primitives. The [scheduler's startHost][fleet-start] acquires a [hold][fleet-hold] until child exit. Merely detaching or unreferencing a child leaves that hold in place. For independent shells, hold through startup and reservation settlement only. Release on verified readiness, failure or bounded handoff to recovery. Preserve current holds for jobs and native panes.
3. The [server][fleet-runtime] normally acquires agent access for most RPCs. Classify independent shell calls explicitly so they neither require an agent account nor retain an agent-access lease. Keep the existing idle timeout and in-flight request checks. A live, detached shell alone must not keep Runtime running. A paused Gateway or client cannot keep a writer indefinitely.
4. Use the same terminal operation handlers for local and Remote requests. Local identity follows the existing private same-OS-user boundary. Remote identity comes from a verified Gateway context, with the current scope and grant rechecked at execution as in [Remote Run admission][fleet-remote-rpc]. Browser input cannot select local authority, supply environment variables, arbitrary paths, a shell command for launch, socket locations or agent handles.

## 4. Terminal contract and recovery

### Identity and persistence

Use a Fleet-generated terminal ID scoped to the profile and checked workspace. Each creation gets a distinct ID even in the same directory. A holder generation identifies one process lifetime. A separate attachment generation identifies the current controller. Titles, PIDs, tool names, tab IDs and worktree names are insufficient for reconnecting.

The Runtime owns one bounded private reservation index in profile storage, independent of Remote directories, URLs and per-build socket paths. Start with atomic descriptors and existing private filesystem locking, one record per terminal. This keeps short-lived process discovery independent of the [orchestration database version][fleet-store]. Do not mirror this index in SQLite or the Gateway. Keep credentials, terminal contents, environment and input bytes out of it. An attachment is ephemeral and never an authorization credential for another caller.

| Stored fact | Source of truth |
| --- | --- |
| ID, checked workspace and worktree identity, creation time, request key, launch generation and private locator | Runtime reservation |
| Local creation or remote origin, scope and Pairing ID | Immutable launch provenance recorded at admission. Only remote creation adds a grant binding. |
| Live child, screen revision, active attachment and input receipts | Verified Terminal Host |
| Current remote permission | Fresh persisted Pairing grant and revalidated target |
| Exit code, if known | Holder exit observation or small atomic exit receipt for that generation |

Use a profile-wide lock for reservation, admission limits and maintenance fencing across clients, origins and compatible builds. Keep process launch, probes and waits outside the lock. Recheck generation before committing observations. A holder can publish its own exit receipt but never rewrite the reservation. Use a distinct private socket namespace for independent shells. A local startup acknowledgement proves the PTY and screen are ready, since the current native host can publish its socket before starting the child. Apply a startup deadline and clean up failed launches without requiring a client to send the first resize. Unsupported records remain unavailable and count as possible occupancy. Preserve live and unresolved records. Bound finished records and deduplication history together. Start with a proposed limit of eight live or pending independent shells per profile and measure before adding per-client policies.

### Operations

These names describe semantics. They do not prescribe CLI commands or a public wire protocol.

| Operation | Contract |
| --- | --- |
| List | Filter by caller and workspace before returning metadata. Refresh liveness from holders. Listing never starts a process or takes input control. |
| Create | Resolve a checked directory and authorize. Reserve under a caller-scoped request ID before launching. Repeated identical requests resolve to the original terminal, conflicting arguments fail. Only the reservation winner can launch. The holder must verify the still-current reservation and grant before spawning. |
| Attach | Require an exact ID, recheck access and prove the expected live holder over private IPC. Return a new exclusive attachment and a current screen. On absence or mismatch fail without spawning. |
| Read / input | Require current attachment, holder generation and access. Read the bounded parsed screen. Accept ordered input once per generation and sequence. |
| Detach | Release that attachment and fence late input. Keep the shell and screen alive. An abandoned controller loses its lease after a bounded interval. |
| Stop | Require explicit intent, authorization and exact terminal generation. Return confirmed exit, stopping or unknown. Repeated calls cannot signal a replacement. |

Use short typed Runtime calls for independent shell control and bounded screen/input requests initially. Keep the embedded native pane's existing private I/O path. Measure responsiveness before adding a persistent stream. The local TUI needs normal interactive sizing and focus behavior. Reuse the existing terminal renderer and preserve a separate draft and focus for each view. Remote can start with the existing 80×26 parsed view. Only the current controller may change dimensions. Avoid raw control sequence replay. A slow client can skip old screen frames and read the latest snapshot.

### Reconnect and uncertain outcomes

- On first terminal access after Runtime startup, reconcile the relevant reservations with private holder probes. Before create or maintenance, account for pending and unresolved records across the profile. Verify socket ownership, terminal ID, generation and process identity. A probe cannot evict an active attachment. PID reuse or a timeout never justifies killing a process.
- A crash between reserve, launch, readiness and response can leave a pending record. Resolve the original request by read-only lookup. If a holder cannot be verified, show unavailable and retain the record until evidence of exit or local owner resolution. Never automatically repeat an uncertain launch, including after the receipt window expires. A fresh user request receives a fresh ID.
- The holder enforces one writer across Runtime restarts and overlapping clients. Before accepting another controller, fence the old one and settle outstanding writes or report them unknown. Drop frames from previous generations. Keep a bounded input receipt window. A lost receipt can mean bytes already reached the shell. Never replay unknown input automatically. An input acknowledgement says nothing about command success. Orca's [input ledger][orca-input] and [snapshot fallback][orca-replay] illustrate the two failure modes.
- Distinguish running, stopping, exited, temporarily unavailable and confirmed lost. Attachment state is independent. Holder death or machine reboot may destroy the PTY. A saved screen or descriptor cannot restore a running shell. Report loss honestly and require explicit creation.

## 5. Multi-host access and authorization

### Host and Pairing

Follow Orca's [execution locations][orca-host], [host registry][orca-registry] and distinction between [mobile profiles][orca-mobile-host] and [credentials][orca-mobile-store]. Keep Fleet's [existing origins and private control socket][fleet-control] and [browser directory][fleet-workbench].

| Term | Scope |
| --- | --- |
| Host | One installation/profile identity persisted privately and atomically across restarts and builds. The profile can serve multiple origins. |
| Endpoint | Canonical HTTPS origin saved with a client-local alias. An address can change independently of the Host. |
| Target | Host ID plus the existing opaque origin/workspace scope. Check the selected worktree separately. Local operation requires only the local profile and workspace. |
| Pairing | The existing Device grant for one target. Retain the Device storage, CLI and API names. Two tabs can share a Pairing. Different origins require independent grants. |
| Connection | Temporary transport. A client can reconnect without changing execution ownership. |

Return Host ID, current target, label and supported features on an authenticated observation path available to observe-only clients. Derive each from local facts. Keep browser credentials at the destination origin. Other origins in the home directory are bookmarks with unknown status. No credential in switching links, cross-origin polling, shared token broker or global host database. On switch, cancel old views, reject stale responses and keep drafts scoped. Disconnecting or forgetting a bookmark leaves the grant unchanged.

Use the expected Host and target on identity-aware requests. Mismatch, legacy feature absence or an unverifiable descriptor blocks new actions until repaired. Keep legacy admission scoped to existing functionality. A copied profile needs reinitialization before serving. Distinguish initial provisioning from a missing or corrupt established identity. Explicit owner reset invalidates old grants and stops affected remote shells. Orca's [instance identity][orca-instance] and [environment subscriptions][orca-env] show why connection replacement and identity changes deserve separate handling.

### Who can see and control a terminal?

| Caller | Local shell | Shell created via Pairing A | Native agent pane |
| --- | --- | --- | --- |
| Local profile owner | Manage through Runtime | Inspect and explicitly stop through Runtime. No implicit writer takeover. | Existing native controls |
| Pairing A with terminal grant on the exact target | Hidden | List, attach, use, detach and stop | Existing authorized agent operations only |
| Another Pairing or a caller without the required grant | Hidden | Hidden | Existing authorized agent operations only |

These are API visibility rules. A [terminal grant][fleet-actions] permits commands with the host user's full OS privileges, including access outside a worktree. It remains separately granted and excluded from allow-all. Fleet cannot enforce application-level isolation against arbitrary shell commands by the same OS user. Keep publication, decision and approval checks independent.

The [Gateway][fleet-server] validates origin, credential and allowed fields and rechecks permission before returning data. Runtime checks the remote caller against the original binding and current grant. At spawn and on protected operations the holder checks remote authorization through a narrow read-only helper. It periodically checks even when detached, with a tested detection bound. Load fresh persisted evidence. The existing Gateway registry caches a snapshot. Keep grant mutation in the existing control path, and never send a bearer token to the holder. **Local shells skip this entire grant path.**

On revoke, expiry, replacement, downgrade or invalid target, reject access and close affected remote shells. Commit revocation first, close streams and request scoped stop through Runtime. An offline Runtime or Gateway cannot prevent holder-side expiry and revocation checks. Fail closed on missing or invalid grant evidence. Distinguish access revoked from process exit. Account for in-flight commands and independently detached OS descendants. Warn before pairing replacement because it issues a new ID. Removing a served scope deliberately must retire its grants and affected shells. Temporary network loss leaves them intact.

## 6. Shutdown, upgrades and recovery

| Event | Expected outcome |
| --- | --- |
| Close TUI, background phone, switch Host or lose network | Release the view or let the attachment expire. Authorized shells continue. |
| Runtime idle exit or same-build restart | Existing holds and in-flight work still guard retirement. Surviving holders accept verified reattachment after Runtime returns. |
| Gateway crash, network shutdown or same-build replacement | Close transports. Existing authorized shells continue, including local ones. |
| Revoke or replace Pairing A | Revoke access and stop only remote shells bound to A. Preserve other Pairings, local shells and managed work. |
| Explicit local `fleet remote stop` | Stop remote access and request shutdown of remote-created shells. Preserve local shells, native panes and Runs. Report any outstanding cleanup. |
| Stop a specific shell | Confirm the exact generation and terminate that shell only. |
| Upgrade or rollback | Preserve current managed-work checks. Block or wait if any affected holder is live, pending or unresolved. |

Separate internal transport teardown from administrative stop in the Gateway. On explicit remote stop, close remote create admission before enumerating, then use the same Runtime operations. Local owner cleanup should use the normal on-demand Runtime even if the Gateway is absent. If Runtime cannot start, leave remote access disabled and report the unresolved resources. Provide a narrow local emergency inspection/stop path using the same verified holder primitives and profile lock. It cannot admit new shells, attach for input or maintain a second catalog.

Replace the process-local shell count used by [maintenance][fleet-maintenance] with a Runtime census. Check the whole profile when a build change might affect local holders too. A remote maintenance grant gets only the permitted impact summary, never another caller's shell details or permission to stop local shells. Fence creates during final admission across builds and recheck occupancy under the same lock. Keep [supervisor][fleet-supervisor] activation and rollback conservative. Prevent controlled rollback to a build that cannot manage surviving terminals. Defer transparent live holder upgrades.

## 7. Agent work and terminal independence

Keep the existing [Fleet vocabulary][fleet-glossary]. A native Session identifies provider context. A Conversation adds durable Fleet messages and owner reads. A Run coordinates governed work. A Terminal identifies a live shell resource. Tabs and connections are views. Shared management does not require a single table, lifecycle or generic creation API for all four.

- Preserve [Runtime observations][fleet-observe], [session streams][fleet-session], native ownership, busy observation, idle resume and explicit fork. A provider can use structured I/O or a PTY. Never send a managed prompt through shell keystrokes. A worker pane stays scoped to its Run and attempt. A new managed assignment starts with fresh context.
- Orca separates [agent records][orca-session] and [leases][orca-lease] from [Run operations][orca-run-rpc], [coordinator binding][orca-run-bind], [generation checks][orca-run-schema], [assignee admission][orca-assignee] and the [task graph][orca-graph]. Preserve Fleet's own worktree, dispatch, verification, review and publication rules. A Host switch never places tasks on another Host.
- Fleet's [Conversation schema][fleet-conv-schema] has a distinct version guard. The [store initializer][fleet-store] permits a first valid chat send to create a fresh chat profile and refuses to upgrade existing profiles through that operation. Shell creation, listing and recovery must leave an absent orchestration database absent and preserve the version of any existing profile. This keeps the first chat eligible even if a shell was opened first. As the [Conversation store][fleet-conv] reaches the user interfaces, expose its history, native binding, explicit work and follow-up links, receipts and active-turn checks through Runtime. Require a server-authorized owner mapping for Remote. A Pairing alone cannot establish a Conversation owner. Observing never advances owner reads. The shell rollout does not depend on Conversation activation.

## 8. Delivery order and acceptance gates

Each increment should be reviewable on its own. The local terminal feature can ship before multi-host navigation. No new dependency, database, shared daemon or Rust backend is proposed.

| Increment | Scope | Acceptance |
| --- | --- | --- |
| P0 — Fleet Runtime and local TUI | Typed workspace operations, registry, verified detached hosts, terminal picker, scoped local diagnostics and explicit stop | With Remote disabled and zero Runs, create two terminals in the same directory. Close Fleet, let Runtime exit, reopen and reconnect to both original shells. Stop one without affecting the other. |
| P1a — Host selection | Authenticated descriptor, existing bookmarks, Pairing and target checks | Two Hosts, multiple targets on one Host, no credential transfer. Reject stale or mismatched requests. |
| P1b — Remote consumer | Move existing shell actions to the shared Runtime, expose terminal list, integrate grant enforcement and maintenance | Original process survives phone sleep, Gateway and Runtime restart. Revocation and administrative stop affect only intended remote shells. |
| P2 — Conversation integration | Consume the independent rollout when available | Exact history, receipt, owner and work-link behavior. No duplicate agent registry. |
| Later, if needed | Unified multi-host reads, explicit cross-Pairing handover, stream optimization or shared terminal daemon | Require measured need and a separate design for each added trust or failure boundary. |

**Migration.** Add the Runtime feature and local path first. During the transition, keep legacy Gateway shells on their existing lifecycle until they finish or the owner closes them explicitly. They cannot become detached in place. Before enabling the new Remote path, verify protocol compatibility, stop dual creation and remove the old map. Unsupported clients must receive a clear refresh or upgrade response. Never reinterpret a legacy open as permission to seize a shell. Preserve existing Device records and native pane keys.

### Verification matrix

- **Local first** — extend `tests/terminal.test.ts` and `tests/runtime.test.ts` with real PTYs. Run without Remote configuration, Pairings, Git history or agent credentials. On a fresh profile, verify shell-only actions leave the orchestration database absent, then exercise a valid first chat send. On an existing profile verify its version stays unchanged. Check independent child identity, cwd, exported shell variables and screen sentinels. Verify a real Runtime instance change after idle retirement, reconnect, resize, stale writer rejection and exact stop. Retain current agent and foreground job hold tests.
- **Recovery** — crash before and after launch, lose a create response, start two clients concurrently, use separate build endpoints, race maintenance with create, simulate unavailable socket and reused PID, repeat input after an uncertain acknowledgement. Assert no duplicate shell, no repeated command and no destruction by inference. Verify unknown entries still count against quota.
- **Remote** — extend `tests/remote.test.ts`, `tests/remote-host.test.ts`, `tests/remote-web.test.ts` and `tests/remote-tailscale.test.ts`. Exercise wrong Host, stale workspace, unauthorized Pairing, agent pane isolation and revoked output. Leave the phone offline beyond the old five-minute timeout. Test revocation and expiry with Gateway and Runtime absent using persisted grant changes and controlled time. Verify startup, explicit stop and rollback gates with local and remote shells present together.
- **End to end** — run a managed agent and local shell on A. Create two additional shells from a phone on A, switch to B and back, reattach and stop one. Revoke the phone. Confirm the other phone shell stops while the local shell and agent continue. Repeat after same-build Gateway and Runtime restarts.
- **Conversation** — in P2 extend `tests/conversations.test.ts` and `tests/session.test.ts` for owner admission, independent client reads, explicit work links, native reservation conflicts, uncertain delivery and no accidental dispatch or publication.

Follow the project checks for each implementation change. This proposal makes no claims of measured performance or completed runtime tests. See the [current design][fleet-design] and [Remote guide][fleet-remote] for deployed behavior.

[fleet-remote]: https://github.com/gtchaos/coding-fleet/blob/4660138ed6821fe940f8d654a0afba1344f32b73/docs/remote.md
[fleet-design]: https://github.com/gtchaos/coding-fleet/blob/4660138ed6821fe940f8d654a0afba1344f32b73/docs/design.md
[fleet-agents]: https://github.com/gtchaos/coding-fleet/blob/4660138ed6821fe940f8d654a0afba1344f32b73/AGENTS.md
[fleet-devices]: https://github.com/gtchaos/coding-fleet/blob/4660138ed6821fe940f8d654a0afba1344f32b73/src/remote/devices.ts
[fleet-control]: https://github.com/gtchaos/coding-fleet/blob/4660138ed6821fe940f8d654a0afba1344f32b73/src/remote/control.ts
[fleet-server]: https://github.com/gtchaos/coding-fleet/blob/4660138ed6821fe940f8d654a0afba1344f32b73/src/remote/server.ts
[fleet-actions]: https://github.com/gtchaos/coding-fleet/blob/4660138ed6821fe940f8d654a0afba1344f32b73/src/remote/access.ts
[fleet-host]: https://github.com/gtchaos/coding-fleet/blob/4660138ed6821fe940f8d654a0afba1344f32b73/src/remote/host.ts
[fleet-shell]: https://github.com/gtchaos/coding-fleet/blob/4660138ed6821fe940f8d654a0afba1344f32b73/src/remote/terminal.ts
[fleet-pane]: https://github.com/gtchaos/coding-fleet/blob/4660138ed6821fe940f8d654a0afba1344f32b73/src/terminal/host.ts
[fleet-pty]: https://github.com/gtchaos/coding-fleet/blob/4660138ed6821fe940f8d654a0afba1344f32b73/src/terminal/pty.ts
[fleet-observe]: https://github.com/gtchaos/coding-fleet/blob/4660138ed6821fe940f8d654a0afba1344f32b73/src/runtime/rpc/methods/runs/observe.ts
[fleet-remote-rpc]: https://github.com/gtchaos/coding-fleet/blob/4660138ed6821fe940f8d654a0afba1344f32b73/src/runtime/rpc/methods/runs/remote.ts
[fleet-session]: https://github.com/gtchaos/coding-fleet/blob/4660138ed6821fe940f8d654a0afba1344f32b73/src/runtime/rpc/methods/sessions.ts
[fleet-conv-schema]: https://github.com/gtchaos/coding-fleet/blob/4660138ed6821fe940f8d654a0afba1344f32b73/src/store/db/schema/create-conversation-tables-sql.ts
[fleet-conv]: https://github.com/gtchaos/coding-fleet/blob/4660138ed6821fe940f8d654a0afba1344f32b73/src/store/db/conversations.ts
[orca-host]: https://github.com/stablyai/orca/blob/495383e44318fff767134a5fc2745dc2cfa76285/src/shared/execution-host/execution-host.ts
[orca-registry]: https://github.com/stablyai/orca/blob/495383e44318fff767134a5fc2745dc2cfa76285/src/shared/execution-host/execution-host-registry-entry.ts
[orca-mobile-host]: https://github.com/stablyai/orca/blob/495383e44318fff767134a5fc2745dc2cfa76285/mobile/src/host-catalog/host-profile.ts
[orca-mobile-store]: https://github.com/stablyai/orca/blob/495383e44318fff767134a5fc2745dc2cfa76285/mobile/src/host-catalog/host-store.ts
[orca-instance]: https://github.com/stablyai/orca/blob/495383e44318fff767134a5fc2745dc2cfa76285/src/main/runtime/host-instance-identity.ts
[orca-env]: https://github.com/stablyai/orca/blob/495383e44318fff767134a5fc2745dc2cfa76285/src/main/runtime/environments/saved-runtime-environments.ts
[orca-session]: https://github.com/stablyai/orca/blob/495383e44318fff767134a5fc2745dc2cfa76285/src/main/runtime/agent-session/records/agent-session-record-store.ts
[orca-lease]: https://github.com/stablyai/orca/blob/495383e44318fff767134a5fc2745dc2cfa76285/src/main/runtime/agent-session/records/agent-session-record-leases.ts
[orca-run-bind]: https://github.com/stablyai/orca/blob/495383e44318fff767134a5fc2745dc2cfa76285/src/main/runtime/orchestration/db/runs/run-binding.ts
[orca-run-rpc]: https://github.com/stablyai/orca/blob/495383e44318fff767134a5fc2745dc2cfa76285/src/main/runtime/rpc/methods/orchestration/runs/runs.ts
[orca-assignee]: https://github.com/stablyai/orca/blob/495383e44318fff767134a5fc2745dc2cfa76285/src/main/runtime/rpc/methods/orchestration/chat-assignee-admission.ts
[orca-run-schema]: https://github.com/stablyai/orca/blob/495383e44318fff767134a5fc2745dc2cfa76285/src/main/runtime/orchestration/db/schema/create-core-tables-sql.ts
[orca-graph]: https://github.com/stablyai/orca/blob/495383e44318fff767134a5fc2745dc2cfa76285/src/main/runtime/orchestration/db/schema/create-graph-tables-sql.ts
[orca-replay]: https://github.com/stablyai/orca/blob/495383e44318fff767134a5fc2745dc2cfa76285/src/main/runtime/rpc/methods/terminal/terminal-subscribe-binary-resume.ts
[orca-input]: https://github.com/stablyai/orca/blob/495383e44318fff767134a5fc2745dc2cfa76285/src/main/runtime/rpc/methods/terminal/terminal-input-sequence-ledger.ts
[omt-holder]: https://github.com/oh-my-term/oh-my-term/blob/a67f709b2cb5bd56edbc48167f4b7812dc5b9aa0/docs/guides/omtc-holder.md
[omt-catalog]: https://github.com/oh-my-term/oh-my-term/blob/a67f709b2cb5bd56edbc48167f4b7812dc5b9aa0/crates/omtc/src/device_catalog.rs
[omt-pool]: https://github.com/oh-my-term/oh-my-term/blob/a67f709b2cb5bd56edbc48167f4b7812dc5b9aa0/crates/omtn-desktop/src/device_pool.rs
[omt-proxy]: https://github.com/oh-my-term/oh-my-term/blob/a67f709b2cb5bd56edbc48167f4b7812dc5b9aa0/crates/omtn-desktop/src/ws_proxy.rs
[omt-devices]: https://github.com/oh-my-term/oh-my-term/blob/a67f709b2cb5bd56edbc48167f4b7812dc5b9aa0/web/src/js/devices.js
[omt-history]: https://github.com/oh-my-term/oh-my-term/blob/a67f709b2cb5bd56edbc48167f4b7812dc5b9aa0/web/src/js/acp_history_cache.js
[omt-acp]: https://github.com/oh-my-term/oh-my-term/blob/a67f709b2cb5bd56edbc48167f4b7812dc5b9aa0/crates/omtc/src/acp/session/persistence.rs
[omt-license]: https://github.com/oh-my-term/oh-my-term/blob/a67f709b2cb5bd56edbc48167f4b7812dc5b9aa0/LICENSE
[fleet-workbench]: https://github.com/gtchaos/coding-fleet/blob/4660138ed6821fe940f8d654a0afba1344f32b73/src/remote/web/workbench.js
[fleet-maintenance]: https://github.com/gtchaos/coding-fleet/blob/4660138ed6821fe940f8d654a0afba1344f32b73/src/remote/maintenance.ts
[fleet-supervisor]: https://github.com/gtchaos/coding-fleet/blob/4660138ed6821fe940f8d654a0afba1344f32b73/src/remote/supervisor.ts
[fleet-jobs]: https://github.com/gtchaos/coding-fleet/blob/4660138ed6821fe940f8d654a0afba1344f32b73/src/runtime/rpc/methods/jobs.ts
[fleet-router]: https://github.com/gtchaos/coding-fleet/blob/4660138ed6821fe940f8d654a0afba1344f32b73/src/runtime/rpc/methods/routing.ts
[fleet-rpc]: https://github.com/gtchaos/coding-fleet/blob/4660138ed6821fe940f8d654a0afba1344f32b73/src/runtime/rpc/protocol.ts
[fleet-runtime]: https://github.com/gtchaos/coding-fleet/blob/4660138ed6821fe940f8d654a0afba1344f32b73/src/runtime/server.ts
[fleet-endpoint]: https://github.com/gtchaos/coding-fleet/blob/4660138ed6821fe940f8d654a0afba1344f32b73/src/runtime/rpc/endpoint.ts
[fleet-start]: https://github.com/gtchaos/coding-fleet/blob/4660138ed6821fe940f8d654a0afba1344f32b73/src/runtime/jobs/scheduler.ts
[fleet-store]: https://github.com/gtchaos/coding-fleet/blob/4660138ed6821fe940f8d654a0afba1344f32b73/src/store/db/orchestration-connection.ts
[fleet-glossary]: https://github.com/gtchaos/coding-fleet/blob/4660138ed6821fe940f8d654a0afba1344f32b73/docs/glossary.md
[orca-pty]: https://github.com/stablyai/orca/blob/495383e44318fff767134a5fc2745dc2cfa76285/src/main/runtime/terminal/lifecycle/pty-registry-part.ts
[orca-launch]: https://github.com/stablyai/orca/blob/495383e44318fff767134a5fc2745dc2cfa76285/src/main/runtime/rpc/methods/terminal/terminal-lifecycle-methods.ts
[orca-list]: https://github.com/stablyai/orca/blob/495383e44318fff767134a5fc2745dc2cfa76285/src/main/runtime/rpc/methods/terminal/terminal-query-methods.ts
[orca-daemon]: https://github.com/stablyai/orca/blob/495383e44318fff767134a5fc2745dc2cfa76285/src/main/daemon/terminal-host/terminal-host.ts
[orca-supervision]: https://github.com/stablyai/orca/blob/495383e44318fff767134a5fc2745dc2cfa76285/src/main/orcad/daemon/orcad-daemon-supervision.ts
[fleet-hold]: https://github.com/gtchaos/coding-fleet/blob/4660138ed6821fe940f8d654a0afba1344f32b73/src/runtime/jobs/hold.ts
