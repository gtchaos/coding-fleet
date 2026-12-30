# RFC — Fleet Runtime, a shared Terminal Daemon and multi-host Fleet Remote

**Proposed · 2026-12-30 · Design only**

## 1. Decision

**Fleet Runtime manages PTY sessions as a core capability. One detached Terminal Daemon per Fleet user profile owns all Fleet-managed PTYs. Fleet Remote remains the unified gateway for remote access.**

On a development host a phone can open a build shell and a log shell alongside a running agent. Closing the browser, switching Hosts or restarting the Gateway leaves all three running. On return the user selects either shell by ID and sees its current screen. Stopping the build shell leaves the log shell and agent alone. Runtime can also manage independent shells with Remote disabled and without a Run, Pairing or agent login.

Runtime starts the Daemon on demand as a separate OS process. Each shell or embedded agent has its own PTY and child process. Workspaces and origins in the same profile share that Daemon. No additional installation or public listener is required.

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
| Pairing and access | Invitations, Device credentials, scope, grants, renewal, replacement, expiry and revocation in the [Device registry][fleet-devices] | Only remotely initiated operations require remote authority. |
| Fleet Runtime | Typed application operations, caller and target checks, worktree validation, launch policy, native ownership and recovery decisions | Present authorized views of live Daemon inventory. Never infer liveness from tabs, a Run or a cached record. |
| Runtime terminal provider | Discover, start and reconnect to the Daemon, negotiate compatibility, translate typed operations and refresh workspace views | This is an internal adapter in Runtime. It owns neither PTYs nor a second live registry. |
| Terminal Daemon | Sole live PTY inventory, pending creates, child lifetime, screens, attachment ownership, ordered I/O, exit evidence and resource limits | Execute admitted requests. Enforce scoped access and hold shared agent access while managed agent PTYs run. No provider selection, Pairing issuance, work scheduling or network listener. |
| Native Session, Conversation and orchestration | Provider context and reservations, turns, conversation ownership, Runs, tasks, attempts, worktrees and delivery gates | A PTY is an execution resource. Closing a view cannot cancel work or grant agent authority. |
| Maintenance | Draining, upgrades, rollback and explicit administrative stop | Obtain verified inventory and stop outcomes through Runtime. |

**One remote entry point per Host.** The Gateway allowlists agent, observation, decision, terminal and maintenance requests. Forward application operations to Runtime and retain existing local control and supervisor paths. Never expose arbitrary RPC, private sockets or per-PTY HTTP servers. Switching Hosts connects directly to the destination Gateway with its own credentials.

## 3. Implementation basis and trade-offs

