# RFC — Fleet Runtime, shared PTYs and one-hop Fleet Remote access

**Proposed · 2026-12-30 · Design only**

## 1. Decision

**Fleet Runtime manages PTY sessions as a core capability. One detached Terminal Daemon per Fleet user profile owns all Fleet-managed PTYs. Fleet Remote remains the unified gateway for remote access.**

**One browser page can manage multiple Hosts.** A phone pairs with Fleet Remote on a Mac (A). With explicit permission the same page can show the Mac, an AWS development machine (B) and an office machine (C). The user can watch an agent on B, open two independent shells there and switch to C without loading another website. Only A needs to be reachable from the phone. A must be able to reach each selected peer.

Each machine runs the same Fleet software. Host Registry and Relay are optional modules inside Fleet Remote. No central Fleet service is required. Direct access to a single Host keeps working with relay disabled.

Runtime starts the Daemon on demand as a separate OS process. Each shell or embedded agent has its own PTY and child process. Workspaces and origins in the same profile share that Daemon. No additional installation or public listener is required.

**Local UX stays unchanged.** Ghostty and iTerm2 already provide tabs, splits and ordinary local shells. Fleet leaves those PTYs alone. The local TUI keeps its existing conversation, Run and native agent pane workflows. This RFC adds no local terminal picker, tabs, splits, shell shortcuts or shell-management CLI workflow. Only the Remote client needs a user-facing list of independent terminals.

## 2. Architecture

### Two Host roles, one optional hop

For each operation, the **Paired Host** is the browser's authenticated Fleet peer. The **Execution Host** owns the workspace, Runtime, agent or PTY. The same Host can play both roles. A connection describes a temporary transport between peers. Connected and offline describe the state of each link.

```mermaid
flowchart TD
  Phone["Phone · one origin"] -->|Device pairing| A["Mac A · Fleet Remote"]
  A -->|A selected| RA["Runtime A"]
  A --> Registry["Host Registry on A"]
  A -->|B or C selected| Relay["Relay inside A"]
  Relay -->|Delegated call| B["AWS B · Fleet Remote"]
  Relay -->|Delegated call| C["Office C · Fleet Remote"]
  B --> RB["Runtime B"]
  C --> RC["Runtime C"]
```

| User action | Paired Host | Execution Host | Connections used |
| --- | --- | --- | --- |
| Open a Mac shell | Mac A | Mac A | Phone → A |
| Open an AWS shell from the Mac page | Mac A | AWS B | Phone → A and A → B |
| Switch to the office agent from that page | Mac A | Office C | Phone → A and A → C |
| Separately pair the browser directly with AWS | AWS B | AWS B | Phone → B with its own grant |

The phone can stay connected to A while A loses its connection to B. Show B as unavailable and keep A and C usable. Losing the phone connection leaves its pairing record intact. Execution never moves between Hosts when a route changes.

### Inside each Execution Host

