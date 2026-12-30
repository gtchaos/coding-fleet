# RFC — Fleet Server, direct multi-host access and shared PTYs

**Proposed · 2026-12-30 · Design only**

## 1. Decision

**Fleet Client manages direct connections to Hosts. Each Fleet Server serves its own machine. Tailscale provides network connectivity.**

**Fleet Server** is the per-Host gateway previously called Fleet Remote. It serves **Fleet Web**, the browser UI. **Fleet Client** is the shared client code running on the user's device, first inside Fleet Web and later in the iOS or Android app. The rename adds no process or public SDK.

**Make one Host reliable first.** Pair the phone directly with a development machine. Open a shell alongside a running agent. After sleep, a network change or a Server restart, the user should return to the same live shell without pairing again while the grant is valid.

Multi-host support repeats that workflow in one trusted page. Pair with each additional machine separately. Switching from AWS to the office machine and back changes the selected connection without reloading the page.

The phone must reach Fleet Server on every selected Host. Tailscale chooses the network path. Hosts need no connections to one another.

**PTY management belongs to Fleet core.** Runtime starts one detached Terminal Daemon per user profile on demand. Each managed shell or embedded agent has a separate PTY and child. Closing a view releases its input control. The Daemon can keep eligible sessions alive across Server and Runtime restarts. Runtime can manage independent shells with Fleet Server disabled, without a Run or agent login.

**Local interaction stays unchanged.** Ghostty and iTerm2 own ordinary local terminals. Fleet keeps its existing native agent panes. Only Fleet Web adds a multi-shell interface. No new local terminal picker, tabs, splits or shell-management commands.

### Start and manage Fleet Server

| Command | Purpose |
| --- | --- |
| `fleet serve --help` | Show usage, all five subcommands and examples. Bare `fleet serve` prints the same help. |
| `fleet serve start` | Start Fleet Server in the workspace with a loopback listener. |
| `fleet serve start --tailscale` | Start the same Server with private HTTPS and QR pairing for phone access. Terminal access still requires an explicit grant. |
| `fleet serve pair` | Issue a single-use pairing code. Add `--qr` for a configured HTTPS origin. |
| `fleet serve devices` | List paired Devices on this Host. |
| `fleet serve revoke DEVICE_ID` | Revoke one Device on this Host. |
| `fleet serve stop` | Close access and drain this Server's remote shells under §6. |

Only `fleet serve start` starts Fleet Server. Help exits successfully without contacting the Server, opening a listener or changing state. Reject unknown subcommands and misplaced flags before dispatch. In particular, `--tailscale` requires `start`. Bare `fleet` still opens the interactive TUI and `fleet stop TASK` targets a managed attempt.

**Breaking change to command names only (P2).** Remove the entire `fleet remote` command group in one release. Reject old invocations as unknown commands. No aliases, automatic translation or deprecation window. Update the [command definitions][fleet-cli], help, generated commands, managed startup, documentation and tests together. Apply the [user-only checks][fleet-cli-main] to all five subcommands and reuse the [local control path][fleet-control]. The rename leaves configuration, stored grants and session recovery rules intact.

## 2. Architecture

### One page, independent connections

```mermaid
flowchart TD
  Web["Phone · Fleet Web loaded from Mac A"] --> Catalog["Fleet Client · saved Hosts and connections"]
  Catalog --> CA["Connection to A"]
  Catalog --> CB["Connection to B"]
  Catalog --> CC["Connection to C"]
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
  Server["Fleet Server"] -->|Authorized calls| Runtime["Fleet Runtime"]
  Local["Local TUI and CLI"] -->|Private RPC| Runtime
  Runtime --> Work["Native Sessions and Runs"]
  Runtime -->|Independent shell| Provider["Runtime terminal provider"]
  Work -->|Embedded PTY| Provider
  Work --> Structured["Structured agent I/O"]
  Provider -->|Private IPC| Daemon["Terminal Daemon"]
  Daemon --> Shell["Independent shell PTYs"]
  Daemon --> Pane["Native agent PTYs"]
```