Code observations are pinned to Fleet [3ef7714](https://github.com/gtchaos/coding-fleet/commit/3ef7714165d6523e3a533ca30270693a4406059d), Orca [96b0ec9](https://github.com/stablyai/orca/commit/96b0ec9c0e14a0903810a33f5663c7aa7b36c84f) and Oh My Term [a67f709](https://github.com/oh-my-term/oh-my-term/commit/a67f709b2cb5bd56edbc48167f4b7812dc5b9aa0). Everything below concerning new Fleet behavior is proposed.

| Evidence | Decision for Fleet |
| --- | --- |
| Orca [terminal creation][orca-launch] deduplicates launches, [listing][orca-list] runs through Runtime, and the [PTY registry][orca-pty] refreshes workspace records from controller inventory. | Follow this management boundary. Clients get the same identity, admission and recovery rules. |
| Orca's [TerminalHost][orca-daemon] holds sessions and pending creations. Its [create path][orca-create-attach] distinguishes attach-only requests, [attachment tokens][orca-attachments] fence stale clients and each [session][orca-live] manages a PTY. [orcad supervision][orca-supervision] can disconnect from persistent daemons. | Adopt the same split between Runtime, a private provider and a persistent multi-session host. Use a single profile-wide Daemon from the first increment. Never silently fall back to an in-process PTY on connection failure. |
| Oh My Term separates [transport from process ownership][omt-holder] and scopes connections in its [device pool][omt-pool]. | Keep live PTYs across transport changes. Discard frames from obsolete connections. |
| Fleet [launches native panes][fleet-jobs] using a [detached host][fleet-pane] per pane. [Remote host actions][fleet-host] independently own [one shell per Device][fleet-shell] with a five-minute contact timeout. | Extract per-session behavior from the current host. Reuse the [PTY binding][fleet-pty], screen parser and private IPC conventions. Move both paths to the Daemon in stages, retaining native launch identities and reservations. |

Sharing one process reduces Node host overhead and centralizes limits. A fatal Daemon error can lose every PTY in the profile. Bound each session’s queues and screen history, isolate parser errors and process output fairly. A noisy shell or slow reader must not starve other PTYs.

### Runtime integration points

1. Add typed workspace terminal operations to the [RPC contract][fleet-rpc] and [router][fleet-router] before Run selection. Preserve the internal native `terminal` request and [interactive attach checks][fleet-attach]. A standalone shell never triggers agent discovery, a Run lock, dispatch, provider resume or a leader wake-up. Reject agent-role callers for user shells.
2. Preserve [Runtime][fleet-runtime] idle checks and existing job holds. The [scheduler][fleet-start] takes a [hold][fleet-hold] until child exit. For Daemon startup release it on verified readiness, failure or bounded handoff to recovery. A PTY alone never pins Runtime. Standalone shells skip agent access acquisition.
3. Share one handler for local and remote shell operations. Trust the existing same-user local boundary. Derive remote identity from the Gateway and repeat admission at execution as in [Remote Run admission][fleet-remote-rpc]. A browser can select an authorized workspace and send terminal input. Reject caller-supplied launch commands, arbitrary paths, environment, socket addresses, native handles and claims of local authority.
4. Supply per-launch argv, cwd, dimensions and environment. Recheck checkout identity and native role, attempt and reservation at launch. Never mutate process-wide state. The current [cleanEnv][fleet-env] strips turn markers only. Build shell environments from explicit host policy to avoid inheriting another session’s credentials or hooks.

## 4. Terminal contract and recovery

### Discovery and startup

The [Runtime endpoint][fleet-endpoint] is build-specific. Use one private, **build-independent** Daemon rendezvous per OS user and Fleet profile. Two compatible Runtime builds, two origins and two worktrees must find the same process. The IPC version describes Fleet's local protocol. It is independent of the OS PTY and agent protocols.

- Probe the private endpoint and verify directory and socket ownership, peer identity, profile, protocol capabilities and Daemon instance ID (epoch). Listen only on owner-restricted local IPC. Reject incompatible peers. A PID or socket path alone cannot establish identity.
- Only an admitted create can start a Daemon. Serialize startup and maintenance with a profile election lock. Recheck after acquiring it, reserve startup once, then perform a bounded readiness handshake. Concurrent callers join the same startup. Require proof of prior owner exit before replacing a stale endpoint. A timeout, an incompatible version or an unverifiable live owner blocks creation.
- Distinguish Daemon readiness from PTY readiness. A create succeeds only after child spawn and screen initialization with valid initial dimensions. Independent shells cannot wait for the first resize as existing panes can. Bound startup and account for unresolved children until reconciled.
- List, diagnostics, reconnect and stop never bootstrap a Daemon or launch a replacement child. Confirmed absence yields an empty live inventory. Report unavailable on ambiguous probes. Allow idle Daemon exit only after all live, pending and unresolved work clears and the advertised receipt window closes. Serialize that exit with new admissions.

### Identity and persistence

| Fact | Authority |
| --- | --- |
| Caller, workspace, native reservation and allowed launch kind | Runtime validates and supplies the binding. Only the native path can request an agent PTY. |
| Terminal ID, Daemon epoch, kind, directory identity and provenance | Immutable Daemon record. Runtime maps a remote shell to its Host, target and Pairing through the opaque access binding in §5. |
| Live PTY, child, screen revision, active controller and exit status | One in-memory Daemon session per PTY, keyed by a fresh opaque terminal ID. |
| Current remote permission | Shared read-only check of the current grant and target evidence. |
| Workspace list and labels | Disposable Runtime view, refreshed from verified Daemon inventory and filtered for the caller. |

Persist endpoint and coordination state only for discovery and maintenance. Keep bounded receipts in the Daemon and native ownership evidence in the existing records (§7). No per-shell reservation files, transcript or second SQLite catalog. Keep raw input, screens, tokens and environment out of logs. Rebuild Runtime views from verified inventory. Invalidate prior handles on epoch change and surface unconfirmed effects as unknown.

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

Start with short typed Runtime calls and bounded screen snapshots for independent shells. Reuse Remote's 80×26 view initially. Skip obsolete frames for slow readers. Avoid replaying raw control sequences. The lease governs the controller only. Loss of the last viewer never implies shell exit.

### Writer ownership

A Pairing can have two tabs. Each view gets a distinct attachment when admitted. The Daemon binds the writer to the terminal ID, epoch, caller, `controllerId` and generation, independently of the HTTP connection or Runtime process. A second tab sees busy with a retry deadline. There is no implicit takeover or read-only spectator mode in the first release.

- Use a short lease on the Daemon's monotonic clock. Advertise its duration and renewal cadence. Only the current writer's validated foreground requests renew it. Stop polling when hidden. Listing terminals or receiving a stale callback cannot extend the lease.
- On entering the background, Host switch or close, attempt detach and stop renewals. If detach is lost, let the lease expire. A returning client can resume a still-valid attachment with its handle or explicitly reattach after release. It cannot evict a newer writer.
- Fence the previous generation before admitting a new one. Settle pending writes or mark delivery unknown. Reject stale input, resize and detach. Drop delayed frames at the client. Scope sequence numbers and input receipts to the attachment generation. See Orca's [attachment tokens][orca-attachments] and [input ledger][orca-input].

### Reconnect and uncertain outcomes

- Deduplicate creates within an epoch by caller, target, request ID and normalized argument fingerprint. Reject conflicting reuse. Count live, pending and unresolved independent shells against an initial profile limit of eight. Reserve separate capacity for managed agent panes.
- On a lost reply, look up the original create. Never resubmit it automatically after a miss, expired receipt or epoch change. Require explicit intent for a fresh create.
- On reconnect use attach-only and a [current snapshot][orca-replay]. Allow the same authorized caller to query a prior receipt by terminal, epoch, controller, generation and sequence without reacquiring that writer. Distinguish accepted, refused before write and delivery unknown. An acknowledgement cannot prove command success. Never replay uncertain input automatically.
- Distinguish starting, running, stopping, exited, unavailable and lost from attachment state. A Daemon crash or reboot can destroy all managed PTYs in that profile. A screen cannot restore a shell. Never infer a safe kill from PID reuse or timeout. Reconcile native ownership through Runtime before any explicit native resume.

## 5. Multi-host access and authorization

### Host and Pairing

Follow Orca's [execution locations][orca-host], [host registry][orca-registry] and distinction between [mobile profiles][orca-mobile-host] and [credentials][orca-mobile-store]. Keep Fleet's [existing origins and private control socket][fleet-control] and [browser directory][fleet-workbench].

| Term | Scope |
| --- | --- |
| Host | One installation/profile identity persisted privately and atomically across restarts and builds. The profile can serve multiple origins. |
| Endpoint | Canonical HTTPS origin saved with a client-local alias. An address can change independently of the Host. |
| Target | Host ID plus the existing opaque origin/workspace scope. Check the selected worktree separately. Local operation requires only the local profile and workspace. |
| Pairing | A Device grant for one target. Retain the Device storage, CLI and API names. Two tabs can share a Pairing. Different origins require independent grants. |
| Connection | Temporary transport. A client can reconnect without changing execution ownership. |

Bookmarks are origin-local. Saving B on A does not populate B’s list. Show the current Host and preserve a quick return path via browser history or the original tab. Support direct entry through bookmarks. Keep credentials, handles and drafts out of links. Other origins have unknown status. Defer shared directories, cross-origin polling and aggregated search.

Allow authenticated observers to read Host ID, target, label and capabilities. Require the expected identity on new operations. Block mismatches and incompatible protocols. On switch, detach old views, reject late responses and scope drafts to their destination. Forgetting a bookmark preserves grants. Reinitialize copied profiles before serving. An owner reset retires old grants and affected shells. See Orca's [instance identity][orca-instance] and [environment subscriptions][orca-env].

### Who can see and control a terminal?

| Caller | Local shell | Shell created via Pairing A | Native agent pane |
| --- | --- | --- | --- |
| Local profile owner | Manage through Runtime | Inspect and explicitly stop through Runtime. No implicit writer takeover. | Existing native controls |
| Pairing A with terminal grant on the exact target | Hidden | List, attach, use, detach and stop | Existing authorized agent operations only |
| Another Pairing or a caller without the required grant | Hidden | Hidden | Existing authorized agent operations only |

These are API visibility rules. A [terminal grant][fleet-actions] permits commands with the host user's full OS privileges, including access outside a worktree. It remains separately granted and excluded from allow-all. Fleet cannot enforce application-level isolation against arbitrary shell commands by the same OS user. Keep publication, decision and approval checks independent.

### Transport, grant and PTY lifetime

The [Gateway][fleet-server] verifies origin, credential and allowed fields, then rechecks authorization before returning data. Runtime revalidates caller, grant and target at execution. Only Fleet Remote mutates the [Device registry][fleet-devices]. Reuse its durable evidence through a shared read-only check. No second grant database or authorization service is required.

Runtime supplies `TerminalAccessBinding { scopeId, grantId, expiresAt }` only for remote shells. The opaque scope binds Host and target. The Daemon receives no bearer token or URL and knows nothing about Pairing flows.

- Check fresh persisted evidence before spawn, on protected operations, at expiry and periodically while detached. The shared check returns the current deadline and grant revision or a denial. Never rely on the Gateway’s cached snapshot.
- Bind requests and controllers to the admitted revision and scope admission generation. Reject stale operations at execution and before returning output. Only explicit renewal may extend the deadline.

| Event | Access and execution |
| --- | --- |
| Phone offline or Gateway unavailable | Let the writer lease expire. Retain the PTY while the grant is valid. |
| Explicit renewal before expiry | Require the current credential and fresh host approval for the same Host, target, Device ID and permissions. Atomically verify the expected grant revision, rotate the credential and advance expiry and revision. Fence old streams and attachments. Reattach to the existing shells after authentication with the new credential. |
| Re-pair or replace | Existing exchange issues a new Device ID. Warn about affected shells before confirmation. Retire the old grant and stop its shells. The new Pairing inherits no terminal rights from the old one. |
| Expiry, revocation, loss of terminal permission or invalid target | Deny further access and stop only the affected remote shells. A later grant cannot revive them. |

Today grants expire after 30 days and exchange replaces the ID. Add renewal as an explicit operation. Reconnect and routine traffic never extend a grant. Serialize renewal with expiry and revocation. A stale renewal must fail after revocation, even if the request was already in flight. On a lost reply, check the original request outcome before trying again. If the new credential is unavailable, require explicit host-assisted recovery. Never restore a superseded credential.

Commit revocation before closing streams and requesting scoped stop through Runtime. On missing or invalid evidence fail closed. Define and test a maximum detection delay for detached sessions with both Runtime and Gateway down. Report denied access separately from confirmed child exit. Already admitted commands and independently detached descendants may outlive revocation. Deliberate removal of a served scope retires its grants. Temporary transport failure leaves them intact.

## 6. Shutdown, upgrades and recovery

| Event | Expected outcome |
| --- | --- |
| Close a view, background a phone, switch Host or lose network | Detach or expire the writer. Authorized shells and agents continue. |
| Runtime idle exit or restart | Disconnect the provider. The Daemon keeps PTYs running. Rebuild views from its inventory on demand. |
| Gateway crash, transport teardown or same-build replacement | Close connections. Retain authorized PTYs even past the legacy five-minute timeout. |
| Explicit local `fleet remote stop` | Close remote admission and drain remote-created independent shells for the stopped scope. Preserve local shells, native panes, Runs and the shared Daemon while needed. |
| Explicit stop of one shell | Terminate and reap only that session. Release its queues and writer. Record the observed exit. |
| Daemon process loss or machine reboot | Invalidate old handles. Report lost PTYs and unresolved side effects. Preserve durable work records and use existing agent recovery rules. |

Separate explicit stop from transport cleanup. Persist a scope-specific admission fence before enumerating remote shells. Reject stale creates, account for in-flight launches, stop matching shells through Runtime and recheck before reporting completion. Provide the local owner with an on-demand Runtime cleanup path even when the Gateway control socket is absent. If Runtime is unavailable, leave admission closed and report outstanding cleanup. Reopening access requires explicit re-enable and a fresh admission generation.

### Component compatibility

| Change | Required action |
| --- | --- |
| Web assets | Refresh the view. Unsupported clients must refresh before new operations. Keep the PTYs. |
| Gateway restart or compatible update | Reauthenticate and reconnect. Preserve valid grants and PTYs. |
| Runtime update or rollback | Honor existing job and client retirement checks. A compatible Runtime can reconnect to an older live Daemon after verifying protocol, binding formats and capabilities. |
| Daemon replacement or incompatible change | Block new affected creates, wait for live, pending and unresolved PTYs to drain, then replace the Daemon. No live PTY migration in this release. |
| Agent CLI update or account switch | Preserve the exclusive [agent maintenance check][fleet-updater] in §7. An ordinary shell alone cannot block it. |

Replace the [process-local shell count][fleet-maintenance] with a verified Runtime query. Apply the strictest rule to a bundle. Verify both candidate and rollback compatibility before [activation][fleet-supervisor]. Unknown compatibility requires a drain. Fence creates across builds during final checks, including first startup. Release the fence after safe completion or cancellation. Never kill PTYs automatically or start a second Daemon. Return only an authorized impact summary.

## 7. Native agent ownership and recovery

A [Session][fleet-glossary] belongs to a native CLI. A manually launched CLI remains a shell child. Preserve [observation][fleet-observe], [session streams][fleet-session], explicit fork and idle resume. Leave structured protocols and [full-screen attach via inherited stdio][fleet-stdio] unchanged. Follow Orca’s separation of [agent records][orca-session] and [leases][orca-lease] from PTY inventory.

### Bind each managed pane to its own lifetime

Today [reserve][fleet-attach] records the host PID, [attached][fleet-alive] checks that process and [pane discovery][fleet-panes] uses the PID to locate the socket. A shared Daemon may still be alive after one worker exits. Conversely, Runtime can die while the worker continues. Neither PID proves that the pane is still attached.

Store `TerminalBinding { terminalId, daemonEpoch, attachmentId }` in the existing native attachment record. The stable `attachmentId` identifies the native reservation for this attempt. Rotating the viewer’s `controllerId` cannot release it. Keep Run, participant, provider Session, checkout and writer token checks. Standalone CLIs retain checkout and tool identity. Forks never acquire the original writer.

1. **Reserve.** After initial admission, obtain the Daemon epoch outside the Run lock. Under the existing Run guard, revalidate the attempt and checkout, acquire the [native writer claim][fleet-writers] and persist the pending reservation ID and epoch before spawn. Use that ID for idempotent native launch and lookup across Runtime restarts.
2. **Launch.** The Daemon checks the supplied binding and acquires shared agent access before spawn. Runtime records the child PID and start evidence from the launch result or reconciliation query. Commit the exact binding only if reservation and attempt still match. The pending claim blocks other writers throughout this gap, even if Runtime dies. The Daemon never edits Run or writer records.
3. **Reconcile.** Before reconnect, resume, dispatch, recovery or a competing claim, resolve migrated bindings by reservation and epoch. Consult pending launches, live inventory and exit receipts. Repair a pending binding only from a verified matching launch. Replace PID-only checks on every migrated path. Missing evidence, unavailable IPC or a surviving child after Daemon loss blocks automatic resume. Never kill a PID read from disk.
4. **Release.** On verified exit, Runtime compares the attempt, reservation ID, binding and writer token. Make cleanup idempotent, including retry after a missed event or partially completed release. Preserve the existing checkout inspection and wake rules. A late exit from an earlier attempt cannot clear its successor. Missing exit evidence requires explicit recovery. Keep checkouts and claims intact while ownership is unresolved.

### Agent maintenance lock

Reuse the cross-build [agent access lock][fleet-lock]. Runtime keeps the existing shared protection for structured agent work. The Daemon acquires shared access before the first Fleet-managed agent PTY starts and holds it until the last such pending or live child settles. Keep protection continuous during handoff and Runtime retirement. Release on confirmed launch failure or exit. An idle Daemon or ordinary shell needs no agent lock. Detaching all views leaves a live agent protected.

Daemon death can release the process lock while a child survives. Under exclusive access, check unresolved launches and native claims again before updating or switching accounts. Keep the lock until completion. For managed panes without a Run, retain pending and child evidence in writer storage by launch identity without reserving a provider Session. Block maintenance if ownership remains unresolved.

## 8. Delivery order and acceptance gates

Ship four reviewable changes. Reuse the existing Node PTY and screen stack. Keep Remote optional. No new dependency, orchestration database migration or local terminal UI is required.

| PR | Scope | Gate before enabling the path |
| --- | --- | --- |
| 1. Terminal Daemon | Private IPC, profile election, per-PTY lifecycle, quotas, snapshots and controller leases | Harness starts two real shells in one directory. Verify one Daemon, distinct children and screens, independent stop and bounded output under load. |
| 2. Runtime terminal provider | Typed operations, admission, discovery, lookup, reconciliation and maintenance inventory | With Remote disabled and no Run or agent login, let Runtime retire. Reattach to the same children. Verify compatible and incompatible builds and no duplicate launches. |
| 3. Fleet Remote | Host navigation, grant renewal and revocation, scoped multi-shell controls and component upgrade checks | Switch A → B → A, including a return path with separate origin storage. Survive phone sleep and Gateway restart. Revoke one Pairing without affecting other owners. |
| 4. Native pane migration | Replace per-pane hosts, PID-based ownership and maintenance protection for embedded agent PTYs | Require every native recovery and lock case below. Keep existing TUI behavior, full-screen attachment and structured providers unchanged. |

**Migration.** Drain legacy Gateway shells and per-pane hosts on their original paths before each cutover. Require client compatibility and one creator per path. Never adopt a live PTY in place, silently relaunch a provider or turn a legacy open into a takeover. Preserve Device records and native pane keys. Remove each old launch path after its cutover.

### Verification matrix

- **Daemon and Runtime** — extend `tests/terminal.test.ts` and `tests/runtime.test.ts`. Race startup, idle exit and maintenance from two builds. Drop create and input replies. Test expired receipts, incompatible peers, PID reuse and loss of the Daemon. Assert no duplicate launch, replay or guessed kill. Flood one PTY, stall a reader and fail a parser. Verify isolation of sibling input, screens, cwd, environment and limits.
- **Remote** — extend `tests/remote.test.ts`, `tests/remote-host.test.ts`, `tests/remote-web.test.ts` and `tests/remote-tailscale.test.ts`. Test two tabs sharing a grant, a dropped detach, lease expiry, stale detach, input and resize. Keep a phone offline past five minutes. Verify a successful same-ID renewal retains both children and rejects the old credential. Race renewal with revocation. Test replacement, expiry and invalid targets with the Gateway and Runtime absent. Exercise explicit stop, compatible rollback and drain cancellation.
- **Native migration** — extend `tests/session.test.ts`, `tests/terminal.test.ts` and `tests/runtime.test.ts`. Exit one agent while a sibling keeps the Daemon alive. Drop its exit event, retry cleanup and deliver a stale exit after a new attempt. Kill Runtime between reserve, spawn and binding. Verify exactly one writer, correct checkout inspection and safe reconciliation. Simulate Daemon loss with a surviving child. Block duplicate resume, dispatch and exclusive updates until resolved. Verify a pure shell permits maintenance and a managed pane prevents it across Runtime restarts.
- **Compatibility** — keep `tests/conversations.test.ts` as regression coverage. Shell-only actions must leave an absent [orchestration database][fleet-store] absent, preserve existing schema versions and allow the first valid chat. Keep [chat recovery][fleet-chat], Run ownership, review and publication checks unchanged.
- **End to end** — on Host A run a managed agent and a local test shell. From a phone open two shells, visit B and return. Restart the Gateway and Runtime. Confirm both original children, stop one and revoke the phone. Only its remaining shell should exit.

Follow the project checks for each implementation change. This proposal makes no claims of measured performance or completed runtime tests. See the [current design][fleet-design] and [Remote guide][fleet-remote] for deployed behavior.

[fleet-remote]: https://github.com/gtchaos/coding-fleet/blob/3ef7714165d6523e3a533ca30270693a4406059d/docs/remote.md
[fleet-design]: https://github.com/gtchaos/coding-fleet/blob/3ef7714165d6523e3a533ca30270693a4406059d/docs/design.md
[fleet-agents]: https://github.com/gtchaos/coding-fleet/blob/3ef7714165d6523e3a533ca30270693a4406059d/AGENTS.md
[fleet-devices]: https://github.com/gtchaos/coding-fleet/blob/3ef7714165d6523e3a533ca30270693a4406059d/src/remote/devices.ts
[fleet-control]: https://github.com/gtchaos/coding-fleet/blob/3ef7714165d6523e3a533ca30270693a4406059d/src/remote/control.ts
[fleet-server]: https://github.com/gtchaos/coding-fleet/blob/3ef7714165d6523e3a533ca30270693a4406059d/src/remote/server.ts
[fleet-actions]: https://github.com/gtchaos/coding-fleet/blob/3ef7714165d6523e3a533ca30270693a4406059d/src/remote/access.ts
[fleet-host]: https://github.com/gtchaos/coding-fleet/blob/3ef7714165d6523e3a533ca30270693a4406059d/src/remote/host.ts
[fleet-shell]: https://github.com/gtchaos/coding-fleet/blob/3ef7714165d6523e3a533ca30270693a4406059d/src/remote/terminal.ts
[fleet-pane]: https://github.com/gtchaos/coding-fleet/blob/3ef7714165d6523e3a533ca30270693a4406059d/src/terminal/host.ts
[fleet-pty]: https://github.com/gtchaos/coding-fleet/blob/3ef7714165d6523e3a533ca30270693a4406059d/src/terminal/pty.ts
[fleet-observe]: https://github.com/gtchaos/coding-fleet/blob/3ef7714165d6523e3a533ca30270693a4406059d/src/runtime/rpc/methods/runs/observe.ts
[fleet-remote-rpc]: https://github.com/gtchaos/coding-fleet/blob/3ef7714165d6523e3a533ca30270693a4406059d/src/runtime/rpc/methods/runs/remote.ts
[fleet-session]: https://github.com/gtchaos/coding-fleet/blob/3ef7714165d6523e3a533ca30270693a4406059d/src/runtime/rpc/methods/sessions.ts
[orca-host]: https://github.com/stablyai/orca/blob/96b0ec9c0e14a0903810a33f5663c7aa7b36c84f/src/shared/execution-host/execution-host.ts
[orca-registry]: https://github.com/stablyai/orca/blob/96b0ec9c0e14a0903810a33f5663c7aa7b36c84f/src/shared/execution-host/execution-host-registry-entry.ts
[orca-mobile-host]: https://github.com/stablyai/orca/blob/96b0ec9c0e14a0903810a33f5663c7aa7b36c84f/mobile/src/host-catalog/host-profile.ts
[orca-mobile-store]: https://github.com/stablyai/orca/blob/96b0ec9c0e14a0903810a33f5663c7aa7b36c84f/mobile/src/host-catalog/host-store.ts
[orca-instance]: https://github.com/stablyai/orca/blob/96b0ec9c0e14a0903810a33f5663c7aa7b36c84f/src/main/runtime/host-instance-identity.ts
[orca-env]: https://github.com/stablyai/orca/blob/96b0ec9c0e14a0903810a33f5663c7aa7b36c84f/src/main/runtime/environments/saved-runtime-environments.ts
[orca-session]: https://github.com/stablyai/orca/blob/96b0ec9c0e14a0903810a33f5663c7aa7b36c84f/src/main/runtime/agent-session/records/agent-session-record-store.ts
[orca-lease]: https://github.com/stablyai/orca/blob/96b0ec9c0e14a0903810a33f5663c7aa7b36c84f/src/main/runtime/agent-session/records/agent-session-record-leases.ts
[orca-replay]: https://github.com/stablyai/orca/blob/96b0ec9c0e14a0903810a33f5663c7aa7b36c84f/src/main/runtime/rpc/methods/terminal/terminal-subscribe-binary-resume.ts
[orca-input]: https://github.com/stablyai/orca/blob/96b0ec9c0e14a0903810a33f5663c7aa7b36c84f/src/main/runtime/rpc/methods/terminal/terminal-input-sequence-ledger.ts
[omt-holder]: https://github.com/oh-my-term/oh-my-term/blob/a67f709b2cb5bd56edbc48167f4b7812dc5b9aa0/docs/guides/omtc-holder.md
[omt-pool]: https://github.com/oh-my-term/oh-my-term/blob/a67f709b2cb5bd56edbc48167f4b7812dc5b9aa0/crates/omtn-desktop/src/device_pool.rs
[fleet-workbench]: https://github.com/gtchaos/coding-fleet/blob/3ef7714165d6523e3a533ca30270693a4406059d/src/remote/web/workbench.js
[fleet-maintenance]: https://github.com/gtchaos/coding-fleet/blob/3ef7714165d6523e3a533ca30270693a4406059d/src/remote/maintenance.ts
[fleet-supervisor]: https://github.com/gtchaos/coding-fleet/blob/3ef7714165d6523e3a533ca30270693a4406059d/src/remote/supervisor.ts
[fleet-jobs]: https://github.com/gtchaos/coding-fleet/blob/3ef7714165d6523e3a533ca30270693a4406059d/src/runtime/rpc/methods/jobs.ts
[fleet-router]: https://github.com/gtchaos/coding-fleet/blob/3ef7714165d6523e3a533ca30270693a4406059d/src/runtime/rpc/methods/routing.ts
[fleet-rpc]: https://github.com/gtchaos/coding-fleet/blob/3ef7714165d6523e3a533ca30270693a4406059d/src/runtime/rpc/protocol.ts
[fleet-runtime]: https://github.com/gtchaos/coding-fleet/blob/3ef7714165d6523e3a533ca30270693a4406059d/src/runtime/server.ts
[fleet-endpoint]: https://github.com/gtchaos/coding-fleet/blob/3ef7714165d6523e3a533ca30270693a4406059d/src/runtime/rpc/endpoint.ts
[fleet-start]: https://github.com/gtchaos/coding-fleet/blob/3ef7714165d6523e3a533ca30270693a4406059d/src/runtime/jobs/scheduler.ts
[fleet-store]: https://github.com/gtchaos/coding-fleet/blob/3ef7714165d6523e3a533ca30270693a4406059d/src/store/db/orchestration-connection.ts
[fleet-glossary]: https://github.com/gtchaos/coding-fleet/blob/3ef7714165d6523e3a533ca30270693a4406059d/docs/glossary.md
[orca-pty]: https://github.com/stablyai/orca/blob/96b0ec9c0e14a0903810a33f5663c7aa7b36c84f/src/main/runtime/terminal/lifecycle/pty-registry-part.ts
[orca-launch]: https://github.com/stablyai/orca/blob/96b0ec9c0e14a0903810a33f5663c7aa7b36c84f/src/main/runtime/rpc/methods/terminal/terminal-lifecycle-methods.ts
[orca-list]: https://github.com/stablyai/orca/blob/96b0ec9c0e14a0903810a33f5663c7aa7b36c84f/src/main/runtime/rpc/methods/terminal/terminal-query-methods.ts
[orca-daemon]: https://github.com/stablyai/orca/blob/96b0ec9c0e14a0903810a33f5663c7aa7b36c84f/src/main/daemon/terminal-host/terminal-host.ts
[orca-supervision]: https://github.com/stablyai/orca/blob/96b0ec9c0e14a0903810a33f5663c7aa7b36c84f/src/main/orcad/daemon/orcad-daemon-supervision.ts
[fleet-hold]: https://github.com/gtchaos/coding-fleet/blob/3ef7714165d6523e3a533ca30270693a4406059d/src/runtime/jobs/hold.ts
[orca-create-attach]: https://github.com/stablyai/orca/blob/96b0ec9c0e14a0903810a33f5663c7aa7b36c84f/src/main/daemon/terminal-host/terminal-host-session-create.ts
[orca-attachments]: https://github.com/stablyai/orca/blob/96b0ec9c0e14a0903810a33f5663c7aa7b36c84f/src/main/daemon/server/daemon-session-attachments.ts
[orca-live]: https://github.com/stablyai/orca/blob/96b0ec9c0e14a0903810a33f5663c7aa7b36c84f/src/main/daemon/sessions/session.ts
[fleet-attach]: https://github.com/gtchaos/coding-fleet/blob/3ef7714165d6523e3a533ca30270693a4406059d/src/orchestration/attach.ts
[fleet-writers]: https://github.com/gtchaos/coding-fleet/blob/3ef7714165d6523e3a533ca30270693a4406059d/src/orchestration/session.ts
[fleet-alive]: https://github.com/gtchaos/coding-fleet/blob/3ef7714165d6523e3a533ca30270693a4406059d/src/agents/agents.ts
[fleet-panes]: https://github.com/gtchaos/coding-fleet/blob/3ef7714165d6523e3a533ca30270693a4406059d/src/tui/panes.ts
[fleet-lock]: https://github.com/gtchaos/coding-fleet/blob/3ef7714165d6523e3a533ca30270693a4406059d/src/runtime/agent-access.ts
[fleet-updater]: https://github.com/gtchaos/coding-fleet/blob/3ef7714165d6523e3a533ca30270693a4406059d/src/remote/agents.ts
[fleet-stdio]: https://github.com/gtchaos/coding-fleet/blob/3ef7714165d6523e3a533ca30270693a4406059d/src/runtime/rpc/session.ts
[fleet-env]: https://github.com/gtchaos/coding-fleet/blob/3ef7714165d6523e3a533ca30270693a4406059d/src/agents/stream.ts
[fleet-chat]: https://github.com/gtchaos/coding-fleet/blob/3ef7714165d6523e3a533ca30270693a4406059d/src/orchestration/chat.ts
