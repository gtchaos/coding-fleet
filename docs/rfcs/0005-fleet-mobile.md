# RFC 0005 · Fleet Mobile

**Proposed** · [RFC index](README.md) · [Fleet Server](0004-fleet-server.md) · [Bots](0001-fleet-bots.md) · [Offline prototype](0005-mobile.html)

On an iPhone, ask a development machine to review a PR, lock the phone, switch networks and come back to the same conversation. See the answer or the one decision that needs attention. A second machine can go offline throughout this flow without changing the first request.

Ship that experience before requiring a Bot registry. A **template** prepares an editable draft. A **Bot** gives a recurring teammate a durable identity and a Home on the Host. Neither selecting a template nor saving a Bot should start an agent.

![Fleet Mobile study showing a Host-bound Bot form, searchable templates and a template preview in Chinese](0005-mobile.png)

**Try it locally.** Download [0005-mobile.html](0005-mobile.html) or open it from a checkout in a browser. The Chinese study uses fictional Hosts and in-memory fixtures. It makes no network requests. Refresh to reset.

- **Save a Bot.** Choose 使用模板 → PR 评审, inspect the example, apply it, edit the role and choose 创建. The empty Home shows that nothing was sent. Send the first message separately.
- **Use once.** Close the initial form with 取消, then choose 首页 → 使用模板, add a PR number and send. Inspect the simulated receipt, change Hosts and return. This path creates no Bot.

The study demonstrates the proposed interaction. It cannot test TLS, pairing, device storage, delivery, native keyboard handling or iOS suspension.

## Decisions for review

