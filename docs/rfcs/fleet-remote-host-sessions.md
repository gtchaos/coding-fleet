# RFC — Fleet Runtime, a shared Terminal Daemon and multi-host Fleet Remote

**Proposed · 2026-12-30 · Design only**

## 1. Decision

**Fleet Runtime manages PTY sessions as a core capability. One detached Terminal Daemon per Fleet user profile owns all Fleet-managed PTYs. Fleet Remote remains the unified gateway for remote access.**

On a development host a phone can open a build shell and a log shell alongside a running agent. Closing the browser, switching Hosts or restarting the Gateway leaves all three running. On return the user selects either shell by ID and sees its current screen. Stopping the build shell leaves the log shell and agent alone. Runtime can also manage independent shells with Remote disabled and without a Run, Pairing or agent login.

The Daemon belongs to Fleet Runtime and runs in a separate OS process. Fleet starts it on demand. There is no additional install, public listener or service for the user to configure. Each shell or interactive agent has its own PTY and child process. All share one Daemon, including across workspaces and origins within that profile.

**Local UX stays unchanged.** Ghostty and iTerm2 already provide tabs, splits and ordinary local shells. Fleet leaves those PTYs alone. The local TUI keeps its existing conversation, Run and native agent pane workflows. This RFC adds no local terminal picker, tabs, splits, shell shortcuts or shell-management CLI workflow. Only the Remote client needs a user-facing list of independent terminals.

## 2. Architecture

The diagram shows the target ownership and control paths within one Host profile. A remote client selects a Host before connecting.

```mermaid
flowchart TD
  Phone["Remote web or mobile"] --> Gateway["Fleet Remote gateway"]
  Gateway -->|Scoped operations| Runtime["Fleet Runtime"]
  Local["Local TUI and CLI"] -->|Private RPC| Runtime
  Gateway --> Access["Pairing and access"]
  Runtime --> Work["Native Sessions, Conversations and Runs"]
  Runtime -->|Independent shell| Provider["Runtime terminal provider"]
  Work -->|Interactive PTY only| Provider
  Provider -->|Private IPC| Daemon["Terminal Daemon"]
  Work --> Structured["Structured agent I/O"]
  Daemon --> A["PTY A · build shell"]
  Daemon --> B["PTY B · log shell"]
  Daemon --> C["PTY C · native agent"]
```

### Responsibility boundaries

| Component | Owns | Constraints |
| --- | --- | --- |
| Local TUI and internal CLI | Existing agent interaction, diagnostics and explicit recovery through Runtime | Local calls stay on private IPC even when Remote is enabled. Preserve the [project conventions][fleet-agents]. |
| Remote client and Host directory | Bookmarks, selected Host, terminal list, view state, focus and drafts | Keep credentials at the destination origin. Closing a view detaches it. |
| Fleet Remote | The single remote entry point for authentication, Pairing, scoped requests, output filtering and transport | Maintain one logical Gateway per serving profile across its origins. Remove Gateway PTY creation, session maps and shell inactivity timers after cutover. |
| Pairing and access | Invitations, Device credentials, scope, grants, replacement, expiry and revocation in the [Device registry][fleet-devices] | Only remotely initiated operations require remote authority. |
| Fleet Runtime | Typed application operations, caller and target checks, worktree validation, launch policy, native ownership and recovery decisions | Present authorized views of live Daemon inventory. Never infer liveness from tabs, a Run or a cached record. |
| Runtime terminal provider | Discover, start and reconnect to the Daemon, negotiate compatibility, translate typed operations and refresh workspace views | This is an internal adapter in Runtime. It owns neither PTYs nor a second live registry. |
| Terminal Daemon | Sole live PTY inventory, pending creates, child lifetime, screens, attachment ownership, ordered I/O, exit evidence and resource limits | Execute admitted requests. Enforce immutable session bindings. No provider selection, Pairing issuance, work scheduling or network listener. |
| Native Session, Conversation and orchestration | Provider context and reservations, turns, conversation ownership, Runs, tasks, attempts, worktrees and delivery gates | A PTY is an execution resource. Closing a view cannot cancel work or grant agent authority. |
| Maintenance | Draining, upgrades, rollback and explicit administrative stop | Obtain verified inventory and stop outcomes through Runtime. |

