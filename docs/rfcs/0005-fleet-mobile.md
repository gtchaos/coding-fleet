# RFC 0005 · Fleet Mobile

**Proposed** · [RFC index](README.md) · [Fleet Server](0004-fleet-server.md) · [Bots](0001-fleet-bots.md) · [Offline prototype](0005-mobile.html)

**First TestFlight goal.** Pair an iPhone with a Mac, open a workspace, send a photo to a chosen model, then lock the phone mid-reply. On return, see the saved answer or the one decision that needs attention. Switch to another computer and back without losing a draft or sending twice.

**Ready for M0.** [Fleet Web on main](https://github.com/gtchaos/coding-fleet/commit/1fb7582849686b235d1c1510d553e8dc9cdc8831) is the interaction reference. A native build still needs its own pairing contract, credential storage and foreground recovery. Complete M1 before enabling real writes. A Web pairing remains valid in its browser.

**Scope of the prototype.** The earlier study below illustrates template discovery and receipt recovery with fixtures. Follow the [current navigation and composer](#phone-interaction) for the app. A one-off template prepares an editable draft. Saving a Bot stores a reusable role. Neither starts an agent.

![Fleet Mobile study showing a Host-bound Bot form, searchable templates and a template preview in Chinese](0005-mobile.png)

**Try it locally.** Download [0005-mobile.html](0005-mobile.html) or open it from a checkout in a browser. The Chinese study uses fictional Hosts and in-memory fixtures. It makes no network requests. Refresh to reset.

- **Save a Bot.** Choose 使用模板 → PR 评审, inspect the example, apply it, edit the role and choose 创建. The empty Home shows that nothing was sent. Send the first message separately.
- **Use once.** Close the initial form with 取消, then choose 首页 → 使用模板, add a PR number and send. Inspect the simulated receipt, change Hosts and return. This path creates no Bot.

The study demonstrates the proposed interaction. It cannot test TLS, pairing, device storage, delivery, native keyboard handling or iOS suspension.

## Decisions for review

1. Build one TypeScript app with Expo, React Native and Expo Router. Deliver iPhone first and run Android builds and recovery tests from the first slice. Keep the CLI independent of mobile tooling.
2. Keep [RFC 0004's connection ownership](0004-fleet-server.md#future-ios-and-android-apps). Use native views for navigation, pairing, forms, recipient choice and the composer. Start with bundled, isolated Fleet Web views for rich reading surfaces where reuse saves work.
3. Keep the five-place [Web tab bar](../../src/web/client/navigation.js) and Fleet purple. Ship existing Device Bots, image-capable chats and workspace selection together. Leave the richer template gallery optional.
4. Use one independently paired client per verified Host and origin. A workspace opened under that pairing shares its credential and has its own target identity. The Host remains the authority for every action.

### Starting point

| Available in Web at [#368](https://github.com/gtchaos/coding-fleet/pull/368) | Work specific to Mobile |
| --- | --- |
| A browser pairs with its own origin. The [single-Host Web check](0004-fleet-server.md#implementation-status) passed. | Add multiple independently paired Hosts, protected credentials and app-specific admission. Test more than one physical Host. |
| Conversations, Device Bot profiles, first-message Home creation, images and [shared workspaces](../remote.md#add-workspaces-on-a-paired-phone). | Bind navigation, media selection, drafts and pending receipts to the original target. Recover after process death. |
| Activity, linked Runs, usage by agent, scheduled work, tasks and workspace shells. | Verify foreground refresh and physical keyboard behavior. Deliver the terminal separately. |

Use [the phone guide](../remote.md#pair-a-phone-with-tailscale) as the Web control. Bare pairing gives status only. A trusted Device with `chat,create` and no explicit Agent policy can select Auto in Self mode. This can grant full OS account access. Show that authority during pairing. A new app grant never inherits a browser's authority.

### Phone interaction

| Surface | Behavior to preserve |
| --- | --- |
| Navigation | Default to 动态 · Bots · 对话 · 活动 · 更多 when available. Pin Updates and More at the ends, allow reordering the middle three, highlight one active destination. Show the computer name and Settings on Updates. Keep usage, automations and tasks in More when unpinned. |
| Chats | Keep the selected workspace visible. Search in a single bottom field with Clear. Use one new-chat action. Opening or cancelling a sheet keeps the list position. Never flash a Server title during navigation. |
| Composer | Focus the draft immediately. Bottom left has attachment **＋**, model and mode. Bottom right has a round Send button. Keep the controls clear of the keyboard. Disable Send until the selected model, mode and inputs are valid. |
| Agent and mode | Read installed tools when the picker opens. Only load models for the selected agent. Preserve typed text and ignore late responses from other selections. Display Auto (YOLO) as one option. Changing a pinned route starts a new chat explicitly. |
| Photos | Enable **＋** by model capability and upload limits. Pi's **No tools** setting controls tool execution independently of image input. Preserve the chosen photo on a model change and explain how to resolve a mismatch. Never send text alone by silently dropping a photo. |
| Bot Home | Keep the Bot name and avatar during first send, refresh, foreground return and reconnect. Show a quiet reply indicator followed by the saved answer. Keep raw tool labels, intermediate text and role prefixes out of the timeline. Preserve permission requests, Stop and delivery warnings. Ordinary chats keep their live replies. |
| Workspace | From Chats, select an existing folder or repository or create a folder under the Host's configured directory. Switch only after verifying the returned target. Keep the previous draft and running work in place. Offer a return to the primary workspace if the folder disappears. |

Use the [Bot flow](#save-for-later) for templates and role details. Keep only one sheet open at a time. Test Back, keyboard dismissal and interrupted selection with a draft.

### What to borrow from Orca

| Observed design | Fleet adaptation |
| --- | --- |
| [Mobile dependencies][orca-package], [mobile Web entry][orca-web] and [native shell][orca-shell] | Share TypeScript contracts, interaction rules and selected presentation code. Avoid coupling the app to Electron or downloading UI code from a Host. |
| [Home destinations][orca-tabs] and [new Bot sheet][orca-form] | Keep Bots easy to reach. Name the target above the form. Separate choosing an agent from defining its purpose. Preserve an explicit selection while browsing templates. |
| [Search and categories][orca-list], [template detail][orca-detail] | Show an example answer, the first action and any required setup before applying a template. Back returns to the same search, category and scroll position. |
| [Host-specific agent choices][orca-agents] | Ask the selected Host for eligible choices. Keep the user's draft if it disconnects. Never silently pick an alternative machine or provider. |
| [Pairing credentials][orca-keychain], [connection client][orca-client] | One credential reference and connection context per target. Keep Fleet's HTTPS resources and SSE. There is no reason to introduce a second public RPC transport. |
| [Bot creation][orca-create] and [remembered writes][orca-write] | After a lost reply ask the Host for the original result. Reuse Fleet request IDs, receipt lookup and existing execution ownership. |

## Implementation boundaries

Expo development builds let both platforms test camera, keychain, networking and keyboard behavior early. Use a supported Expo SDK and its matching React / React Native versions, with a separate lockfile. Two independent SwiftUI and Compose clients would duplicate delivery and recovery logic. A whole-site WebView would still need native credential, routing and lifecycle work. Flutter would require maintaining a second language binding. Keep Swift and Kotlin available for measured platform gaps.

| Location | Owns | Must stay outside |
| --- | --- | --- |
| Proposed `mobile/app/` | Routes, sheets, safe areas, deep links, return state | Tokens, network calls, workspace paths |
| Proposed `mobile/src/features/` | Hosts, chats, activity, Bots and terminal views. Each consumes operations bound to one target | Agent execution, raw RPC, global current-host lookup during a write |
| Proposed `mobile/src/transport/` | Per-target client, HTTPS, SSE, cancellation, retry of reads, receipt recovery, credential injection | Browser cookies, shared bearer headers, alternate routing |
| Proposed `mobile/src/platform/` | SecureStore, camera, foreground signals, system sharing and optional notifications | Authorization or scheduling decisions |
| Proposed `mobile/src/views/` | Bundled reading surfaces and typed bridge messages | Remote scripts, general URL fetch, raw commands, token access |
| [Shared](../../src/shared) | Public shapes, pure connection, pairing and terminal rules. Add template data and draft generation here when used by two clients | Node, DOM, RN, secrets and private handles |
| [Server](../../src/server) and [Devices](../../src/devices) | Invitations, authentication, grant lifecycle, target checks, public actions | Cross-Host proxying, Bot execution and PTY ownership |
| [Runtime](../../src/runtime) and [Store](../../src/store) | Conversation delivery, single-writer native sessions, Run coordination, Bot bindings, terminal service, transactions and migrations | UI events, mobile navigation and platform secrets |

Web and Mobile independently call the public Server. The local TUI continues to call Runtime directly. Terminal Daemon remains inside Runtime's ownership boundary. Keep private IPC and all Host imports out of the app. Extend the [dependency checks](../../tests/dependencies.test.ts) when code lands. Do not add empty packages, a second SDK, a central account service, relay, delegated authorization or a local TUI multi-terminal requirement.

### Reuse Web deliberately

Prioritize the parts already exercised on phones. Use [shared actions](../../src/shared/protocol/actions.ts), model capability data and the same Server operations. Run the [connection tests](../../tests/client-policy.test.ts) on both adapters. Reuse the existing purple palette, icon assets, tab order, draft rules and layout measurements. Measure the keyboard, scrolling and accessible selection before spending time porting a reading surface. M0 may use a native fixture reader to compare against Web. Keep the Host selector, protected storage and foreground lifecycle in the native app.

The [dependency test](../../tests/dependencies.test.ts) currently reports direct imports of the workspace implementation and child process API in Server on the #368 baseline. Resolve those separately before making the mobile dependency check a release criterion. Keep the existing rules intact.

- Extract pure functions behind the existing [connection](../../src/shared/connection/policy.js), [invitation](../../src/shared/pairing/invitation.js) and [terminal](../../src/shared/terminal/policy.js) global wrappers. Run the same fixtures against Web and Mobile. Preserve the Web static asset list and packaging tests.
- Use [target.js](../../src/web/client/target.js) and [conversations.js](../../src/web/client/conversations.js) as behavior references. They assume browser storage and navigation. Replace those adapters on mobile.
- First isolate a complete [Markdown](../../src/web/markdown.js) or code reading view. Avoid one WebView per message. Compare selection, long histories, code copy, scroll anchors and VoiceOver with Safari and an RN implementation. Keep whichever meets those tests without duplicate network ownership.
- Bundle trusted assets with the app. Disable network access and subframe navigation in the view. Open external pages outside the bridge. Check the view instance, bound target, message type, size and arguments. The app resolves visible attachment IDs itself. Retire subscriptions and reject old messages on reload. Fall back to RN if isolating the view requires exposing a general RPC or bearer token.

## Direct connections and pairing

A, B and C can be reachable from the phone without a route between them. Group by verified Host ID for display. Treat names as labels only.

| Owner | Key and lifetime |
| --- | --- |
| Pairing | Host ID, exact HTTPS origin, primary workspace and primary Device ID. One protected credential reference per pairing. |
| Workspace view | Pairing plus the selected workspace and its effective Device ID from the verified descriptor. A child has a `primary` reference. It receives no token of its own. |
| Draft and recovery | Workspace view plus conversation or unsent recipient and operation ID where applicable. Keep draft text in protected local storage. Hold selected media in memory until send or cancellation. After process death require reselection for an unsent draft. |
| Visible screen | Workspace view plus a disposable generation. Retire it before switching. Reject late picker callbacks, stream updates and network completions for the old screen. Preserve unresolved operations under their original target. |

Follow [target.js](../../src/web/client/target.js) and the [Host workspace selector](../../src/runtime/workspaces/mobile.ts). Discover workspace access from the primary workspace snapshot. Send list and selection requests with the primary workspace header. For a child use the original pairing's credential and the selected workspace header. Revalidate the Host, origin, primary reference, selected workspace, Device and grant revision before restoring private UI. Enumerate only Host-provided choices. A picker key identifies a candidate directory. A workspace key identifies an admitted target.

On a lost folder creation response, refresh the primary list and let the user confirm the result. Never retry creation based on a matching name. On renewal resolve every child against the renewed primary before use. On revocation discard the primary and all its child views. Losing access to a single child leaves the primary intact.

### Proposed native admission

Today [Server](../../src/server/server.ts) checks Host and Origin. Browser pairing requires Origin and a fixed-length text body. [Resource writes](../../src/server/resources.ts) check the granted page. Even the descriptor requires authentication. Web requests may omit Origin on reads. Simply accepting missing Origin on mutations or copying browser credentials would break the separation.

1. Add an app-specific invitation to the existing pairing command, for example `fleet pair --app --qr --allow chat,create,decision`. This flag and the following app exchange are proposals. Bind the short-lived, single-use secret to the target, purpose, expiry, grants and policy. Show the destination, workspace and authority before pairing. Support manual entry when camera access is denied.
2. Scan inside the app. Treat the address as unverified until confirmed. Require trusted TLS and the exact origin. Reject redirects, embedded credentials, cookies and cross-origin preflights. Send the secret only in the body of a dedicated `POST /pair/app` exchange. Require the native request shape and reject browser Origin. Missing Origin and a client header prove nothing on their own. Validate and atomically consume only a valid app invitation. On a lost initial exchange response, inspect and revoke any orphan grant on the Host, then issue a new code.
3. Bind the returned token to the expected target. Reserve a proposed `/app/v1` prefix for authenticated native requests. Route its validated operations into the same handlers listed below. The tables omit this prefix. Require Bearer, `X-Fleet-Host` and `X-Fleet-Workspace` on all app resource and action requests, including reads and streams. Verify the primary descriptor against the invitation and redeemed Device before saving a pairing. A Host without app support stays unavailable in the app. Offer Web separately and never downgrade a native exchange. Enforce a separate grant kind on both request paths. Reject app tokens on browser paths and vice versa. Never invent a page origin for the app.
4. Carry the verified caller through resource handlers, Run actions, Runtime rechecks, queued work, subscriptions and revocation. Update [Device scope checks](../../src/devices/scope.ts) and [terminal authorization](../../src/runtime/terminal/service.ts) to dispatch on the verified grant kind. Preserve page equality for Web and validate the native binding for app clients, including during lease handoff. Keep the same business operations. A same-scope renewal rotates the secret and revision while preserving Device ID. A replacement is a new identity. Recheck authority before returning a cached result or committing a write.
5. Put secrets in [SecureStore](https://docs.expo.dev/versions/latest/sdk/securestore/) with device-only, unlocked access on iOS and Android backup exclusions. Keep only references in the catalog. A reinstall with inconsistent local state requires revalidation. Forget removes local credentials and cached private state. Revoke on the Host invalidates remote access. Never log secrets, drafts, messages, terminal output or invitation URLs.

#### Bootstrap and renewal

A native invitation carries the protocol version, exact origin, Host ID, primary workspace key, display name, grant summary, expiry and one-use code. Manual entry must convey the same binding. The existing Web QR contains only an origin and code and is ineligible. Return the issued Device ID, grant revision, verified target and credential from the exchange so the first authenticated descriptor request can send both target headers. Reject conflicting fields before activating a view.

Renew using the current credential and an app renewal invitation for the same primary Device and revision. The Host must validate both. Keep renewal separate from replacing a pairing. Persist the new credential before activating the new revision. Clear obsolete connection state and recheck outstanding receipts with the original operation IDs.

**Lost renewal response.** The [registry](../../src/devices/registry.ts) replaces the old digest when renewal commits. If the old credential still verifies at the old revision, keep it and request a fresh renewal invitation. If offline, remain unresolved. If the credential is confirmed invalid and the new credential was never saved, this design cannot recover that Device identity. Explain the loss before explicit replacement. Revoke the orphan on the Host. A new Device cannot look up the previous Device's Bot profiles or pending receipts. Never copy or replay unresolved requests into the replacement.

### Existing resources to adapt

Use the current [resource parser](../../src/server/resources.ts), [Device actions](../../src/runtime/conversations/device.ts), [Run actions](../../src/shared/protocol/actions.ts) and [Server permissions](../../src/server/access.ts). Add native authentication before connecting the app to them.

| Intent | Existing public contract | Client behavior |
| --- | --- | --- |
| Open a target | `GET /descriptor`, `GET /conversations`, `GET /runs`, `GET /runs/{id}` | Use features, grants, policy, expiry and per-conversation send eligibility. A status-only grant gets no lists or counts. |
| Select a workspace | `GET /events` exposes availability. `GET /workspaces` lists choices. `POST /workspaces` takes exactly one of `{name}` or `{pick}` | Use the primary pairing. Adopt the returned descriptor only after target verification. A child can have fewer permissions. |
| Select a model | `GET /conversations/tools`, then `GET /conversations/options/{tool}` | Use the returned provider, models, image capability and eligible modes. A saved Pi route may need a capability check in the background. The Host rechecks on send. |
| List chats and Bots | `GET /conversations/inbox` | Join by the exact Home conversation ID. Never match by title. |
| Save a Bot | `POST /conversations/bots` with `id`, `name`, `role`, `agent` and eligible provider, model and execution fields | Persist the proposed ID before sending. Reconcile through the inbox. A Bot save has no Conversation receipt. |
| First input | `POST /conversations` with `agent`, `body`, `requestId`, selected route fields and optional `bot` and `attachments` | For a Bot send the profile ID and its pinned choice. The Host supplies the role. A one-off template sends ordinary text. |
| Continue | `POST /conversations/{id}/messages` with `body`, `requestId` and optional `attachments` | Respect send eligibility. Never resubmit route or role fields. |
| Recover | `GET /conversations/receipts/{requestId}`, `GET /conversations/{id}/history` with optional before segment and `GET /conversations/{id}/events` | Look up the original receipt. Treat stream changes as invalidations. A just-fetched history page takes precedence over its triggering snapshot. |
| Respond or stop | Conversation `permissions` and `stop` scoped to the current attempt. Run `/actions/decision`, `/actions/approval` and `/actions/stop` use their own fields | Recheck the attempt or gate. Keep decision, tool approval and cancellation distinct. |
| View a photo | `GET /conversations/{id}/attachments/{item}/{marker}` | Load on demand. A photo-only message needs a single visible affordance. |
| Usage and schedules | `GET /conversations/usage`, `GET /conversations/automations` | Show reported usage by agent and an overview. Keep scheduling and execution on the Host. |

Test [Expo streaming fetch](https://docs.expo.dev/versions/latest/sdk/expo/) first. Verify Content-Type, Content-Length and the [parser's per-operation bounds](../../src/server/resources.ts). Ordinary Conversation JSON is limited to 32,768 bytes. Image-bearing requests have a separate encoded limit. Honor the descriptor's decoded budget, currently six images totaling 8 MiB. Test UTF-8 split across chunks, blank-line framing, heartbeats, duplicate snapshots, stale, unavailable, expired and 429 responses. Verify cancellation, redirects and certificate errors on devices before selecting the transport.

### Suspension and uncertain delivery

Before sending a Conversation input, store a fresh lowercase UUIDv4, operation, stable target and minimal recovery locator in protected local storage. Keep unsent drafts separate. Never keep terminal input or attachment bytes in a resend queue. Disable duplicate submission while pending.

| Observation | Next action |
| --- | --- |
| Sending, then connection lost | Show **Checking delivery**. Look up the same request on the same target. A missing receipt is inconclusive. Preserve the unresolved entry and let the user check again. Never resend on reconnect. |
| Matching receipt | **Queued** means Host acceptance. Follow the Conversation or linked Run for actual execution. A receipt cannot prove completion. |
| Screen closes or Host changes | Cancel that view's reads, retire its generation and attempt detach. Other targets remain available. Old callbacks cannot touch the current view. |
| App returns or restarts | Coalesce foreground events. Revalidate descriptor, recover pending receipts, refresh authorized history, restore the reading anchor and open one active Conversation stream. Keep other targets on demand. |
| Offline, denied or throttled | Show last connection time. Hide private previews while authorization cannot be refreshed and purge that target’s cached private data on confirmed revocation. Freeze invalid targets, distinguish one denied action from revoked access, and back off read retries. Never move a pending action to an eligible sibling. |

Keep [existing Web request keys](../../src/devices/source.ts) stable. Use a distinct app namespace with verified identity and client request ID. Exclude bearer token, revision and view generation. For operations with receipts, recover the same IDs after authorization. Reject mismatched intent. Workspace selection and Bot saves have their own recovery rules. Test recovery across renewal and work snapshot restore.

## Templates and Bots

### Use once

From New chat, show **dev-mac · coding-fleet** above the draft. Select **PR review**, preview a sample response and fill in a PR URL or number. If the Host cannot read the PR, ask for a diff. The template itself performs no fetch. Let the person change the agent and text before sending.

> Review PR #250 against its current head. Prioritize regressions and give a location, evidence and a verification step for each finding. Tell me what you could not check. Reply here first.

Opening, searching, previewing and applying a template produce zero writes. Sending starts an ordinary Conversation. A later request to fix a problem can start a linked Run through the existing Workers policy. Let the agent plan, delegate, test and repair inside that policy. Ask only for missing context, a scope change or a required decision. Each governed objective has its own Run and leader. A single Conversation can have many Runs.

Start with PR review, bug investigation and release readiness. The prototype also explores dependency updates, failed checks and work awaiting review. A read marker is insufficient evidence of review. Store only stable ID, version, category, localized text, avatar key, required inputs, example reply and editable instructions in a template. No credentials, executable code, grants or automatic schedules.

### Save for later

| Screen | Behavior |
| --- | --- |
| Bots | Show only the current target's accessible roles. Keep an unavailable draft pinned when offline. Hide unsupported creation on older Hosts. |
| New Bot | Pin Host and workspace. Show a stable avatar, editable name, purpose, eligible agent, mode and Use template. Loading choices must not block editing. Show retry or Host setup if unavailable. Require valid fields before enabling Create. |
| Templates | Open a tall sheet with search, horizontal category filters and grouped rows. Preview before applying. Preserve the form on cancel, the selected agent on apply and the search on Back. Suggest an editable name on collision. Identify the result by ID. |
| Home | Creation saves the role and returns an empty Home. No model, native session, Run or schedule starts. First send opens the Conversation. Keep a pending creation visible in Activity if its response is lost. |
| Later import | Preview a declarative role, avatar and template version. Reject grants, commands, directories, credentials, scripts and schedules. Links never send or start work. |

Use system appearance, dynamic type, safe areas, keyboard avoidance, accessible labels, 44 pt touch targets on iPhone and Android Back. Respect marked text during IME composition. The attachment button, recipient selector and send button have distinct jobs as in the [mobile study](0001-mobile.md). Inspecting a participant leaves the draft addressed to its original recipient.

### Device Bot or shared teammate?

Use the [existing Device Bot store](../../src/store/db/device-bots.ts) for M2. A profile belongs to one Device and workspace. The Device can save a name, role and eligible route with `chat,create`. Use its ID for identity. The [table](../../src/store/db/schema/optional.ts) enforces unique names within a workspace and Device using SQLite NOCASE. Let the Host resolve collisions, keep the form and suggest another name. Derive the avatar from the ID on the client. The prototype's editable avatar and name suggestions are exploratory.

- **Lost creation response.** Look up the original ID in that Device's inbox. If absent, retain the unresolved form. On explicit retry reuse the same ID and unchanged fields. A changed payload with that ID must fail. Never use a name match or a Conversation receipt to claim success.
- **First send.** The Host stores the role as ordinary text in the first input and reserves Home in the same transaction. Anyone with workspace read access can read that Conversation, including the role. Keep secrets out of it. If another first send wins, refresh the Home and preserve the losing draft for explicit send. Never silently open a second chat.
- **Browser to app.** A new app pairing has its own Device ID. It can read authorized history, but it does not inherit Web's Bot profiles or drafts. Show a readable thread as a Conversation when its profile is absent. Do not infer profile ownership from a title or copy a role out of history. Keep the original Web pairing usable.

A shared teammate, private audience, cross-Device profile transfer, Rooms and automatic memory belong to [RFC 0001](0001-fleet-bots.md#api-and-permissions). They require a separate ownership decision. M2 introduces no new Bot privilege or parallel Bot endpoint.

### Grant and storage rollout

The [Device registry](../../src/devices/registry.ts) reads formats 1 and 2. The current format and reader compatibility number are both 2. Existing records require a Web page origin. [Remote sources and request keys](../../src/devices/source.ts) use version 1 and include the page. Design a discriminated Web/app grant and source representation before admitting native clients.

1. Preserve the Web key calculation, primary and child Device IDs, directory evidence, permissions, expiry, revocations and revision. Existing records are Web records. Never infer app authority from missing fields.
2. Stage compatible readers across Server, Runtime and the Terminal Daemon before writing the first new record. Use a locked atomic registry update with interrupted-write and mixed-reader fixtures. An incompatible reader must refuse service. Test a pending Web message across the change. Preserve the original receipt and keep revoked access revoked.
3. If app admission is disabled, refuse new native connections and let Web continue on the compatible build. Keep the newer registry and outstanding receipts intact. Rolling back to a reader that cannot interpret the registry requires a separately verified conversion.

The [Store](../../src/store/db/schema/profile.ts) checks schema 20 and follows the [fresh profile decision](0006-workspaces.md#fresh-profiles). Reuse its optional Device Bot table. Pairing does not migrate or replace the orchestration database. Migrate app-local drafts independently without submitting them.

## Terminal and Activity

**More → Terminal** uses the existing workspace shell API. Only an explicit terminal grant allows the Device to manage **all independent shells in the workspace**, including those opened elsewhere. Native panes remain private. The Daemon's [private protocol version](../../src/runtime/terminal/protocol.ts) is irrelevant to mobile wire compatibility.

1. List via `GET /terminals`. Only **New Terminal** issues `POST /terminals` with a fresh request ID. Look up a lost response at `GET /terminals/receipts/{requestId}`. Unknown stays unknown.
2. Attach with the exact terminal ID and Daemon epoch. Respect busy and retry timing. Use the returned screen snapshot, controller ID and generation for read, resize and input. Never replay raw CLI output. Send ordered input with its sequence. On uncertainty check the original lease's receipt and refresh the screen. Never replay keystrokes under a new writer.
3. On background or switch, stop renewing and try detach. Recover a valid controller or attach again after release. Never create on reconnect or take over another writer. A missing or changed epoch is a lost session.
4. Closing Server, revocation, expiry and replacement leave workspace shells running. Revoke the caller's access, discard its views and let another authorized Device or local `/ps` attach after release. **Stop** targets one explicit shell. Inactivity can compact an idle screen. It never signals the child. Normal process exit, Daemon loss and [sustained directory loss](0004-fleet-server.md#directory-lifetime) are separate.

**Activity** starts with outstanding questions and decisions on the selected target, including those with no Run. Later aggregate only authorized summaries, rechecking access even for counts. Opening a deep link revalidates its target, object and attempt. Do not retarget a draft or execute a stale decision.

**Notifications** can wait. First prove foreground recovery with no push. [Web Push](../../src/server/push.ts) is separate from APNs and FCM. If added, use an opt-in sender that holds provider credentials and carries only an opaque event reference. No Fleet traffic, code, prompts or tokens pass through it. Support rotation, deduplication and unsubscribe on revocation. A direct-only deployment can omit it. [Background delivery](https://developer.apple.com/documentation/usernotifications/pushing-background-updates-to-your-app) is never a scheduler or acknowledgement.

## Delivery and acceptance

| Slice | Scope | Exit evidence |
| --- | --- | --- |
| M0 · Offline phone flow | Independent Expo project, shared lifecycle and receipt fixtures, two simulated Hosts, Chats, Bots and a workspace picker | Run the walkthrough below. Record iPhone and Android development-build evidence separately. No live credentials or Server changes. |
| M1 · Direct pairing | App admission, tagged grants, protected storage, descriptor and read-only lists | A physical iPhone pairs directly. Verify the Web/app permission matrix, renewal, revocation and stale callbacks. List only permitted workspaces. Open an already bound child by fetching its descriptor with the child workspace header. Defer all workspace POSTs and Conversation mutations to M2. |
| M2 · First TestFlight | Real chats, Device Bot creation and Home, workspace creation and first-time binding of existing folders, images, Activity, linked Runs, decisions, Host switching and receipt recovery | Send a photo, lose the response and terminate the app. Recover exactly one input on return. Test the multi-Host and mobile interaction cases below. Android passes pairing and recovery checks. |
| M3 · Terminal | Inventory, create, attach, input, resize, detach and stop | Two shells and an active agent survive network changes and Server restart. Another authorized Device resumes a shell after revocation. |
| Later | Android distribution, optional notifications, template gallery, one-off templates and import | Verify each independently. Shared Bot profiles, Rooms and rule editing do not block TestFlight. |

### M0 walkthrough

Build a single development-only fixture transport behind the same typed operations that M1 will implement. Keep a separate mobile package and lockfile. The Fleet CLI install, test and release paths must work without the mobile SDK. Use fictional profiles and no credentials. Label simulated delivery clearly. Keep fixtures out of production builds.

1. Open Chats on Mac A. Start typing in Chinese while the model list is delayed. Open Pi, select an image-capable model in No tools mode, attach a sample photo, cancel the picker and check that the draft survives. Changing to an incompatible model must leave the photo present and block sending.
2. Open Bots. Save a role with no agent invocation. Send once, inject an intermediate Git tool event and switch to another workspace. Restore the same Home. Its title stays stable, the tool label stays out of the transcript and a real approval fixture remains actionable.
3. Drop the response after a simulated commit. Send the app to the background and resume twice. Verify one active stream, one accepted input and receipt lookup on the original target. A missing receipt leaves a visible unresolved action. No automatic resubmission.
4. Switch to Mac B with identically named workspaces and Bots. Deliver late callbacks from A. Check that B keeps its own draft, counts and title. Return to A and recover the original answer. Opening a different workspace never starts a new pairing.
5. Capture light and dark layouts at narrow and regular widths with the keyboard up. Verify every button, empty state, cancellation path, list anchor and accessibility label. Report fixture results separately from simulator, physical-device and signed-build evidence.

M0 is ready for review when the shared tests, offline walkthrough and mobile typecheck are repeatable from a clean checkout. Close the platform build checks before advancing to M1. No live pairing, paid inference or App Store distribution is part of M0. M0 uses an in-memory fixture store. M1 adds protected persistence. M2 proves cold restart with real receipts.

### First engineering passes

- **Host.** Extend [remote tests](../../tests/remote.test.ts) and [resource tests](../../tests/server-resources.test.ts) with a Web/app admission matrix before adding native grants. Test migrations with active and revoked records and a pending message. Follow the [repository verification rules](../../AGENTS.md#verification).
- **Web.** Use the [Web scenarios](../../tests/remote-web.test.ts) as behavior references. Share fixtures for delivery recovery, Bot identity and target changes. Keep the current single-origin boundary.
- **Mobile.** Set bundle and application IDs, signing team and test devices. Use an [Expo development build](https://docs.expo.dev/develop/development-builds/introduction/). Once the project exists, run `npx expo install --check`, `npx expo run:ios --device` and `npx expo run:android` inside `mobile/`. Use a controlled build environment. Avoid forcing mobile dependencies on CLI users.
- **Distribution.** Exercise camera denial, local network permissions, certificate failures, keychain reinstall, Android restore and system Back. Request only used permissions. Begin with internal TestFlight. Provide an isolated review target or working demo, document remote execution and privacy, and check [distribution requirements](https://developer.apple.com/app-store/review/guidelines/) before submission.

### Physical acceptance matrix

| Exercise | Expected observation |
| --- | --- |
| A, B and C cannot reach one another. Phone reaches each over Tailscale. Disable A and cold-start on C. Revoke B while C is active. | C remains usable. No Host is a directory or relay. No B previews survive revocation. |
| Change Hosts with identically named Bots, a late reply, pending decision and draft on B | No response, credential, draft or action crosses targets. |
| Interrupt a stream mid-character, throttle reads, lock the phone and switch Wi-Fi to cellular | No corrupted text or duplicate live stream. Restore the correct thread and reader position. |
| Drop Bot creation and first-send replies independently, complete renewal, then repeat with replacement | Recover the original IDs under renewal. The replacement cannot read another Device's receipts. |
| Lose the renewal response before and after commit | Old credential stays usable only before commit. After commit the app explains identity loss, blocks replay and requires explicit replacement. |
| Race controllers, lose an input receipt, revoke offline, then explicitly stop from a second Device | No duplicate input. Same shell PID after handoff. No restart after explicit stop. |
| Upgrade a populated grant registry and open a Host without app support | Existing Web pairings and authorized history remain available. No resurrected grants, fabricated Bot or draft rerouting. |
| Narrow screen, long names, Chinese IME, large type, screen reader, dark and light modes | Every action reachable, no accidental sends, clear pending and offline state. |

**Proposed measurements.** Report device, OS, build, network and sample size. With a reachable Host on a stable private network, target p95 under three seconds to the first verified snapshot over 30 foreground returns. Inject 100 faults each for lost responses, target switching and interrupted streams. Require zero duplicate side effects and zero cross-target disclosures. Check scrolling and typing with 1,000 history items. Collect timings and counts only. These targets still need measurement.

[orca-package]: https://github.com/stablyai/orca/blob/9e5bf79d4c037b1ef4d0dfa88e40dfa851c2aa63/mobile/package.json
[orca-web]: https://github.com/stablyai/orca/blob/9e5bf79d4c037b1ef4d0dfa88e40dfa851c2aa63/mobile/web-entry/index.tsx
[orca-shell]: https://github.com/stablyai/orca/blob/9e5bf79d4c037b1ef4d0dfa88e40dfa851c2aa63/mobile/src/mobile-web-shell/MobileWebShellScreen.tsx
[orca-tabs]: https://github.com/stablyai/orca/blob/9e5bf79d4c037b1ef4d0dfa88e40dfa851c2aa63/mobile/src/home/tabs/home-tab-order.ts
[orca-form]: https://github.com/stablyai/orca/blob/9e5bf79d4c037b1ef4d0dfa88e40dfa851c2aa63/mobile/src/bots/create/MobileNewBotSheet.tsx
[orca-list]: https://github.com/stablyai/orca/blob/9e5bf79d4c037b1ef4d0dfa88e40dfa851c2aa63/mobile/src/bots/create/MobileBotTemplatesSheet.tsx
[orca-detail]: https://github.com/stablyai/orca/blob/9e5bf79d4c037b1ef4d0dfa88e40dfa851c2aa63/mobile/src/bots/create/MobileBotTemplateDetail.tsx
[orca-agents]: https://github.com/stablyai/orca/blob/9e5bf79d4c037b1ef4d0dfa88e40dfa851c2aa63/mobile/src/bots/create/new-bot-host-reads.ts
[orca-keychain]: https://github.com/stablyai/orca/blob/9e5bf79d4c037b1ef4d0dfa88e40dfa851c2aa63/mobile/src/host-credentials/pairing-keychain.ts
[orca-client]: https://github.com/stablyai/orca/blob/9e5bf79d4c037b1ef4d0dfa88e40dfa851c2aa63/mobile/src/transport/rpc/direct-rpc-client.ts
[orca-create]: https://github.com/stablyai/orca/blob/9e5bf79d4c037b1ef4d0dfa88e40dfa851c2aa63/mobile/src/bots/core/send-bot-create.ts
[orca-write]: https://github.com/stablyai/orca/blob/9e5bf79d4c037b1ef4d0dfa88e40dfa851c2aa63/mobile/src/transport/rpc/remembered-write.ts