| Component | Responsibility |
| --- | --- |
| Fleet Web | Render Hosts, chats and terminal screens. Collect explicit user intent. Keep focus, selection, scroll positions and editable drafts local to the view and target. |
| Fleet Client | Manage saved Hosts and independent pairing, capabilities, subscriptions, receipts and reconnect state per target. Expose scoped operations and authorized snapshots to the UI. |
| Browser or future app | Supply transport, storage, time and lifecycle events to Fleet Client. Keep credentials out of view models. |
| Tailscale | Supply private reachability, DNS, HTTPS through Serve and network access policy. Fleet keeps application authorization. |
| Fleet Server | Serve Fleet Web, authenticate requests and enforce the local [Device grants][fleet-devices] and [action allowlist][fleet-actions]. Never dial another Host or spawn a PTY. |
| Fleet Runtime | Admit operations, validate workspace and attempt, own native reservations and reconcile state. Local TUI and CLI use private IPC per [project conventions][fleet-agents]. |
| Runtime terminal provider | Discover the Daemon, negotiate compatibility, translate typed operations and rebuild authorized views. This is an internal adapter. |
| Terminal Daemon | Own the sole live PTY inventory, children, screens, controller leases, limits and exit evidence. No network listener or orchestration. |

## 3. Implementation basis