**One remote entry point per Host.** Pairing and connection management terminate at Fleet Remote. Remote requests for agent work, observations, decisions, terminals and maintenance use the same authenticated gateway and an explicit allowlist. Route application actions to their owning Runtime handlers. Keep existing Gateway control and supervisor operations scoped to their responsibilities. Never expose a general RPC tunnel, direct Daemon socket or per-terminal HTTP server. Switching from Host A to B connects the client to B's Gateway. A never forwards B's credentials or controls B's processes.

## 3. Implementation basis and trade-offs

Code observations are pinned to Fleet [4660138](https://github.com/gtchaos/coding-fleet/commit/4660138ed6821fe940f8d654a0afba1344f32b73), Orca [96b0ec9](https://github.com/stablyai/orca/commit/96b0ec9c0e14a0903810a33f5663c7aa7b36c84f) and Oh My Term [a67f709](https://github.com/oh-my-term/oh-my-term/commit/a67f709b2cb5bd56edbc48167f4b7812dc5b9aa0). Everything below concerning new Fleet behavior is proposed.

| Evidence | Decision for Fleet |
| --- | --- |
| Orca [terminal creation][orca-launch] deduplicates launches, [listing][orca-list] runs through Runtime, and the [PTY registry][orca-pty] refreshes workspace records from controller inventory. | Follow this management boundary. Clients get the same identity, admission and recovery rules. |
| Orca's [TerminalHost][orca-daemon] holds sessions and pending creations. Its [create path][orca-create-attach] distinguishes attach-only requests, [attachment tokens][orca-attachments] fence stale clients and each [session][orca-live] manages a PTY. [orcad supervision][orca-supervision] can disconnect from persistent daemons. | Adopt the same split between Runtime, a private provider and a persistent multi-session host. Use a single profile-wide Daemon from the first increment. Never silently fall back to an in-process PTY on connection failure. |
| OMT separates [transport and holder][omt-holder], keeps a [session catalog][omt-catalog] and scopes connections by profile and generation in its [device pool][omt-pool] and [proxy][omt-proxy]. | Preserve children across transport loss and discard stale callbacks. Use a current screen snapshot first. OMT's [session selection][omt-devices], [ACP persistence][omt-acp] and [history cache][omt-history] belong to its own model. No imported code, license dependency, protocol migration or ACP requirement. See its [license][omt-license]. |
| Fleet [launches native panes][fleet-jobs] using a [detached host][fleet-pane] per pane. [Remote host actions][fleet-host] independently own [one shell per Device][fleet-shell] with a five-minute contact timeout. | Extract per-session behavior from the current host. Reuse the [PTY binding][fleet-pty], screen parser and private IPC conventions. Move both paths to the Daemon in stages, retaining native launch identities and reservations. |

Fleet adopts Orca's lifecycle separation. The profile scope, grant policy and rollout below are Fleet decisions. The shared process reduces duplicate Node hosts and gives all compatible Runtime builds one place to enforce limits. Its main cost is a larger failure domain. A fatal Daemon error can lose every attached and detached PTY in that profile. Keep independent per-session queues, bounded screen history, isolated parser errors, fair output processing and per-session cleanup. Test that a noisy shell or stalled reader cannot starve another shell or an agent.

### Runtime integration points

1. Add typed workspace terminal operations to the [RPC contract][fleet-rpc] and [router][fleet-router] before Run selection. Preserve the internal native `terminal` request and [interactive attach checks][fleet-attach]. A standalone shell never triggers agent discovery, a Run lock, dispatch, provider resume or a leader wake-up. Reject agent-role callers for user shells.
2. Keep the [Runtime server][fleet-runtime] idle checks and agent access rules for managed work. Exempt standalone shell operations from agent access acquisition. The [scheduler][fleet-start] currently retains a [hold][fleet-hold] until child exit. For Daemon bootstrap, hold only through verified readiness, explicit failure or a bounded handoff to recovery. Keep existing job and native work holds tied to their work. A detached shell must allow Runtime to retire.
3. Share one handler for local and remote shell operations. Trust the existing same-user local boundary. Derive remote identity from the Gateway and repeat admission at execution as in [Remote Run admission][fleet-remote-rpc]. A browser can select an authorized workspace and send terminal input. Reject caller-supplied launch commands, arbitrary paths, environment, socket addresses, native handles and claims of local authority.
4. Pass each launch its own validated directory, argv, dimensions and sanitized environment. Recheck workspace and worktree identity at launch, including replacement of the directory behind a path. Preserve agent attempt, role, checkout and reservation checks. Never change process-wide cwd, environment or agent hooks for an individual session. Keep provider credentials and agent-only variables out of independent shells.

## 4. Terminal contract and recovery

### Discovery and startup

The [Runtime endpoint][fleet-endpoint] is build-specific. Use one private, **build-independent** Daemon rendezvous per OS user and Fleet profile. Two compatible Runtime builds, two origins and two worktrees must find the same process. The IPC version describes Fleet's local protocol. It is independent of the OS PTY and agent protocols.

- Probe the private endpoint and verify directory and socket ownership, peer identity, profile, protocol capabilities and Daemon instance ID (epoch). Listen only on owner-restricted local IPC. Reject incompatible peers. A PID or socket path alone cannot establish identity.
- Only an admitted create can start a Daemon. Serialize startup and maintenance with a profile election lock. Recheck after acquiring it, reserve startup once, then perform a bounded readiness handshake. Concurrent callers join the same startup. Require proof of prior owner exit before replacing a stale endpoint. A timeout, an incompatible version or an unverifiable live owner blocks creation.
- Distinguish Daemon readiness from PTY readiness. A create succeeds only after child spawn and screen initialization with valid initial dimensions. The existing pane can wait for the first resize before spawning. Independent shells cannot depend on that interaction. Bound startup and account for unresolved children until reconciled.
- List, diagnostics, reconnect and stop never bootstrap a Daemon or launch a replacement child. Confirmed absence yields an empty live inventory. Report unavailable on ambiguous probes. Allow idle Daemon exit only after all live, pending and unresolved work clears and the advertised receipt window closes. Serialize that exit with new admissions.

### Identity and persistence

| Fact | Authority |
| --- | --- |
| Caller, workspace, native reservation and allowed launch kind | Runtime validates and supplies the binding. Only the native path can request an agent PTY. |
| Terminal ID, Daemon epoch, kind, verified directory identity and creation provenance | Immutable Daemon record. A remote shell additionally binds Host, target and Pairing ID. |
| Live PTY, child, screen revision, active controller and exit status | One in-memory Daemon session per PTY, keyed by a fresh opaque terminal ID. |
| Current remote permission | Fresh persisted grant and target evidence, independent of the launch record. |
| Workspace list and labels | Disposable Runtime view, refreshed from verified Daemon inventory and filtered for the caller. |

For terminal discovery, persist only the private endpoint and coordination state needed for startup and maintenance. No per-shell reservation files, second SQLite catalog or durable terminal transcript. Retain bounded create, input and exit receipts in the Daemon. Never store raw keystrokes, screen contents, bearer secrets or environment in discovery records or logs. After a Runtime restart the provider lists live sessions from the same Daemon and rebuilds its view without taking control. After a Daemon restart treat a prior epoch as lost for attachment and any unconfirmed effects as unknown.

### Operations

These operations define behavior, independent of CLI syntax or wire encoding.

| Operation | Contract |
| --- | --- |
| List | Query verified inventory and filter by kind, caller and target before returning metadata. No writer acquisition. |
| Create | Runtime validates and normalizes the request. The Daemon serializes admission against maintenance and revocation, checks the deduplication key and quota, then revalidates the binding immediately before spawn. Reserve once, then return the resulting ID and epoch when ready. |
| Attach | Require the exact ID and epoch, revalidate access and acquire an exclusive controller generation. Return the latest parsed screen with its revision. Missing, busy or stale targets fail without spawning. |
| Read / input / resize | Require a valid attachment and generation. Bound frame size, apply ordered input once per sequence and allow only the current writer to resize. |
| Detach | Release the matching attachment and fence late input and resizes. Expire an abandoned writer after a bounded lease. Keep the PTY alive. |
| Stop | Require authorization, explicit intent, exact ID and epoch. Confirm exit or report stopping or unknown. Repeated calls cannot signal a replacement. Native cancellation remains on the managed path. |

Start with short typed Runtime calls and bounded screen snapshots for independent shells. Reuse Remote's 80×26 view initially. Skip obsolete frames for slow readers. Avoid replaying raw control sequences. The lease governs the controller only. Loss of the last viewer never implies shell exit.

### Reconnect and uncertain outcomes

- Within an epoch deduplicate by caller, target and request ID with a fingerprint of normalized arguments. Check an existing request before charging quota. Join a pending create or return its receipt. Reject conflicting arguments. Start with eight live, pending or unresolved independent shells per profile. Enforce a separate resource budget for managed panes so shells cannot consume agent capacity.
- If the response is lost, query the original request. Never automatically issue another create on a miss, expired receipt or epoch change. Report unknown and require a fresh explicit decision. Disconnecting during spawn cannot create a second child.
- A reconnect attaches only to the expected live session. Fence a prior writer before transferring control. Reject delayed detach, resize, output and input from older generations. Resolve uncertain input using a bounded sequence ledger. Never replay unknown keystrokes automatically. An input acknowledgement confirms receipt only. Command success is a separate outcome. See Orca's [input ledger][orca-input] and [snapshot fallback][orca-replay].
- Distinguish starting, running, stopping, exited, unavailable and lost from attachment state. A Daemon crash or reboot can destroy all managed PTYs in that profile. A screen cannot restore a shell. Never infer a safe kill from PID reuse or timeout. Reconcile native ownership through Runtime before any explicit native resume.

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

The [Gateway][fleet-server] validates origin, credential and allowed fields and rechecks permission before returning data. Runtime checks the remote caller against the original binding and current grant. For remote shells the Daemon uses a narrow read-only check of the grant and remote admission fence at spawn, on protected operations and periodically even while detached. Set and test a maximum detection interval. Read fresh persisted evidence because the Gateway registry caches a snapshot. Keep grant mutation in the existing control path, and never send a bearer token to the Daemon. **Local shells skip this entire grant path.**

On revoke, expiry, replacement, downgrade or invalid target, reject access and close affected remote shells. Commit revocation first, close streams and request scoped stop through Runtime. An offline Runtime or Gateway cannot prevent Daemon-side expiry and revocation checks. Fail closed on missing or invalid grant evidence. Distinguish access revoked from process exit. Account for in-flight commands and independently detached OS descendants. Warn before pairing replacement because it issues a new ID. Removing a served scope deliberately must retire its grants and affected shells. Temporary network loss leaves them intact.

## 6. Shutdown, upgrades and recovery

| Event | Expected outcome |
| --- | --- |
| Close a view, background a phone, switch Host or lose network | Detach or expire the writer. Authorized shells and agents continue. |
| Runtime idle exit or restart | Disconnect the provider. The Daemon keeps PTYs running. Rebuild views from its inventory on demand. |
| Gateway crash, transport teardown or same-build replacement | Close connections. Retain authorized PTYs even past the legacy five-minute timeout. |
| Revoke or replace Pairing A | Block further reads and writes and stop only remote shells bound to A. Preserve other Pairings, local shells and managed work. |
| Explicit local `fleet remote stop` | Close remote admission and drain remote-created independent shells for the stopped scope. Preserve local shells, native panes, Runs and the shared Daemon while needed. |
| Explicit stop of one shell | Terminate and reap only that session. Release its queues and writer. Record the observed exit. |
| Daemon process loss or machine reboot | Invalidate old handles. Report lost PTYs and unresolved side effects. Preserve durable work records and use existing agent recovery rules. |
| Upgrade or rollback | Preserve managed-work checks. Wait or block while affected PTYs are live, pending or unresolved. Never silently replace a busy Daemon. |

Administrative stop differs from transport cleanup. Persist the remote admission fence before taking inventory. Through Runtime, have the Daemon reject stale creates, account for in-flight launches and stop the matching shells. Recheck before reporting completion. Allow local owner cleanup through an on-demand Runtime with the Gateway offline. If the Runtime is unavailable, keep remote admission closed and report unresolved cleanup. Require explicit re-enable to reopen admission.

Replace the process-local shell count used by [maintenance][fleet-maintenance] with a Runtime query. Include all workspaces and origins when a build change affects the profile. A remote maintenance grant gets only a permitted impact summary. It cannot reveal or stop another caller's shells. Fence creates across builds before the final occupancy check, including startup races when no Daemon is running. Keep [supervisor][fleet-supervisor] activation and rollback conservative. Never roll back to a build unable to manage surviving terminals. Defer transparent live Daemon replacement.

## 7. Agent work and terminal independence

Keep the existing [Fleet vocabulary][fleet-glossary]. A native Session identifies provider context. A Conversation adds durable Fleet messages and owner reads. A Run coordinates governed work. A Terminal identifies a managed PTY resource. An independent shell needs no native Session. Tabs and connections are views. Shared management does not require a single table, lifecycle or generic creation API for all four.

- Preserve [Runtime observations][fleet-observe], [session streams][fleet-session], native ownership, busy observation, idle resume and explicit fork. A provider can use structured I/O or a PTY. Never send a managed prompt through shell keystrokes. A worker pane stays scoped to its Run and attempt. A new managed assignment starts with fresh context.
- Orca separates [agent records][orca-session] and [leases][orca-lease] from [Run operations][orca-run-rpc], [coordinator binding][orca-run-bind], [generation checks][orca-run-schema], [assignee admission][orca-assignee] and the [task graph][orca-graph]. Preserve Fleet's own worktree, dispatch, verification, review and publication rules. A Host switch never places tasks on another Host.
- Fleet's [Conversation schema][fleet-conv-schema] has a distinct version guard. The [store initializer][fleet-store] permits a first valid chat send to create a fresh chat profile and refuses to upgrade existing profiles through that operation. Shell creation, listing and recovery must leave an absent orchestration database absent and preserve the version of any existing profile. This keeps the first chat eligible even if a shell was opened first. As the [Conversation store][fleet-conv] reaches the user interfaces, expose its history, native binding, explicit work and follow-up links, receipts and active-turn checks through Runtime. Require a server-authorized owner mapping for Remote. A Pairing alone cannot establish a Conversation owner. Observing never advances owner reads. The shell rollout does not depend on Conversation activation.
- For an interactive native pane, Runtime resolves the existing owner, worktree and attempt before requesting a PTY. The Daemon records the binding and reports process events back to Runtime. An owner disconnect leaves the child running. Reconcile missed events from the live inventory and available exit receipts on reconnect. Runtime reconciles those events against the current attempt before changing work state. A shell grant cannot enumerate or control that PTY. Structured transports such as ACP keep their existing I/O and recovery paths. An agent CLI typed manually into a shell remains an ordinary shell child unless explicitly admitted through Fleet's native workflow.

## 8. Delivery order and acceptance gates

Each increment is independently reviewable. Reuse the existing Node PTY and screen stack. No new dependency, orchestration database migration or user-managed background service is required.

| Increment | Scope | Acceptance |
| --- | --- | --- |
| P0 — Core Runtime and shared Daemon | Private provider, profile election, multi-session host, lifecycle operations, limits, reconnect and maintenance fencing | A Runtime integration test creates two shells in the same directory with Remote disabled and zero Runs. Verify one Daemon, distinct children and screens, Runtime retirement, reattachment to both original PTYs and isolated stop. No UI work required. |
| P1a — Unified Remote gateway | Authenticated Host and target selection, grants, multiple independent shells per Pairing, list, create, attach, switch, detach and stop | A phone switches between two shells on A, visits B and returns. No credential transfer. Restart Runtime and Gateway, then verify the same children and scoped revocation. |
| P1b — Existing native panes | Move interactive native PTYs behind the same provider and Daemon after native launch and recovery checks pass | One Daemon serves independent shells and native panes together. No change to local interaction, structured providers, native reservations or governance. |
| P2 — Conversation integration | Consume the independent Conversation rollout when available | Preserve history, receipts, owner reads and work links without duplicating provider state. |

**Migration.** Keep legacy Gateway shells and detached native pane hosts on their original lifecycle until they exit or the owner explicitly stops them. Confirm compatibility and drain the relevant legacy path before each cutover. For a given path allow exactly one creator. Never adopt a live PTY in place, silently relaunch a provider or interpret a legacy open as a takeover. Preserve Device records and native pane keys. Require incompatible clients to refresh or upgrade. Remove the old Gateway shell map and per-pane host launch path as each migration completes.

### Verification matrix

- **Core** — extend `tests/terminal.test.ts` and `tests/runtime.test.ts` with real PTYs through Runtime, without Remote configuration, Git history, Pairings or agent credentials. Verify distinct child identity, cwd, exported variables and screen sentinels. Verify shell operations leave a fresh orchestration database absent, allow a first valid chat and preserve existing schema versions.
- **Concurrency and failure** — race builds and callers at startup, admission, idle exit and maintenance. Lose create and input responses, expire a writer, deliver stale frames and detach late. Test incompatible versions, unavailable sockets, reused PIDs and Daemon death. Verify no duplicate launch, command replay, second active Daemon or guessed kill. Charge unresolved creates to quota.
- **Isolation** — flood one PTY, stall a reader and fail a parser. Verify bounded resource use and responsive input on a sibling. Run distinct worktrees and environments together. Verify native attachment, attempt guards, checkout identity, role isolation, agent holds and foreground job retirement. Never expose an agent pane through the shell API.
- **Remote** — extend `tests/remote.test.ts`, `tests/remote-host.test.ts`, `tests/remote-web.test.ts` and `tests/remote-tailscale.test.ts`. Exercise wrong Host, stale target, two tabs, unauthorized Pairings and revoked output. Leave a phone offline beyond the old timeout. Revoke or expire grants with Gateway and Runtime absent using persisted changes and controlled time. Verify administrative stop, upgrade and rollback with mixed ownership.
- **End to end** — run an agent on A and create a local shell via the test harness. Open two remote shells from a phone, switch Hosts and restart the Gateway and Runtime. Reattach to both original shells, stop one and revoke the phone. Confirm only the remaining phone shell stops and the local shell and agent continue.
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
[orca-host]: https://github.com/stablyai/orca/blob/96b0ec9c0e14a0903810a33f5663c7aa7b36c84f/src/shared/execution-host/execution-host.ts
[orca-registry]: https://github.com/stablyai/orca/blob/96b0ec9c0e14a0903810a33f5663c7aa7b36c84f/src/shared/execution-host/execution-host-registry-entry.ts
[orca-mobile-host]: https://github.com/stablyai/orca/blob/96b0ec9c0e14a0903810a33f5663c7aa7b36c84f/mobile/src/host-catalog/host-profile.ts
[orca-mobile-store]: https://github.com/stablyai/orca/blob/96b0ec9c0e14a0903810a33f5663c7aa7b36c84f/mobile/src/host-catalog/host-store.ts
[orca-instance]: https://github.com/stablyai/orca/blob/96b0ec9c0e14a0903810a33f5663c7aa7b36c84f/src/main/runtime/host-instance-identity.ts
[orca-env]: https://github.com/stablyai/orca/blob/96b0ec9c0e14a0903810a33f5663c7aa7b36c84f/src/main/runtime/environments/saved-runtime-environments.ts
[orca-session]: https://github.com/stablyai/orca/blob/96b0ec9c0e14a0903810a33f5663c7aa7b36c84f/src/main/runtime/agent-session/records/agent-session-record-store.ts
[orca-lease]: https://github.com/stablyai/orca/blob/96b0ec9c0e14a0903810a33f5663c7aa7b36c84f/src/main/runtime/agent-session/records/agent-session-record-leases.ts
[orca-run-bind]: https://github.com/stablyai/orca/blob/96b0ec9c0e14a0903810a33f5663c7aa7b36c84f/src/main/runtime/orchestration/db/runs/run-binding.ts
[orca-run-rpc]: https://github.com/stablyai/orca/blob/96b0ec9c0e14a0903810a33f5663c7aa7b36c84f/src/main/runtime/rpc/methods/orchestration/runs/runs.ts
[orca-assignee]: https://github.com/stablyai/orca/blob/96b0ec9c0e14a0903810a33f5663c7aa7b36c84f/src/main/runtime/rpc/methods/orchestration/chat-assignee-admission.ts
[orca-run-schema]: https://github.com/stablyai/orca/blob/96b0ec9c0e14a0903810a33f5663c7aa7b36c84f/src/main/runtime/orchestration/db/schema/create-core-tables-sql.ts
[orca-graph]: https://github.com/stablyai/orca/blob/96b0ec9c0e14a0903810a33f5663c7aa7b36c84f/src/main/runtime/orchestration/db/schema/create-graph-tables-sql.ts
[orca-replay]: https://github.com/stablyai/orca/blob/96b0ec9c0e14a0903810a33f5663c7aa7b36c84f/src/main/runtime/rpc/methods/terminal/terminal-subscribe-binary-resume.ts
[orca-input]: https://github.com/stablyai/orca/blob/96b0ec9c0e14a0903810a33f5663c7aa7b36c84f/src/main/runtime/rpc/methods/terminal/terminal-input-sequence-ledger.ts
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
[orca-pty]: https://github.com/stablyai/orca/blob/96b0ec9c0e14a0903810a33f5663c7aa7b36c84f/src/main/runtime/terminal/lifecycle/pty-registry-part.ts
[orca-launch]: https://github.com/stablyai/orca/blob/96b0ec9c0e14a0903810a33f5663c7aa7b36c84f/src/main/runtime/rpc/methods/terminal/terminal-lifecycle-methods.ts
[orca-list]: https://github.com/stablyai/orca/blob/96b0ec9c0e14a0903810a33f5663c7aa7b36c84f/src/main/runtime/rpc/methods/terminal/terminal-query-methods.ts
[orca-daemon]: https://github.com/stablyai/orca/blob/96b0ec9c0e14a0903810a33f5663c7aa7b36c84f/src/main/daemon/terminal-host/terminal-host.ts
[orca-supervision]: https://github.com/stablyai/orca/blob/96b0ec9c0e14a0903810a33f5663c7aa7b36c84f/src/main/orcad/daemon/orcad-daemon-supervision.ts
[fleet-hold]: https://github.com/gtchaos/coding-fleet/blob/4660138ed6821fe940f8d654a0afba1344f32b73/src/runtime/jobs/hold.ts
[orca-create-attach]: https://github.com/stablyai/orca/blob/96b0ec9c0e14a0903810a33f5663c7aa7b36c84f/src/main/daemon/terminal-host/terminal-host-session-create.ts
[orca-attachments]: https://github.com/stablyai/orca/blob/96b0ec9c0e14a0903810a33f5663c7aa7b36c84f/src/main/daemon/server/daemon-session-attachments.ts
[orca-live]: https://github.com/stablyai/orca/blob/96b0ec9c0e14a0903810a33f5663c7aa7b36c84f/src/main/daemon/sessions/session.ts
[fleet-attach]: https://github.com/gtchaos/coding-fleet/blob/4660138ed6821fe940f8d654a0afba1344f32b73/src/orchestration/attach.ts