1. Build one TypeScript app with Expo, React Native and Expo Router. Deliver iPhone first and run Android builds and recovery tests from the first slice. Keep the CLI independent of mobile tooling.
2. Keep [RFC 0004's connection ownership](0004-fleet-server.md#future-ios-and-android-apps). Use native views for navigation, pairing, forms, recipient choice and the composer. Start with bundled, isolated Fleet Web views for rich reading surfaces where reuse saves work.
3. Keep **Chats, Activity, More**. Offer templates directly from New chat. Place recurring teammates under **More → Bots** and their active Homes in Chats. Revisit a dedicated tab after measuring repeat use.
4. Consider a narrow change to [RFC 0001's phone permissions](0001-fleet-bots.md#api-and-permissions) for creating a Bot on a trusted target. This is a separate decision. Declining it still allows the first release and later interaction with locally enabled Bots.

### Starting point

At [910fbd0](https://github.com/gtchaos/coding-fleet/commit/910fbd0c0935eaa707d780ea4111435c719e82c4), Fleet Server and Web support Conversations, linked Runs, device grants and workspace shells. [Web pairs only with its own origin](../remote.md#use-more-than-one-host). The single-Host Web check passed. Testing a single client against multiple physical Hosts moves to native acceptance. Bots, Home and Rooms remain planned. Existing manual and scheduled Automation can already queue a Workers turn or start a Run independently.

Use [the phone guide](../remote.md#pair-a-phone-with-tailscale) as the control. In a test workspace run `fleet serve --tailscale`, then `fleet pair --qr --allow chat,create,decision` in another terminal. This pairs a browser today. Bare pairing gives status only. Use a separate trusted test grant for terminal access or an Agent policy. Both can confer full OS account access. Keep Server running for remote access.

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

- Extract pure functions behind the existing [connection](../../src/shared/connection/policy.js), [invitation](../../src/shared/pairing/invitation.js) and [terminal](../../src/shared/terminal/policy.js) global wrappers. Run the same fixtures against Web and Mobile. Preserve the Web static asset list and packaging tests.
- Use [target.js](../../src/web/client/target.js) and [conversations.js](../../src/web/client/conversations.js) as behavior references. They assume browser storage and navigation. Replace those adapters on mobile.
- First isolate a complete [Markdown](../../src/web/markdown.js) or code reading view. Avoid one WebView per message. Compare selection, long histories, code copy, scroll anchors and VoiceOver with Safari and an RN implementation. Keep whichever meets those tests without duplicate network ownership.
- Bundle trusted assets with the app. Disable network access and subframe navigation in the view. Open external pages outside the bridge. Check the view instance, bound target, message type, size and arguments. The app resolves visible attachment IDs itself. Retire subscriptions and reject old messages on reload. Fall back to RN if isolating the view requires exposing a general RPC or bearer token.

## Direct connections and pairing

A Host can expose multiple workspaces or origins. Group by verified Host ID. Scope credentials, drafts, receipts, cursors and the selected view to **Host ID + exact HTTPS origin + workspace + Device ID**, then the relevant conversation, recipient or terminal. Labels are presentation only. The phone talks directly to each Host over a reachable network such as Tailscale. A, B and C need no route to each other.

### Proposed native admission

Today [Server](../../src/server/server.ts) checks Host and Origin. Browser pairing requires Origin and a fixed-length text body. [Resource writes](../../src/server/resources.ts) check the granted page. Even the descriptor requires authentication. Web requests may omit Origin on reads. Simply accepting missing Origin on mutations or copying browser credentials would break the separation.

1. Add an app-specific invitation to the existing pairing command, for example `fleet pair --app --qr --allow chat,create,decision`. This flag and the following app exchange are proposals. Bind the short-lived, single-use secret to the target, purpose, expiry, grants and policy. Show the destination, workspace and authority before pairing. Support manual entry when camera access is denied.
2. Scan inside the app. Treat the address as unverified until confirmed. Require trusted TLS and the exact origin. Reject redirects, embedded credentials, cookies and cross-origin preflights. Send the secret only in the body of a dedicated `POST /pair/app` exchange. Require the native request shape and reject browser Origin. Missing Origin and a client header prove nothing on their own. Validate and atomically consume only a valid app invitation. On lost exchange response, inspect and revoke any orphan grant locally, then issue a new code.
3. Bind the returned token to the expected target. Require Bearer, `X-Fleet-Host` and `X-Fleet-Workspace` on all app resource and action requests, including reads and streams. Verify `GET /descriptor` against the invitation and redeemed Device before saving a pairing. Enforce a separate grant kind on both request paths. Reject app tokens on browser paths and vice versa. Never invent a page origin for the app.
4. Carry the verified caller through resource handlers, Run actions, Runtime rechecks, queued work, subscriptions and revocation. Update [Device scope checks](../../src/devices/scope.ts) and [terminal authorization](../../src/runtime/terminal/service.ts) to dispatch on the verified grant kind. Preserve page equality for Web and validate the native binding for app clients, including during lease handoff. Keep the same business operations. A same-scope renewal rotates the secret and revision while preserving Device ID. A replacement is a new identity. Recheck authority before returning a cached result or committing a write.
5. Put secrets in [SecureStore](https://docs.expo.dev/versions/latest/sdk/securestore/) with device-only, unlocked access on iOS and Android backup exclusions. Keep only references in the catalog. A reinstall with inconsistent local state requires revalidation. Forget removes local credentials and cached private state. Revoke on the Host invalidates remote access. Never log secrets, drafts, messages, terminal output or invitation URLs.

### Existing resources to adapt

Use the current [resource parser](../../src/server/resources.ts), [Device actions](../../src/runtime/conversations/device.ts), [Run actions](../../src/shared/protocol/actions.ts) and [Server permissions](../../src/server/access.ts). Add native authentication before connecting the app to them.

| Intent | Existing public contract | Client behavior |
| --- | --- | --- |
| Open a target | `GET /descriptor`, `GET /conversations`, `GET /runs`, `GET /runs/{id}` | Use features, grants, policy, expiry and per-conversation send eligibility. A status-only grant gets no lists or counts. |
| Choose an agent | `GET /conversations/agents` | Requires create. These are eligible tools for ordinary chat. Bot-specific choices must also respect the binding. |
| First and later messages | `POST /conversations` with `{agent, body, requestId}`, then `POST /conversations/{id}/messages` with `{body, requestId}` | Creating requires chat and create. A template yields ordinary text. No extra Bot fields. |
| Recover | `GET /conversations/receipts/{requestId}`, `GET /conversations/{id}/history`, optional before segment, and `GET /conversations/{id}/events` | Query the original receipt, refresh history and reconcile foreground snapshots. |
| Respond or stop | Conversation `permissions` and `stop` scoped to the current attempt. Run `/actions/decision`, `/actions/approval` and `/actions/stop` use their own fields | Show the original question. Recheck the attempt or gate. Keep decision, tool approval and cancellation distinct. |
| View a file | `GET /conversations/{id}/attachments/{item}/{marker}` | Load a visible image on demand. Do not infer Conversation upload support from Run attachments. |

Use [Expo streaming fetch](https://docs.expo.dev/versions/latest/sdk/expo/) first. Test actual Content-Type, Content-Length, the 32,768-byte JSON limit, UTF-8 split across chunks, blank-line framing, heartbeats, duplicate snapshots, stale, unavailable, expired and 429 responses. Verify cancellation, redirects and certificate errors on real devices. Change only the platform adapter if necessary.

### Suspension and uncertain delivery

Before sending, store a fresh lowercase UUIDv4, operation, stable target and minimal recovery locator in protected local storage. Keep unsent drafts separate. Never keep terminal input or attachment bytes in a resend queue. Disable duplicate submission while pending.

| Observation | Next action |
| --- | --- |
| Sending, then connection lost | Show **Checking delivery**. Look up the same request on the same target. A missing receipt is inconclusive. Preserve the unresolved entry and let the user check again. Never resend on reconnect. |
| Matching receipt | **Queued** means Host acceptance. Follow the Conversation or linked Run for actual execution. A receipt cannot prove completion. |
| Screen closes or Host changes | Cancel that view's reads, retire its generation and attempt detach. Other targets remain available. Old callbacks cannot touch the current view. |
| App returns or restarts | Coalesce foreground events. Revalidate descriptor, recover pending receipts, refresh authorized history, restore the reading anchor and open one active Conversation stream. Keep other targets on demand. |
| Offline, denied or throttled | Show last connection time. Hide private previews while authorization cannot be refreshed and purge that target’s cached private data on confirmed revocation. Freeze invalid targets, distinguish one denied action from revoked access, and back off read retries. Never move a pending action to an eligible sibling. |

Keep [existing Web request keys](../../src/devices/source.ts) stable. Use a distinct app namespace with verified identity and client request ID. Exclude bearer token, revision and view generation. Equal retries return the same IDs after authorization. Reject mismatched intent. Test recovery across renewal and work snapshot restore.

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
| New Bot | Pin Host and workspace. Offer a replaceable avatar, name, purpose, eligible agent and Use template. Loading choices must not block editing. Show retry or Host setup if unavailable. Require valid fields before enabling Create. |
| Templates | Open a tall sheet with search, horizontal category filters and grouped rows. Preview before applying. Preserve the form on cancel, the selected agent on apply and the search on Back. Suggest an editable name on collision. The Host resolves races. |
| Home | Creation saves the role and returns an empty Home. No model, native session, Run or schedule starts. First send opens the Conversation. Keep a pending creation visible in Activity if its response is lost. |
| Later import | Preview a declarative role, avatar and template version. Reject grants, commands, directories, credentials, scripts and schedules. Links never send or start work. |

Use system appearance, dynamic type, safe areas, keyboard avoidance, accessible labels, 44 pt touch targets on iPhone and Android Back. Respect marked text during IME composition. The attachment button, recipient selector and send button have distinct jobs as in the [mobile study](0001-mobile.md). Inspecting a participant leaves the draft addressed to its original recipient.

### Separate amendment for trusted creation

RFC 0001 reserves Bot definition for the local owner today. Start with local identity, one active verified workspace binding and Home (1A), then remote addressing, visibility and receipts (1D). Rooms need not ship first.

**Proposed exception.** Let an owner explicitly grant `botCreate` to a trusted Device in this workspace alongside chat and create. Require an enabled workspace audience and disclose who can access the new Bot. If the Host cannot enforce that audience, keep definition local. Keep rebind, lifecycle administration, memory, schedules, provider defaults and global policy local. Agent and publication authority cannot be embedded in a template. Existing grants acquire no new powers on upgrade. Include the new capability only in newly issued, explicitly disclosed full grants.

Proposed operations below require Host support end to end. Keep RFC 0001's `botAddressingV1` for addressing and advertise `botCreateV1` separately for definition. Check the feature and the Device grant. Unsupported targets retain ordinary chat and the original draft. Never redirect an addressed message to plain chat automatically.

| Proposed operation | Runtime responsibility |
| --- | --- |
| `GET /bots` | Return scoped public summaries and eligible actions only. Omit inaccessible roles even from counts. |
| `POST /bots` | Check request ID, expected workspace generation, name, purpose, avatar key, approved agent and optional template provenance. Derive target from the authenticated context. Return Bot ID, revision, binding and Home address. |
| `POST /bots/{id}/messages` | Use a separate request ID, binding generation, expected role revision, Home generation and text. Validate recipient and permissions. Resolve or create one active Conversation for that Home, then use normal history and updates. |
| `GET /bots/receipts/{requestId}` | Reauthorize the same Device and target before returning an original definition or message result. Recover without execution. |

Commit identity, binding, Home address and creation receipt together. Rename preserves Bot ID. Template changes do not mutate a saved role. A replaced checkout invalidates the binding. Concurrent first sends create at most one active Home Conversation and retain both distinct inputs. Preserve private Home history, separate native session claims and the [Run ownership rules](0002-conversations.md). Use Host Automation for scheduled work. The app never owns a timer that must run for a Bot to work.

### Upgrade in place

Keep Bot state in the existing orchestration database. Add numbered steps to the [Store upgrade path](../../src/store/db/schema/upgrade.ts) when implementing it. Check old populated profiles, failure rollback, repeated opens, snapshot restore and rejection of unknown newer versions. No database migration runs merely because the app connects.

The [Device registry](../../src/devices/registry.ts) currently stores format 1. The grant **reader** compatibility number is 2. Keep these distinct. Introduce a tagged Web or app target with a locked, atomic registry upgrade. Preserve existing Web page restrictions, Device IDs, revocations, revisions and request keys. Do not re-enable retired cross-origin grants. Coordinate readers and the existing file move before writing an incompatible format. Version [queued source validation](../../src/devices/source.ts) too. A work restore cannot resurrect a revoked Device. Migrate local mobile drafts independently without submitting them.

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
| M0 · Design and shared rules | One-shot template drafts on Web, shared fixtures, independent Expo development builds | No write before Send. Search, Back, edits and cancellation work on both platforms. |
| M1 · Pairing | Tagged Device migration, app-only exchange, descriptor, trusted storage and read-only lists | Real iPhone pairs directly. Reject cross-purpose codes, token swapping, stale origins, redirects, replay and expired invitations. Browser behavior stays intact. |
| M2 · First TestFlight | Chats, templates, Activity, linked Runs, decisions, direct Host switching, foreground SSE and receipts | Send the PR request, lose the reply, terminate the app and recover the original result. One input and no duplicate Run. Android passes pairing and recovery smoke tests. |
| M3 · Terminal | Inventory, create, attach, input, resize, detach and stop | Two shells and an active agent survive network changes and Server restart. Another authorized Device resumes a shell after revocation. |
| Bot work in parallel | 1A identity and Home, then 1D addressing, then separately approved trusted creation | Zero model calls on save. Retry returns one identity. Concurrent first sends, stale workspaces and audience changes are covered. |
| Later | Android distribution, attachments, optional notifications and import | Verify each feature separately. Rooms and rule editing do not block the mobile release. |

### First engineering passes

- **Host.** Extend [remote tests](../../tests/remote.test.ts) and [resource tests](../../tests/server-resources.test.ts) with a Web/app admission matrix before adding native grants. Test migrations with active and revoked records and a pending message. Follow the [repository verification rules](../../AGENTS.md#verification).
- **Web.** Test the template draft through [Web scenarios](../../tests/remote-web.test.ts). Share behavior fixtures across platforms, including lost responses. Keep the current single-origin boundary.
- **Mobile.** Set bundle and application IDs, signing team and test devices. Use an [Expo development build](https://docs.expo.dev/develop/development-builds/introduction/). Once the project exists, run `npx expo install --check`, `npx expo run:ios --device` and `npx expo run:android` inside `mobile/`. Use a controlled build environment. Avoid forcing mobile dependencies on CLI users.
- **Distribution.** Exercise camera denial, local network permissions, certificate failures, keychain reinstall, Android restore and system Back. Request only used permissions. Begin with internal TestFlight. Provide an isolated review target or working demo, document remote execution and privacy, and check [distribution requirements](https://developer.apple.com/app-store/review/guidelines/) before submission.

### Physical acceptance matrix

| Exercise | Expected observation |
| --- | --- |
| A, B and C cannot reach one another. Phone reaches each over Tailscale. Disable A and cold-start on C. Revoke B while C is active. | C remains usable. No Host is a directory or relay. No B previews survive revocation. |
| Change Hosts with identically named Bots, a late reply, pending decision and draft on B | No response, credential, draft or action crosses targets. |
| Interrupt a stream mid-character, throttle reads, lock the phone and switch Wi-Fi to cellular | No corrupted text or duplicate live stream. Restore the correct thread and reader position. |
| Drop create and first-send replies independently, renew a grant, then repeat with replacement | Recover the original IDs under renewal. The replacement cannot read another Device's receipts. |
| Race controllers, lose an input receipt, revoke offline, then explicitly stop from a second Device | No duplicate input. Same shell PID after handoff. No restart after explicit stop. |
| Upgrade a populated profile and an old client, then open a Host without Bot support | Preserved authorized history, no resurrected grants, no fake Bot and no draft rerouting. |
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