```mermaid
flowchart TD
  Phone["Paired client or authorized peer"] --> Gateway["Fleet Remote gateway"]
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
| Remote Web | One Host selector, per-target Agent and Terminal lists, focus, drafts and view state | Talk only to the Paired Host. Keep the active destination visible before sending input. |
| Fleet Remote Gateway | Authenticate browser or peer requests, authorize targets, filter responses and dispatch locally or to one peer | Maintain one logical Gateway per profile. Remove Gateway PTY spawning, shell maps and inactivity timers after cutover. |
| Host Registry inside Remote | Approved peer Host IDs, endpoints, aliases, scopes, trust references and capabilities | Keep records private to the profile. Derive reachability from current connections. Never persist a second session catalog. |
| Relay inside Remote | Delegated calls, routing, bounded response forwarding and connection cleanup | One hop, typed operations only. No PTYs, agent scheduling, arbitrary RPC tunnel or listener per terminal. |
| Pairing and access | Invitations, Device credentials, scope, grants, renewal, replacement, expiry and revocation in the [Device registry][fleet-devices] | Only remotely initiated operations require remote authority. |
| Fleet Runtime | Typed application operations, caller and target checks, worktree validation, launch policy, native ownership and recovery decisions | Present authorized views of live Daemon inventory. Never infer liveness from tabs, a Run or a cached record. |
| Runtime terminal provider | Discover, start and reconnect to the Daemon, negotiate compatibility, translate typed operations and refresh workspace views | This is an internal adapter in Runtime. It owns neither PTYs nor a second live registry. |
| Terminal Daemon | Sole live PTY inventory, pending creates, child lifetime, screens, attachment ownership, ordered I/O, exit evidence and resource limits | Execute admitted requests. Enforce scoped access and hold shared agent access while managed agent PTYs run. No provider selection, Pairing issuance, work scheduling or network listener. |
| Native Session, Conversation and orchestration | Provider context and reservations, turns, conversation ownership, Runs, tasks, attempts, worktrees and delivery gates | A PTY is an execution resource. Closing a view cannot cancel work or grant agent authority. |
| Maintenance | Draining, upgrades, rollback and explicit administrative stop | Obtain verified inventory and stop outcomes through Runtime. |

## 3. Implementation basis and trade-offs

Code observations are pinned to Fleet [118cb93](https://github.com/gtchaos/coding-fleet/commit/118cb93249401ff0fd9079170b0cbb9e8ffa2649), Orca [0275bf0](https://github.com/stablyai/orca/commit/0275bf093949365dfa05d8dc9b1b5304495b83ec) and Oh My Term [a67f709](https://github.com/oh-my-term/oh-my-term/commit/a67f709b2cb5bd56edbc48167f4b7812dc5b9aa0). Everything below concerning new Fleet behavior is proposed.

| Evidence | Decision for Fleet |
| --- | --- |
| Orca's [mobile workspace client][orca-workspace] distinguishes its paired peer from the workspace server. Its [scoped RPC client][orca-route] carries the execution destination on calls and subscriptions. | Keep the browser paired to A and select B explicitly for a workspace. An unavailable B must never fall back to A. |
| Orca's [desktop relay][orca-relay] uses [delegated phone grants][orca-delegate] and routes [terminal channels][orca-binary] to the matching link. | Adapt the one-hop route to Fleet's existing typed operations and bounded screen snapshots. Keep destination authorization and all PTY state on B. |
| Orca's [native mobile clients][orca-multi] can connect to multiple peers and [deduplicate workspaces][orca-dedup]. The [browser environment API][orca-web] keeps a single paired server. | Fleet's one-page browser UX is a proposal. Defer simultaneous direct connections from a native client. |
| Orca [terminal creation][orca-launch] deduplicates launches, [listing][orca-list] runs through Runtime, and the [PTY registry][orca-pty] refreshes workspace records from controller inventory. | Follow this management boundary. Clients get the same identity, admission and recovery rules. |
| Orca's [TerminalHost][orca-daemon] holds sessions and pending creations. Its [create path][orca-create-attach] distinguishes attach-only requests, [attachment tokens][orca-attachments] fence stale clients and each [session][orca-live] manages a PTY. [orcad supervision][orca-supervision] can disconnect from persistent daemons. | Adopt the same split between Runtime, a private provider and a persistent multi-session host. Use a single profile-wide Daemon from the first increment. Never silently fall back to an in-process PTY on connection failure. |
| Oh My Term separates [transport from process ownership][omt-holder] and scopes connections in its [device pool][omt-pool]. | Keep live PTYs across transport changes. Discard frames from obsolete connections. |
| Fleet [launches native panes][fleet-jobs] using a [detached host][fleet-pane] per pane. [Remote host actions][fleet-host] independently own [one shell per Device][fleet-shell] with a five-minute contact timeout. | Extract per-session behavior from the current host. Reuse the [PTY binding][fleet-pty], screen parser and private IPC conventions. Move both paths to the Daemon in stages, retaining native launch identities and reservations. |

Sharing one process reduces Node host overhead and centralizes limits. A fatal Daemon error can lose every PTY in the profile. Bound each session’s queues and screen history, isolate parser errors and process output fairly. A noisy shell or slow reader must not starve other PTYs.

### Runtime integration points

1. Add typed workspace terminal operations to the [RPC contract][fleet-rpc] and [router][fleet-router] before Run selection. Preserve the internal native `terminal` request and [interactive attach checks][fleet-attach]. A standalone shell never triggers agent discovery, a Run lock, dispatch, provider resume or a leader wake-up. Reject agent-role callers for user shells.
2. Preserve [Runtime][fleet-runtime] idle checks and existing job holds. The [scheduler][fleet-start] takes a [hold][fleet-hold] until child exit. For Daemon startup release it on verified readiness, failure or bounded handoff to recovery. A PTY alone never pins Runtime. Standalone shells skip agent access acquisition.
3. Share one handler for local and remote shell operations. Trust the existing same-user local boundary. Derive direct or delegated identity from the Execution Host Gateway and repeat admission at execution as in [Remote Run admission][fleet-remote-rpc]. A browser can select an authorized workspace and send terminal input. Reject caller-supplied launch commands, arbitrary paths, environment, socket addresses, native handles and claims of local authority.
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
| Terminal ID, Daemon epoch, kind, directory identity and provenance | Immutable Daemon record. Runtime maps a remote shell to its execution target and direct or delegated grant through the opaque access binding in §5. |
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

- Deduplicate creates within an epoch by execution grant, target and request ID. Compare the normalized arguments on reuse. For local requests use the local caller instead of a grant. Reject conflicting reuse. Count live, pending and unresolved independent shells against an initial profile limit of eight. Reserve separate capacity for managed agent panes.
- On a lost reply, look up the original create. Never resubmit it automatically after a miss, expired receipt or epoch change. Require explicit intent for a fresh create.
- On reconnect use attach-only and a [current snapshot][orca-replay]. Allow the same authorized caller to query a prior receipt by terminal, epoch, controller, generation and sequence without reacquiring that writer. Distinguish accepted, refused before write and delivery unknown. An acknowledgement cannot prove command success. Never replay uncertain input automatically.
- Distinguish starting, running, stopping, exited, unavailable and lost from attachment state. A Daemon crash or reboot can destroy all managed PTYs in that profile. A screen cannot restore a shell. Never infer a safe kill from PID reuse or timeout. Reconcile native ownership through Runtime before any explicit native resume.

## 5. Multi-host access and authorization

### Host Registry and setup

Follow Orca's [execution locations][orca-host], [registry][orca-registry] and separation of [profiles][orca-mobile-host] from [credentials][orca-mobile-store]. Keep Fleet's [origin and workspace scopes][fleet-devices] and [private owner control path][fleet-control].

| Term | Scope |
| --- | --- |
| Host | One installation/profile ID persisted privately across restarts and builds. A profile can serve multiple origins. |
| Endpoint | A configured HTTPS origin for reaching a peer. Its alias and address can change independently of identity. |
| Target | Execution Host ID plus the opaque origin/workspace scope issued by that Host. Validate the selected worktree separately. |
| Pairing | A browser Device grant on the Paired Host. Two tabs can share a Pairing. A different direct origin requires its own Pairing. |
| Delegation | A target-issued grant bound to one trusted peer, source Pairing, target, capability set and expiry. Each source Pairing has its own authority on B. |

1. **Register.** The owner enables Remote on B, approves a link for A and selects the allowed target and maximum capabilities. The owner on A adds B through local control. Proposed owner commands are `fleet remote host add aws`, `fleet remote host list` and `fleet remote host remove aws`. Read sensitive setup material through a private prompt. Keep peer credentials in owner-only storage, outside bookmarks, URLs, logs and browser responses.
2. **Verify.** A verifies B's endpoint, Host ID, target and protocol before saving the link. Bind the link to the authenticated peer identity. Reject self-links, identity changes, unsupported delegation and unverified endpoint changes. A copied profile requires reinitialization. An owner reset retires grants and links. See Orca's [instance identity][orca-instance] and [environment subscriptions][orca-env].
3. **Expose.** The owner on A selects which Pairings may use B and at what scope. Keep this permission separate from a terminal grant on A. B issues a distinct delegated grant within the approved link policy. Keep short-lived peer session credentials in memory. On reconnect, prove the same peer and source Pairing and resolve the existing delegation without extending its lifetime. Merely registering B adds no access for existing or future phones. Repeat for C. A browser never supplies a peer URL or an arbitrary forwarding destination.

The current [browser directory][fleet-workbench] saves links in origin-local storage. Keep those as optional shortcuts for direct access. Registration is explicit. Never promote a bookmark to a trusted peer. The unified selector loads its authorized targets from A, so the browser needs no B or C credentials, cross-origin storage or polling.

### Request and session routing

- **Discover.** Return only authorized Host and target descriptors with label, current reachability and supported operations. Bound parallel list requests and apply a timeout per peer. Show partial results and mark stale or offline targets. Show unavailable targets separately from confirmed empty inventories. Do not open PTYs or acquire writers while listing.
- **Select.** Include `executionHostId` and `targetId` on every new routed operation, including lists, subscriptions and receipt lookups. Derive the paired peer and Device from the authenticated connection. A resolves the destination against its registry. Existing direct-only clients remain local to their paired target. Reject missing, stale or unknown routed targets without any local fallback.
- **Execute.** For A, use the existing local Gateway → Runtime path. For B, A sends the allowlisted operation over an authenticated peer connection with B's delegated authority and the original request ID. B verifies the peer, source binding, grant revision and local target. Peer ingress can dispatch only to B's own Runtime. Reject forwarding a forwarded call, loops, arbitrary RPC and endpoint redirects.
- **Return.** B owns the result, idempotency receipts and PTY. A correlates replies with the initiating connection, grant, target and operation. Scope any output channel to the same route and controller generation. Enforce bounded buffers and cancellation. Drop frames from a previous route or expired grant. Slow readers cannot block other Hosts.
- **Switch.** Key tabs, drafts and activity by Host, target, grant and resource ID. Include the Daemon epoch for live terminals. Detach the prior writer and cancel its view requests. Reattach explicitly on return. Never move a Run or reuse a handle across targets. A direct route to B and a route via A may describe the same Host. Keep their grants separate and never switch automatically.

For example, opening a shell on AWS sends a create for B through A. Only B's Runtime asks its Daemon to spawn. If the reply is lost, query the original request on B through the same authorized route. On reconnection use the exact terminal ID and epoch. A never reconstructs sessions from its own cache.

### Authorization at both ends

**A is a trusted intermediary.** A can see relayed input and output and exercise the authority B delegates to it. Anyone with an unrestricted shell on A has the privileges of its OS account, including access to that account’s peer credentials. B's owner chooses whether to trust A. Use direct pairing when that trust is unsuitable. The browser presents its token only to A. A never sends its local administrative identity to B. B accepts only the delegated identity for a relayed browser operation.

Effective access is the intersection of the phone's target-specific grant on A, B's approved peer policy and B's current delegation. Reuse the [method and field allowlist][fleet-actions] at both ends. Reject unsupported combinations. Admission at A alone cannot authorize execution at B.

| Operation via A | First release |
| --- | --- |
| Host, workspace and agent observation | Return only the allowed target's existing observations and session metadata. |
| Agent interaction | Forward only explicitly granted existing message, decision and attempt-stop operations with B's normal Run and attempt checks. Keep agent input on managed APIs. |
| Independent PTYs | Explicit terminal permission on both ends. List, create, query receipts, attach, read, input, resize, detach and stop the caller's own shells. |
| Administration | Keep pairing, link management, updates, credential changes, publication and other unlisted operations outside the forwarded API. Owner control stays local to the respective Host. |

### Who can see and control a terminal?

| Caller | Local shell | Shell created under grant G | Native agent pane |
| --- | --- | --- | --- |
| Local profile owner | Manage through Runtime | Inspect and explicitly stop through Runtime. No implicit writer takeover. | Existing native controls |
| Direct or delegated caller with terminal grant G on the exact target | Hidden | List, attach, use, detach and stop | Existing authorized agent operations only |
| Any other grant, including another route for the same phone | Hidden | Hidden | Existing authorized agent operations only |

These are API visibility rules. A [terminal grant][fleet-actions] permits commands with the host user's full OS privileges, including access outside a worktree. It remains separately granted and excluded from allow-all. Fleet cannot enforce application-level isolation against arbitrary shell commands by the same OS user. Keep publication, decision and approval checks independent.

### Transport, grant and PTY lifetime

For direct calls the [Gateway][fleet-server] validates origin, credential and fields. For relayed calls A performs those checks and B authenticates the peer and its delegation. Both gateways recheck access before returning protected output. B's Runtime validates the effective grant at execution. Only Fleet Remote mutates local grant records. Extend the existing Device registry with scoped delegation evidence. Share one read-only authorization check between Runtime and Daemon.

Runtime supplies `TerminalAccessBinding { scopeId, grantId, expiresAt }` only for remote shells. The opaque scope binds the Execution Host and target. The grant ID identifies the local direct or delegated grant on that Host. The Daemon receives no bearer token or URL and knows nothing about Pairing flows.

- Check fresh persisted evidence before spawn, on protected operations, at expiry and periodically while detached. The shared check returns the current deadline and grant revision or a denial. Never rely on the Gateway’s cached snapshot.
- Bind requests and controllers to the admitted revision and scope admission generation. Reject stale operations at execution and before returning output. Only explicit renewal may extend the deadline.

| Event | Access and execution |
| --- | --- |
| Phone offline or Gateway unavailable | Let the writer lease expire. Retain the PTY while the grant is valid. |
| Explicit renewal before expiry | Require the current credential and fresh host approval for the same Host, target, Device ID and permissions. A delegated extension also requires B’s approval. Atomically verify the expected grant revision, rotate the credential and advance expiry and revision. Fence old streams and attachments. Reattach to the existing shells after authentication with the new credential. |
| Re-pair or replace | Existing exchange issues a new Device ID. Warn about affected shells before confirmation. Retire the old grant and stop its shells. The new Pairing inherits no terminal rights from the old one. |
| Expiry, revocation, loss of terminal permission or invalid target | Deny further access and stop only the affected remote shells. A later grant cannot revive them. |

Today grants expire after 30 days and exchange replaces the ID. Add renewal as an explicit operation. Reconnect and routine traffic never extend a grant. Serialize renewal with expiry and revocation. A stale renewal must fail after revocation, even if the request was already in flight. On a lost reply, check the original request outcome before trying again. If the new credential is unavailable, require explicit host-assisted recovery. Never restore a superseded credential.

Commit revocation before closing streams and requesting scoped stop through Runtime. Fail closed if local evidence is missing or invalid. Define and test a maximum detection delay for detached sessions with both Runtime and Gateway down. Report denied access separately from confirmed child exit. Already admitted commands and independently detached descendants may outlive revocation. Deliberate removal of a served scope retires its grants. Temporary transport failure leaves them intact.

### Revocation across a partition

B stores the delegation and its expiry independently of A's connection. Its expiry must be no later than the approved expiry of either the source grant or the peer authorization. Transport loss expires the writer lease, while a valid grant keeps the shell alive. Renewal of a connection never renews a grant.

- Revoking or replacing a source Pairing, removing a link or withdrawing a permission immediately blocks the affected calls and output at A. Persist invalidation before disconnecting. Queue a scoped, idempotent revocation for B and retry across restarts. Retain enough control information to finish removal. Reconcile pending revocations before reopening the link.
- B can revoke the delegation or peer locally at any time. On receipt, local revocation or expiry, persist the denial before closing the affected streams and stopping bound shells. Reject stale renewal and delayed requests. Preserve unrelated grants, managed agents and local work.
- While B is unreachable, A reports remote cleanup pending. B cannot observe a new decision at A during a partition. Its local expiry and detached authorization check bound continued execution. Surface the expiry and distinguish grant invalidation from verified PTY exit. Never report a remote stop as complete without confirmation.

## 6. Shutdown, upgrades and recovery

| Event | Expected outcome |
| --- | --- |
| Close a view, background a phone, switch Host or lose network | Detach or expire the writer. Authorized shells and agents continue. |
| Runtime idle exit or restart | Disconnect the provider. The Daemon keeps PTYs running. Rebuild views from its inventory on demand. |
| Gateway crash, transport teardown or same-build replacement | Close connections. Retain authorized PTYs even past the legacy five-minute timeout. |
| A becomes unreachable | The phone loses the route via A. B and C keep authorized work running. Resume through A after reconnect. No automatic direct failover. |
| A loses B | Only B is unreachable on that route. Keep A and C usable. Never redirect B operations to another Host. |
| Explicit local `fleet remote stop` on A | Close A’s listeners and outbound links. Drain remote shells executing in the stopped scope on A only. Preserve local shells, native panes and Runs. This command never recursively stops B or C. |
| Explicit local `fleet remote stop` on B | B drains its own affected remote shells, including delegated shells. Other Hosts keep running. |
| Explicit stop of one shell | Terminate and reap only that session. Release its queues and writer. Record the observed exit. |
| Daemon process loss or machine reboot | Invalidate old handles. Report lost PTYs and unresolved side effects. Preserve durable work records and use existing agent recovery rules. |

Apply administrative stop at the Execution Host. Closing a transport alone preserves peer grants and PTYs. Persist a scope-specific admission fence before enumerating remote shells. Reject stale creates, account for in-flight launches, stop matching shells through Runtime and recheck before reporting completion. Provide the local owner with an on-demand Runtime cleanup path even when the Gateway control socket is absent. If Runtime is unavailable, leave admission closed and report outstanding cleanup. Reopening access requires explicit re-enable and a fresh admission generation.

### Component compatibility

| Change | Required action |
| --- | --- |
| Web assets | Refresh the view. Unsupported clients must refresh before new operations. Keep the PTYs. |
| Gateway restart or compatible update | Reauthenticate and reconnect. Preserve valid grants and PTYs. |
| Mixed Gateway versions | Negotiate peer identity, delegation, operation and terminal capabilities per link. Disable unsupported routes visibly. Never fall back to a broader credential or an implicit local target. |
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

Keep four delivery stages. Split the Remote stage into direct access and opt-in relay changes so single-Host users can upgrade independently. Reuse the existing Node PTY and screen stack. Keep Remote optional. No new dependency, orchestration database migration or local terminal UI is required.

| PR | Scope | Gate before enabling the path |
| --- | --- | --- |
| 1. Terminal Daemon | Private IPC, profile election, per-PTY lifecycle, quotas, snapshots and controller leases | Harness starts two real shells in one directory. Verify one Daemon, distinct children and screens, independent stop and bounded output under load. |
| 2. Runtime terminal provider | Typed operations, admission, discovery, lookup, reconciliation and maintenance inventory | With Remote disabled and no Run or agent login, let Runtime retire. Reattach to the same children. Verify compatible and incompatible builds and no duplicate launches. |
| 3a. Direct Remote | Grant renewal, scoped multi-shell UI and compatibility checks | With no peer configured, a phone can manage two shells on A. Survive phone sleep and Gateway restart. Revocation is scoped to the original grant. |
| 3b. Optional one-hop Relay | Owner-managed registry, target selector, delegated grants, request and response routing, scoped cleanup | Use the same page on A to view agent activity and switch terminals on A, B and C. Test partial failure, revocation during a partition and rejection of a second hop. |
| 4. Native pane migration | Replace per-pane hosts, PID-based ownership and maintenance protection for embedded agent PTYs | Require every native recovery and lock case below. Keep existing TUI behavior, full-screen attachment and structured providers unchanged. |

**Migration.** Drain legacy Gateway shells and per-pane hosts on their original paths before each cutover. Require client compatibility and one creator per path. Never adopt a live PTY in place, silently relaunch a provider or turn a legacy open into a takeover. Preserve Device records and native pane keys. Remove each old launch path after its cutover.

### Verification matrix

- **Daemon and Runtime** — extend `tests/terminal.test.ts` and `tests/runtime.test.ts`. Race startup, idle exit and maintenance from two builds. Drop create and input replies. Test expired receipts, incompatible peers, PID reuse and loss of the Daemon. Assert no duplicate launch, replay or guessed kill. Flood one PTY, stall a reader and fail a parser. Verify isolation of sibling input, screens, cwd, environment and limits.
- **Relay** — extend the Remote tests with three Gateways on distinct origins. Permit the browser to contact A only. Check distinct Device grants, a terminal-denied target, a stale registry entry, a mismatched Host ID, an unsupported peer, unlisted actions, a forged destination and a second hop. Assert that no browser credential reaches B, no peer credential reaches the browser and no denied operation executes on A.
- **Routing failures** — use identical terminal labels and colliding resource IDs on B and C. Delay frames from B across a switch. Lose a create reply and an input acknowledgement. Verify target-scoped lookup, no duplicate child or input, and no writer takeover. Break A → B, revoke at A, restart A and reconnect. Require pending cleanup until B confirms. Test expiry with the link still down, plus a local stop on A that leaves B and C running.
- **Remote** — extend `tests/remote.test.ts`, `tests/remote-host.test.ts`, `tests/remote-web.test.ts` and `tests/remote-tailscale.test.ts`. Test two tabs sharing a grant, a dropped detach, lease expiry, stale detach, input and resize. Keep a phone offline past five minutes. Verify a successful same-ID renewal retains both children and rejects the old credential. Race renewal with revocation. Test replacement, expiry and invalid targets with the Gateway and Runtime absent. Exercise explicit stop, compatible rollback and drain cancellation.
- **Native migration** — extend `tests/session.test.ts`, `tests/terminal.test.ts` and `tests/runtime.test.ts`. Exit one agent while a sibling keeps the Daemon alive. Drop its exit event, retry cleanup and deliver a stale exit after a new attempt. Kill Runtime between reserve, spawn and binding. Verify exactly one writer, correct checkout inspection and safe reconciliation. Simulate Daemon loss with a surviving child. Block duplicate resume, dispatch and exclusive updates until resolved. Verify a pure shell permits maintenance and a managed pane prevents it across Runtime restarts.
- **Compatibility** — keep `tests/conversations.test.ts` as regression coverage. Shell-only actions must leave an absent [orchestration database][fleet-store] absent, preserve existing schema versions and allow the first valid chat on both fresh and ordinary profiles. Keep [chat recovery][fleet-chat], Run ownership, review and publication checks unchanged.
- **End to end** — pair the phone only to A, expose B and C to that Device and open two shells on B alongside a managed agent. From A’s page switch to C, issue a command and return to B. Restart A’s Gateway and B’s Runtime. Verify both original B children, stop one and revoke B’s delegation. Confirm the remaining delegated shell exits while B’s agent, its local test shell and C’s shell continue.

Follow the project checks for each implementation change. This proposal makes no claims of measured performance or completed runtime tests. See the [current design][fleet-design] and [Remote guide][fleet-remote] for deployed behavior.

[fleet-remote]: https://github.com/gtchaos/coding-fleet/blob/118cb93249401ff0fd9079170b0cbb9e8ffa2649/docs/remote.md
[fleet-design]: https://github.com/gtchaos/coding-fleet/blob/118cb93249401ff0fd9079170b0cbb9e8ffa2649/docs/design.md
[fleet-agents]: https://github.com/gtchaos/coding-fleet/blob/118cb93249401ff0fd9079170b0cbb9e8ffa2649/AGENTS.md
[fleet-devices]: https://github.com/gtchaos/coding-fleet/blob/118cb93249401ff0fd9079170b0cbb9e8ffa2649/src/remote/devices.ts
[fleet-control]: https://github.com/gtchaos/coding-fleet/blob/118cb93249401ff0fd9079170b0cbb9e8ffa2649/src/remote/control.ts
[fleet-server]: https://github.com/gtchaos/coding-fleet/blob/118cb93249401ff0fd9079170b0cbb9e8ffa2649/src/remote/server.ts
[fleet-actions]: https://github.com/gtchaos/coding-fleet/blob/118cb93249401ff0fd9079170b0cbb9e8ffa2649/src/remote/access.ts
[fleet-host]: https://github.com/gtchaos/coding-fleet/blob/118cb93249401ff0fd9079170b0cbb9e8ffa2649/src/remote/host.ts
[fleet-shell]: https://github.com/gtchaos/coding-fleet/blob/118cb93249401ff0fd9079170b0cbb9e8ffa2649/src/remote/terminal.ts
[fleet-pane]: https://github.com/gtchaos/coding-fleet/blob/118cb93249401ff0fd9079170b0cbb9e8ffa2649/src/terminal/host.ts
[fleet-pty]: https://github.com/gtchaos/coding-fleet/blob/118cb93249401ff0fd9079170b0cbb9e8ffa2649/src/terminal/pty.ts
[fleet-observe]: https://github.com/gtchaos/coding-fleet/blob/118cb93249401ff0fd9079170b0cbb9e8ffa2649/src/runtime/rpc/methods/runs/observe.ts
[fleet-remote-rpc]: https://github.com/gtchaos/coding-fleet/blob/118cb93249401ff0fd9079170b0cbb9e8ffa2649/src/runtime/rpc/methods/runs/remote.ts
[fleet-session]: https://github.com/gtchaos/coding-fleet/blob/118cb93249401ff0fd9079170b0cbb9e8ffa2649/src/runtime/rpc/methods/sessions.ts
[orca-host]: https://github.com/stablyai/orca/blob/0275bf093949365dfa05d8dc9b1b5304495b83ec/src/shared/execution-host/execution-host.ts
[orca-registry]: https://github.com/stablyai/orca/blob/0275bf093949365dfa05d8dc9b1b5304495b83ec/src/shared/execution-host/execution-host-registry-entry.ts
[orca-mobile-host]: https://github.com/stablyai/orca/blob/0275bf093949365dfa05d8dc9b1b5304495b83ec/mobile/src/host-catalog/host-profile.ts
[orca-mobile-store]: https://github.com/stablyai/orca/blob/0275bf093949365dfa05d8dc9b1b5304495b83ec/mobile/src/host-catalog/host-store.ts
[orca-instance]: https://github.com/stablyai/orca/blob/0275bf093949365dfa05d8dc9b1b5304495b83ec/src/main/runtime/host-instance-identity.ts
[orca-env]: https://github.com/stablyai/orca/blob/0275bf093949365dfa05d8dc9b1b5304495b83ec/src/main/runtime/environments/saved-runtime-environments.ts
[orca-session]: https://github.com/stablyai/orca/blob/0275bf093949365dfa05d8dc9b1b5304495b83ec/src/main/runtime/agent-session/records/agent-session-record-store.ts
[orca-lease]: https://github.com/stablyai/orca/blob/0275bf093949365dfa05d8dc9b1b5304495b83ec/src/main/runtime/agent-session/records/agent-session-record-leases.ts
[orca-replay]: https://github.com/stablyai/orca/blob/0275bf093949365dfa05d8dc9b1b5304495b83ec/src/main/runtime/rpc/methods/terminal/terminal-subscribe-binary-resume.ts
[orca-input]: https://github.com/stablyai/orca/blob/0275bf093949365dfa05d8dc9b1b5304495b83ec/src/main/runtime/rpc/methods/terminal/terminal-input-sequence-ledger.ts
[omt-holder]: https://github.com/oh-my-term/oh-my-term/blob/a67f709b2cb5bd56edbc48167f4b7812dc5b9aa0/docs/guides/omtc-holder.md
[omt-pool]: https://github.com/oh-my-term/oh-my-term/blob/a67f709b2cb5bd56edbc48167f4b7812dc5b9aa0/crates/omtn-desktop/src/device_pool.rs
[fleet-workbench]: https://github.com/gtchaos/coding-fleet/blob/118cb93249401ff0fd9079170b0cbb9e8ffa2649/src/remote/web/workbench.js
[fleet-maintenance]: https://github.com/gtchaos/coding-fleet/blob/118cb93249401ff0fd9079170b0cbb9e8ffa2649/src/remote/maintenance.ts
[fleet-supervisor]: https://github.com/gtchaos/coding-fleet/blob/118cb93249401ff0fd9079170b0cbb9e8ffa2649/src/remote/supervisor.ts
[fleet-jobs]: https://github.com/gtchaos/coding-fleet/blob/118cb93249401ff0fd9079170b0cbb9e8ffa2649/src/runtime/rpc/methods/jobs.ts
[fleet-router]: https://github.com/gtchaos/coding-fleet/blob/118cb93249401ff0fd9079170b0cbb9e8ffa2649/src/runtime/rpc/methods/routing.ts
[fleet-rpc]: https://github.com/gtchaos/coding-fleet/blob/118cb93249401ff0fd9079170b0cbb9e8ffa2649/src/runtime/rpc/protocol.ts
[fleet-runtime]: https://github.com/gtchaos/coding-fleet/blob/118cb93249401ff0fd9079170b0cbb9e8ffa2649/src/runtime/server.ts
[fleet-endpoint]: https://github.com/gtchaos/coding-fleet/blob/118cb93249401ff0fd9079170b0cbb9e8ffa2649/src/runtime/rpc/endpoint.ts
[fleet-start]: https://github.com/gtchaos/coding-fleet/blob/118cb93249401ff0fd9079170b0cbb9e8ffa2649/src/runtime/jobs/scheduler.ts
[fleet-store]: https://github.com/gtchaos/coding-fleet/blob/118cb93249401ff0fd9079170b0cbb9e8ffa2649/src/store/db/orchestration-connection.ts
[fleet-glossary]: https://github.com/gtchaos/coding-fleet/blob/118cb93249401ff0fd9079170b0cbb9e8ffa2649/docs/glossary.md
[orca-pty]: https://github.com/stablyai/orca/blob/0275bf093949365dfa05d8dc9b1b5304495b83ec/src/main/runtime/terminal/lifecycle/pty-registry-part.ts
[orca-launch]: https://github.com/stablyai/orca/blob/0275bf093949365dfa05d8dc9b1b5304495b83ec/src/main/runtime/rpc/methods/terminal/terminal-lifecycle-methods.ts
[orca-list]: https://github.com/stablyai/orca/blob/0275bf093949365dfa05d8dc9b1b5304495b83ec/src/main/runtime/rpc/methods/terminal/terminal-query-methods.ts
[orca-daemon]: https://github.com/stablyai/orca/blob/0275bf093949365dfa05d8dc9b1b5304495b83ec/src/main/daemon/terminal-host/terminal-host.ts
[orca-supervision]: https://github.com/stablyai/orca/blob/0275bf093949365dfa05d8dc9b1b5304495b83ec/src/main/orcad/daemon/orcad-daemon-supervision.ts
[fleet-hold]: https://github.com/gtchaos/coding-fleet/blob/118cb93249401ff0fd9079170b0cbb9e8ffa2649/src/runtime/jobs/hold.ts
[orca-create-attach]: https://github.com/stablyai/orca/blob/0275bf093949365dfa05d8dc9b1b5304495b83ec/src/main/daemon/terminal-host/terminal-host-session-create.ts
[orca-attachments]: https://github.com/stablyai/orca/blob/0275bf093949365dfa05d8dc9b1b5304495b83ec/src/main/daemon/server/daemon-session-attachments.ts
[orca-live]: https://github.com/stablyai/orca/blob/0275bf093949365dfa05d8dc9b1b5304495b83ec/src/main/daemon/sessions/session.ts
[fleet-attach]: https://github.com/gtchaos/coding-fleet/blob/118cb93249401ff0fd9079170b0cbb9e8ffa2649/src/orchestration/attach.ts
[fleet-writers]: https://github.com/gtchaos/coding-fleet/blob/118cb93249401ff0fd9079170b0cbb9e8ffa2649/src/orchestration/session.ts
[fleet-alive]: https://github.com/gtchaos/coding-fleet/blob/118cb93249401ff0fd9079170b0cbb9e8ffa2649/src/agents/agents.ts
[fleet-panes]: https://github.com/gtchaos/coding-fleet/blob/118cb93249401ff0fd9079170b0cbb9e8ffa2649/src/tui/panes.ts
[fleet-lock]: https://github.com/gtchaos/coding-fleet/blob/118cb93249401ff0fd9079170b0cbb9e8ffa2649/src/runtime/agent-access.ts
[fleet-updater]: https://github.com/gtchaos/coding-fleet/blob/118cb93249401ff0fd9079170b0cbb9e8ffa2649/src/remote/agents.ts
[fleet-stdio]: https://github.com/gtchaos/coding-fleet/blob/118cb93249401ff0fd9079170b0cbb9e8ffa2649/src/runtime/rpc/session.ts
[fleet-env]: https://github.com/gtchaos/coding-fleet/blob/118cb93249401ff0fd9079170b0cbb9e8ffa2649/src/agents/stream.ts
[fleet-chat]: https://github.com/gtchaos/coding-fleet/blob/118cb93249401ff0fd9079170b0cbb9e8ffa2649/src/orchestration/chat.ts
[orca-relay]: https://github.com/stablyai/orca/blob/0275bf093949365dfa05d8dc9b1b5304495b83ec/src/main/runtime/mobile-desktop-relay/mobile-desktop-relay.ts
[orca-delegate]: https://github.com/stablyai/orca/blob/0275bf093949365dfa05d8dc9b1b5304495b83ec/src/main/runtime/mobile-desktop-relay/delegated-phone-grants.ts
[orca-binary]: https://github.com/stablyai/orca/blob/0275bf093949365dfa05d8dc9b1b5304495b83ec/src/main/runtime/mobile-desktop-relay/relayed-binary-lanes.ts
[orca-route]: https://github.com/stablyai/orca/blob/0275bf093949365dfa05d8dc9b1b5304495b83ec/mobile/src/worktree/execution-hosts/execution-host-scoped-rpc-client.ts
[orca-workspace]: https://github.com/stablyai/orca/blob/0275bf093949365dfa05d8dc9b1b5304495b83ec/mobile/src/worktree/execution-hosts/use-workspace-client.ts
[orca-web]: https://github.com/stablyai/orca/blob/0275bf093949365dfa05d8dc9b1b5304495b83ec/src/renderer/src/web/preload-api/runtime/web-runtime-environments-api.ts
[orca-multi]: https://github.com/stablyai/orca/blob/0275bf093949365dfa05d8dc9b1b5304495b83ec/mobile/src/transport/connection/use-all-host-clients.ts
[orca-dedup]: https://github.com/stablyai/orca/blob/0275bf093949365dfa05d8dc9b1b5304495b83ec/mobile/src/worktree/execution-hosts/server-workspaces.ts