Code observations are pinned to Fleet [118cb93](https://github.com/gtchaos/coding-fleet/commit/118cb93249401ff0fd9079170b0cbb9e8ffa2649), Orca [6b2f848](https://github.com/stablyai/orca/commit/6b2f8487a4abe1ab0917c89f2629e6ca45a3c691) and Oh My Term [1efdde4](https://github.com/oh-my-term/oh-my-term/commit/1efdde4e4b0a66b203c2b9cade8682a88e4c48cd). The mobile integration notes also reference Orca [51deb24][orca-bridge]. New Fleet behavior is proposed throughout.

| Reference | What Fleet adopts |
| --- | --- |
| Oh My Term [direct setup][omt-direct], [device selection][omt-devices] and [connection pool][omt-pool] | Select a device in the client and isolate callbacks by connection generation. Fleet uses browser HTTPS and Tailscale. |
| Oh My Term [holder][omt-holder] | Separate transport from live PTY ownership. Keep agent orchestration in Fleet Runtime. |
| Orca [mobile profiles][orca-mobile-host], [credential storage][orca-mobile-store] and [multiple clients][orca-multi] | Keep one client context per saved target. The multi-host browser design is Fleet's proposal. Orca's [browser API][orca-web] retains one directly paired server. |
| Orca [terminal creation][orca-launch], [listing][orca-list], [PTY registry][orca-pty] and [TerminalHost][orca-daemon] | Runtime presents authorized views from a shared persistent process. [Attach-only][orca-create-attach] never creates a missing PTY. [Runtime shutdown][orca-supervision] disconnects the provider. |
| Fleet [native panes][fleet-jobs] use a [detached host][fleet-pane] per pane. [Current actions][fleet-host] own [one shell per Device][fleet-shell] with a five-minute timeout. | Reuse the [PTY binding][fleet-pty] and screen parser. Move independent shells first and migrate native panes after ownership checks pass. |

### Reuse Fleet Web

Extract the shared behavior incrementally in `src/remote/web`. Keep the current JavaScript assets and loading path. In the browser, use one client per page and route existing fetch, storage and visibility hooks through it. Define the client contract with TypeScript types or checked JSDoc as behavior moves. Keep the DOM, browser globals and native frameworks outside the shared logic. No package split, new UI framework or transport change is required.

| Existing code | Keep in the Web UI | Move behind Fleet Client |
| --- | --- | --- |
| [app.js][fleet-app] | Pairing form, navigation, conversation rendering and reading position | Pairing exchange, event stream, reconnect backoff, history requests, actions and receipt lookup |
| [inbox.js][fleet-inbox] | Draft editing, send consent and delivery indicators | Scope pending requests to the original grant, reuse the existing claim and withdrawal checks and reconcile uncertain delivery |
| [workbench.js][fleet-workbench] | Host picker, shell screen, shortcut keys and stop confirmation | Resolve saved targets, manage terminal attachments, polling, input sequencing and lease renewal per §4 |

Keep the [Server routes][fleet-server] for `/pair`, `/events`, `/history/…` and `/actions/…`. Extend the terminal action for §4. Reuse streamed events for Run updates and bounded reads for PTY screens. Introduce no second mobile API.

### Runtime integration

1. Add typed workspace terminal operations to the [RPC contract][fleet-rpc] and [router][fleet-router] before Run selection. Preserve the internal native `terminal` request and [interactive attach checks][fleet-attach]. A standalone shell never triggers agent discovery, a Run lock, dispatch, provider resume or a leader wake-up. Reject agent-role callers for user shells.
2. Preserve [Runtime][fleet-runtime] idle checks and existing job holds. The [scheduler][fleet-start] takes a [hold][fleet-hold] until child exit. For Daemon startup release it on verified readiness, failure or bounded handoff to recovery. A PTY alone never pins Runtime. Standalone shells skip agent access acquisition.
3. Share one handler for local and remote shell operations. Trust the existing same-user local boundary. Derive remote identity from the local Server and repeat admission at execution as in [remote Run admission][fleet-remote-rpc]. A browser can select an authorized workspace and send terminal input. Reject caller-supplied launch commands, arbitrary paths, environment, socket addresses, native handles and claims of local authority.
4. Supply per-launch argv, cwd, dimensions and environment. Recheck checkout identity and native role, attempt and reservation at launch. Never mutate process-wide state. The current [cleanEnv][fleet-env] strips turn markers only. Build shell environments from explicit host policy to avoid inheriting another session’s credentials or hooks.

## 4. Terminal contract and recovery

### Discovery and startup

The [Runtime endpoint][fleet-endpoint] is build-specific. All compatible builds, workspaces and origins for one OS user and profile must find the same Daemon. Use one owner-only local endpoint independent of the build. Verify endpoint ownership, peer identity, profile, IPC compatibility and Daemon instance ID (epoch).

- Only an admitted create can start a Daemon. Serialize startup, idle exit and maintenance with a profile election lock. Recheck after election and join concurrent startups. Require proof of exit before replacing an owner. An incompatible or unverifiable endpoint blocks creation.
- A listening socket proves transport readiness only. Confirm child spawn and screen initialization with valid dimensions before acknowledging an independent shell. Bound startup and count unresolved launches until reconciled.
- List, diagnostics, reconnect and stop never spawn a replacement. Distinguish an empty inventory from an unavailable Daemon. Permit idle exit after all pending, live and unresolved work settles and the receipt window closes.

Each PTY gets a new opaque ID. The Daemon binds its kind, verified directory identity, launch provenance and any remote grant. Keep bounded receipts in memory. Runtime rebuilds filtered views from verified inventory. Keep native ownership evidence in existing records (§7). No second session database, per-shell reservation files or persistent transcript. Exclude input, screens, tokens and environment from logs.

A fatal Daemon failure can affect all PTYs in the profile. Isolate parser errors, limit per-session queues and history, and schedule output fairly so one noisy PTY cannot starve another.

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

### Fleet Client contract

The UI selects a saved target and requests a view bound to it. All calls and subscriptions on that view retain the verified Host, workspace and Device grant. Never resolve a pending action against the currently selected tab. The client keeps credential references, cursors and attachment handles private. The UI receives display data, allowed actions, outcomes and a way to unsubscribe.

- **Agent work.** Observe a Run, page history, send an addressed message or look up its receipt through existing Fleet Server operations. Preserve explicit offline chat consent and request IDs. Only drain an unsent message under its original verified grant. Check uncertain sends by receipt. Runtime delivers messages, enforces session ownership and recovers agent work.
- **Terminal work.** List shells, create explicitly or attach to an exact terminal. Keep the writer handle per view. Never send keys through the chat outbox. Closing a view cancels its reads and attempts detach. Require explicit confirmation for a user-initiated stop.
- **Recovery.** Coalesce foreground and network signals into one reconnect attempt per affected connection. Invalidate superseded callbacks, recheck identity and access, then resubscribe or reattach under §4. Report busy, lost, unsupported and unknown outcomes to the UI. Never start a replacement session on reconnect.

### Pair one machine at a time

1. **Reachability.** Run `fleet serve start --tailscale` on each machine. Reuse Fleet's [Tailscale integration][fleet-tailscale] and [local control path][fleet-control]. Allow the phone to reach each machine's private HTTPS endpoint through the tailnet using [private Serve](https://tailscale.com/docs/features/tailscale-serve). Keep loopback binding and the existing rejection of public Funnel. Single-host deployments retain their existing transport options.
2. **One trusted page.** Open A's private HTTPS page. Opt into multi-host mode in Fleet Web. On B and C the owner explicitly allows the exact page origin of A. Keep same-origin access as the default. This setting authorizes browser requests from that origin only. It grants no Device permissions.
3. **Add and pair.** In A's page, enter B's canonical HTTPS origin and a local alias. Use a pairing code issued by B and exchange it directly with B. Repeat for C. Each Host grants its own permissions. Never reuse A's token, invitation or approval on B.
4. **Verify.** Read an authenticated descriptor containing stable Host ID, workspace scope and supported features, including for observe-only clients. Bind the saved entry to that identity and check it before enabling actions. Require the expected Host and workspace on target-aware requests. Reject changes of origin, Host ID or scope until confirmed and paired afresh. Never send an old token to an edited address. See Orca's [instance identity][orca-instance].

Keep the existing Device pairing scope per Host, origin and workspace. Reconnecting reuses a valid pairing. Adding a different origin requires its own pairing.

### Browser state and request isolation

Replace the [origin bookmark links][fleet-workbench] and [single global credential][fleet-app] with a saved list in browser storage for that page origin and one client context per target. Keep a separate credential record for each exact origin and verified scope. Migrate the existing same-origin credential only to its original target. Bind legacy drafts and pending sends only to a verified matching Device and workspace. If ambiguous, keep text for manual recovery and disable automatic sending. Import older bookmarks as unpaired entries.

- **List.** Fetch authorized Agent and Terminal summaries directly from each target with bounded concurrency and independent timeouts. Group results by Host. Show offline, unpaired or unsupported separately from an empty list. Subscribe to detailed output only for the selected view.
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

Run Fleet Client once in the app shell. Supply platform networking, protected credential storage and foreground signals there. A bundled WebView calls the same scoped operations through a narrow bridge. Bind calls to a trusted view and its target, validate arguments and reject stale views, arbitrary URLs, raw RPC and token reads. Keep external pages off the bridge. On reload, remove the old subscriptions and attempt detach. Let the lease expire if detach fails. After app termination, recover from the Host with a valid grant. Assume no background connection survives.

Pair the app independently with each target. Never copy browser grants, impersonate a Web origin or relax browser checks. Specify and test native request authentication and revocation before enabling app access. App delivery and framework selection are outside P0–P4.

### PTY permissions and grant lifetime

| Caller | Local shell | Shell created under grant G | Native agent pane |
| --- | --- | --- | --- |
| Local profile owner | Manage through Runtime | Inspect and explicitly stop through Runtime. No implicit writer takeover. | Existing native controls |
| Device with terminal grant G for this target | Hidden | List, attach, use, detach and stop | Existing authorized agent operations only |
| Any other Device or target | Hidden | Hidden | Existing authorized agent operations only |

These are API visibility rules. A [terminal grant][fleet-actions] permits commands with the host user's full OS privileges, including access outside a worktree. It remains separately granted and excluded from allow-all. Fleet cannot enforce application-level isolation against arbitrary shell commands by the same OS user. Keep publication, decision and approval checks independent.

Fleet Server alone mutates the local grant registry. Runtime rechecks the caller and target at execution. Pass `TerminalAccessBinding { scopeId, grantId, expiresAt }` only for remote shells. The Daemon receives no URL or browser token. A shared read-only check uses fresh persisted evidence before spawn, on protected operations, at expiry and periodically while detached. Reject stale grant revisions and admission generations. Fail closed on missing evidence.

| Event | Result on that Host |
| --- | --- |
| Client or Server disconnects | Expire the writer lease and retain the PTY while authorized. |
| Explicit renewal before expiry | Require the current credential and owner approval for the same Device, origin, target and permissions. Rotate the credential and revision atomically. Fence old streams and reattach to the same shells. |
| Replacement, expiry, revocation or loss of terminal access | Reject further access and stop only affected remote shells. A replacement Device inherits no shells. |

Current grants expire after 30 days. Routine traffic never extends them. Serialize renewal with revocation and reject stale renewals. On uncertain rotation, check the outcome or recover with the owner. Never restore superseded credentials.

Persist revocation before closing streams and requesting scoped stop. Test a bounded detection interval even when Runtime and Server are down. Distinguish denied access from confirmed PTY exit. Already accepted commands and independently detached descendants may continue.

## 6. Shutdown and maintenance

| Event | Scope and outcome |
| --- | --- |
| Switch Host, close the page or lose the network | Release the view or let the writer lease expire. Keep authorized sessions running. |
| Server or Runtime restart | Reconnect to that Host and verify the surviving Daemon. Other Hosts continue independently. |
| Explicit `fleet serve stop` | Close admission and drain independent remote shells on the stopped local scope. Preserve local shells, native panes and Runs. |
| Daemon loss or reboot | Invalidate old handles. Report lost PTYs and uncertain outcomes. Preserve durable work records. |

For explicit stop, persist a scope-specific admission fence before counting shells. Reject stale creates, settle in-flight launches, stop matching shells through Runtime and recheck. Support local owner cleanup with the Server offline. Leave admission closed and report outstanding cleanup if Runtime is unavailable. Reopening requires explicit re-enable and a fresh generation.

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

Store `TerminalBinding { terminalId, daemonEpoch, attachmentId }` in the existing native attachment record. The stable `attachmentId` identifies the native reservation for this attempt. Rotating the viewer’s `controllerId` cannot release it. Keep Run, participant, provider Session, checkout and writer token checks. Standalone CLIs retain checkout and tool identity. Forks never acquire the original writer.

1. **Reserve.** After initial admission, obtain the Daemon epoch outside the Run lock. Under the existing Run guard, revalidate the attempt and checkout, acquire the [native writer claim][fleet-writers] and persist the pending reservation ID and epoch before spawn. Use that ID for idempotent native launch and lookup across Runtime restarts.
2. **Launch.** The Daemon checks the supplied binding and acquires shared agent access before spawn. Runtime records the child PID and start evidence from the launch result or reconciliation query. Commit the exact binding only if reservation and attempt still match. The pending claim blocks other writers throughout this gap, even if Runtime dies. The Daemon never edits Run or writer records.
3. **Reconcile.** Before reconnect, resume, dispatch, recovery or a competing claim, resolve migrated bindings by reservation and epoch. Consult pending launches, live inventory and exit receipts. Repair a pending binding only from a verified matching launch. Replace PID-only checks on every migrated path. Missing evidence, unavailable IPC or a surviving child after Daemon loss blocks automatic resume. Never kill a PID read from disk.
4. **Release.** On verified exit, Runtime compares the attempt, reservation ID, binding and writer token. Make cleanup idempotent, including retry after a missed event or partially completed release. Preserve the existing checkout inspection and wake rules. A late exit from an earlier attempt cannot clear its successor. Missing exit evidence requires explicit recovery. Keep checkouts and claims intact while ownership is unresolved.

### Agent maintenance lock

Reuse the cross-build [agent access lock][fleet-lock]. Runtime keeps the existing shared protection for structured agent work. The Daemon acquires shared access before the first Fleet-managed agent PTY starts and holds it until the last such pending or live child settles. Keep protection continuous during handoff and Runtime retirement. Release on confirmed launch failure or exit. An idle Daemon or ordinary shell needs no agent lock. Detaching all views leaves a live agent protected.

Daemon death can release the process lock while a child survives. Under exclusive access, check unresolved launches and native claims again before updating or switching accounts. Keep the lock until completion. For managed panes without a Run, retain pending and child evidence in writer storage by launch identity without reserving a provider Session. Block maintenance if ownership remains unresolved.

## 8. Delivery and acceptance

Ship P0–P2 as a complete single-host workflow. Start P3 only after the single-host checks below pass. P3 reuses the same connection, pairing and recovery code for each Host. It needs no new transport.

| Stage | Deliverable | Acceptance |
| --- | --- | --- |
| P0 | Terminal Daemon | One Daemon, two shells in the same directory, separate children and snapshots, isolated stop and bounded output. |
| P1 | Runtime terminal provider | With Fleet Server disabled and zero Runs, retire Runtime and reattach to both original shells. Verify startup election, admission and maintenance. |
| P2 | Single-host Fleet Client in Fleet Web | Preserve same-origin pairing, chat and drafts. Exercise multiple shells, authorized agent views, leases, reconnect, renewal and revocation without new trust settings. |
| P3 | Client-managed multi-host access | Pair one page independently to A, B and C over Tailscale. Switch targets in place. Block all inter-Host traffic and verify that the client still works. |
| P4 | Native pane migration | Pass the ownership and maintenance-lock tests before migrating embedded PTYs. Preserve current TUI and structured provider behavior. |

**Migration.** Drain legacy Server shells and per-pane hosts on their original paths before each cutover. Require client compatibility and one creator per path. Never adopt a live PTY in place, silently relaunch a provider or turn a legacy open into a takeover. Preserve Device records and native pane keys. Remove each old launch path after its cutover.

### Single-host checks required before P3

Pair once. Run two shells with distinct working directories and environment markers alongside an active agent. On a real phone, background the browser beyond five minutes, switch between Wi-Fi and cellular with Tailscale enabled, then restart the Server and Runtime separately. Keep the Daemon running and the grant valid.

- After each interruption verify the original PTY handles, child processes, shell state and current screen. No fresh pairing, extra shell, agent restart or manual SSH login.
- Drop a create response and an input acknowledgement. Verify one child and at most one command execution. Show an unknown outcome when it cannot be confirmed. Never replay input to guess.
- Repeat with an expired grant or dead Daemon. Report the actual state and require explicit recovery. Never substitute a fresh shell.

### Additional verification

- **Server CLI (P2)** — compare `fleet serve` and `fleet serve --help` with the Server offline. Expect identical help, exit code zero and no side effects. Test `start` locally, with `--tailscale` and under managed restart. Exercise `pair`, `devices`, `revoke` and `stop`. Verify user-only checks. Reject unknown subcommands, startup flags without `start` and retired commands with a nonzero exit before changing state. Check generated commands and pairing hints. Verify bare `fleet` still opens the TUI interactively and `fleet stop TASK` targets an attempt.
- **Fleet Client (P2)** — exercise the same logic without a DOM using a fake transport, clock, store and lifecycle events. Run the [Web regression tests][fleet-web-tests] against the browser wiring. Race foreground signals with a stale stream. Verify one active subscription, no duplicate chat submission, no replayed keys and no stop on view disposal.
- **Future app acceptance** — repeat the single-host checks with WebView reload and app termination. Reject calls from an old view or another origin. Verify that the page receives no token, only one reconnect loop runs per target and the original PTY survives.
- **Daemon and Runtime** — extend `tests/terminal.test.ts` and `tests/runtime.test.ts`. Race startup, idle exit and maintenance from two builds. Drop create and input replies. Test expired receipts, incompatible peers, PID reuse and loss of the Daemon. Assert no duplicate launch, replay or guessed kill. Flood one PTY, stall a reader and fail a parser. Verify isolation of sibling input, screens, cwd, environment and limits.
- **Fleet Server** — extend `tests/remote.test.ts`, `tests/remote-host.test.ts`, `tests/remote-web.test.ts` and `tests/remote-tailscale.test.ts`. Test two tabs sharing a grant, a dropped detach, lease expiry, stale detach, input and resize. Keep a phone offline past five minutes. Verify a successful same-ID renewal retains both children and rejects the old credential. Race renewal with revocation. Test replacement, expiry and invalid targets with the Server and Runtime absent. Exercise explicit stop, compatible rollback and drain cancellation.
- **Native migration** — extend `tests/session.test.ts`, `tests/terminal.test.ts` and `tests/runtime.test.ts`. Exit one agent while a sibling keeps the Daemon alive. Drop its exit event, retry cleanup and deliver a stale exit after a new attempt. Kill Runtime between reserve, spawn and binding. Verify exactly one writer, correct checkout inspection and safe reconciliation. Simulate Daemon loss with a surviving child. Block duplicate resume, dispatch and exclusive updates until resolved. Verify a pure shell permits maintenance and a managed pane prevents it across Runtime restarts.
- **Compatibility** — keep `tests/conversations.test.ts` as regression coverage. Shell-only actions must leave an absent [orchestration database][fleet-store] absent, preserve existing schema versions and allow the first valid chat on both fresh and ordinary profiles. Keep [chat recovery][fleet-chat], Run ownership, review and publication checks unchanged.
- **Multi-host browser** — use three distinct HTTPS origins. Test allowed and denied preflight, actual requests, pairing, event streams and credential expiry. Reject an untrusted page, wrong Host header, changed identity and redirect. Verify one tab sends each token only to its intended origin. Check an existing single-host profile and unpaired bookmark migration. With colliding Run and Device IDs, verify an offline draft from B never drains on C.
- **End to end** — load the page on A. With no A-to-B, A-to-C or B-to-C connectivity, create two shells on B alongside an agent. Switch to C with a colliding terminal label and delay B’s response. Verify input, output and drafts remain scoped. Disconnect B, keep using C, reconnect B and verify the original children. Revoke B and confirm A and C are unaffected. Take A offline and exercise C from the loaded page. Check reload behavior separately.

Follow the project checks for each implementation change. This proposal makes no claims of measured performance or completed runtime tests. See the [current design][fleet-design] and [current CLI guide][fleet-remote] for deployed behavior.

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
[orca-mobile-host]: https://github.com/stablyai/orca/blob/6b2f8487a4abe1ab0917c89f2629e6ca45a3c691/mobile/src/host-catalog/host-profile.ts
[orca-mobile-store]: https://github.com/stablyai/orca/blob/6b2f8487a4abe1ab0917c89f2629e6ca45a3c691/mobile/src/host-catalog/host-store.ts
[orca-instance]: https://github.com/stablyai/orca/blob/6b2f8487a4abe1ab0917c89f2629e6ca45a3c691/src/main/runtime/host-instance-identity.ts
[orca-session]: https://github.com/stablyai/orca/blob/6b2f8487a4abe1ab0917c89f2629e6ca45a3c691/src/main/runtime/agent-session/records/agent-session-record-store.ts
[orca-lease]: https://github.com/stablyai/orca/blob/6b2f8487a4abe1ab0917c89f2629e6ca45a3c691/src/main/runtime/agent-session/records/agent-session-record-leases.ts
[orca-replay]: https://github.com/stablyai/orca/blob/6b2f8487a4abe1ab0917c89f2629e6ca45a3c691/src/main/runtime/rpc/methods/terminal/terminal-subscribe-binary-resume.ts
[orca-input]: https://github.com/stablyai/orca/blob/6b2f8487a4abe1ab0917c89f2629e6ca45a3c691/src/main/runtime/rpc/methods/terminal/terminal-input-sequence-ledger.ts
[omt-holder]: https://github.com/oh-my-term/oh-my-term/blob/1efdde4e4b0a66b203c2b9cade8682a88e4c48cd/docs/guides/omtc-holder.md
[omt-pool]: https://github.com/oh-my-term/oh-my-term/blob/1efdde4e4b0a66b203c2b9cade8682a88e4c48cd/crates/omtn-desktop/src/device_pool.rs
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
[orca-pty]: https://github.com/stablyai/orca/blob/6b2f8487a4abe1ab0917c89f2629e6ca45a3c691/src/main/runtime/terminal/lifecycle/pty-registry-part.ts
[orca-launch]: https://github.com/stablyai/orca/blob/6b2f8487a4abe1ab0917c89f2629e6ca45a3c691/src/main/runtime/rpc/methods/terminal/terminal-lifecycle-methods.ts
[orca-list]: https://github.com/stablyai/orca/blob/6b2f8487a4abe1ab0917c89f2629e6ca45a3c691/src/main/runtime/rpc/methods/terminal/terminal-query-methods.ts
[orca-daemon]: https://github.com/stablyai/orca/blob/6b2f8487a4abe1ab0917c89f2629e6ca45a3c691/src/main/daemon/terminal-host/terminal-host.ts
[orca-supervision]: https://github.com/stablyai/orca/blob/6b2f8487a4abe1ab0917c89f2629e6ca45a3c691/src/main/orcad/daemon/orcad-daemon-supervision.ts
[fleet-hold]: https://github.com/gtchaos/coding-fleet/blob/118cb93249401ff0fd9079170b0cbb9e8ffa2649/src/runtime/jobs/hold.ts
[orca-create-attach]: https://github.com/stablyai/orca/blob/6b2f8487a4abe1ab0917c89f2629e6ca45a3c691/src/main/daemon/terminal-host/terminal-host-session-create.ts
[orca-attachments]: https://github.com/stablyai/orca/blob/6b2f8487a4abe1ab0917c89f2629e6ca45a3c691/src/main/daemon/server/daemon-session-attachments.ts
[fleet-attach]: https://github.com/gtchaos/coding-fleet/blob/118cb93249401ff0fd9079170b0cbb9e8ffa2649/src/orchestration/attach.ts
[fleet-writers]: https://github.com/gtchaos/coding-fleet/blob/118cb93249401ff0fd9079170b0cbb9e8ffa2649/src/orchestration/session.ts
[fleet-alive]: https://github.com/gtchaos/coding-fleet/blob/118cb93249401ff0fd9079170b0cbb9e8ffa2649/src/agents/agents.ts
[fleet-panes]: https://github.com/gtchaos/coding-fleet/blob/118cb93249401ff0fd9079170b0cbb9e8ffa2649/src/tui/panes.ts
[fleet-lock]: https://github.com/gtchaos/coding-fleet/blob/118cb93249401ff0fd9079170b0cbb9e8ffa2649/src/runtime/agent-access.ts
[fleet-updater]: https://github.com/gtchaos/coding-fleet/blob/118cb93249401ff0fd9079170b0cbb9e8ffa2649/src/remote/agents.ts
[fleet-stdio]: https://github.com/gtchaos/coding-fleet/blob/118cb93249401ff0fd9079170b0cbb9e8ffa2649/src/runtime/rpc/session.ts
[fleet-env]: https://github.com/gtchaos/coding-fleet/blob/118cb93249401ff0fd9079170b0cbb9e8ffa2649/src/agents/stream.ts
[fleet-chat]: https://github.com/gtchaos/coding-fleet/blob/118cb93249401ff0fd9079170b0cbb9e8ffa2649/src/orchestration/chat.ts
[orca-web]: https://github.com/stablyai/orca/blob/6b2f8487a4abe1ab0917c89f2629e6ca45a3c691/src/renderer/src/web/preload-api/runtime/web-runtime-environments-api.ts
[orca-multi]: https://github.com/stablyai/orca/blob/6b2f8487a4abe1ab0917c89f2629e6ca45a3c691/mobile/src/transport/connection/use-all-host-clients.ts
[fleet-tailscale]: https://github.com/gtchaos/coding-fleet/blob/118cb93249401ff0fd9079170b0cbb9e8ffa2649/src/remote/tailscale.ts
[fleet-app]: https://github.com/gtchaos/coding-fleet/blob/118cb93249401ff0fd9079170b0cbb9e8ffa2649/src/remote/web/app.js
[omt-devices]: https://github.com/oh-my-term/oh-my-term/blob/1efdde4e4b0a66b203c2b9cade8682a88e4c48cd/web/src/js/sessions.js
[omt-direct]: https://github.com/oh-my-term/oh-my-term/blob/1efdde4e4b0a66b203c2b9cade8682a88e4c48cd/docs/deploy-omtc.md
[fleet-inbox]: https://github.com/gtchaos/coding-fleet/blob/118cb93249401ff0fd9079170b0cbb9e8ffa2649/src/remote/web/inbox.js
[fleet-web-tests]: https://github.com/gtchaos/coding-fleet/blob/118cb93249401ff0fd9079170b0cbb9e8ffa2649/tests/remote-web.test.ts
[orca-bridge]: https://github.com/stablyai/orca/blob/51deb24372eafd82921510cf9f7daebf14aa87af/mobile/src/transport/connection/client-context.web.tsx
[orca-keychain]: https://github.com/stablyai/orca/blob/51deb24372eafd82921510cf9f7daebf14aa87af/mobile/src/host-credentials/pairing-keychain.ts
[orca-mobile-build]: https://github.com/stablyai/orca/blob/51deb24372eafd82921510cf9f7daebf14aa87af/config/scripts/build/mobile-web-app/build-mobile-web-app-bundle.mjs
[fleet-cli]: https://github.com/gtchaos/coding-fleet/blob/4e3f04256c42469c586e093217b51d328aa3cec5/src/cli/help.ts
[fleet-cli-main]: https://github.com/gtchaos/coding-fleet/blob/4e3f04256c42469c586e093217b51d328aa3cec5/src/cli/main.ts
