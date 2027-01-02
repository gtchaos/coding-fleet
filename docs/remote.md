# Fleet Server

[User guide](guide.md) · [Gateway architecture](design.md#fleet-remote)

Pairing defaults to **status only**. Grant `read` for all past and future Conversations and Runs in the workspace. Chat includes read access. Separate grants enable [host maintenance](#maintain-a-host-from-the-phone), code review, publication, projects, shell access and agent controls. Closing the page or stopping Server leaves managed work and independent shells running.

A Git Device can access Conversations and Runs only in its paired checkout. Linked worktrees need separate pairing. After `git init`, earlier folder Conversations and Runs stay available locally and outside the new Git grant.

**Switching from Fleet Remote to Fleet Server** requires pairing each browser once. Old grants cannot establish consent for the new access scopes. Routine Server updates and restarts preserve valid pairings. Existing work stays in place. Old tokens and push registrations no longer work. Copy unsent drafts manually from **Earlier drafts**. Enable notifications again after pairing.

**Upgrading to v1.0.0?** Follow the [fresh profile instructions](../README.md#install) first. A new profile needs new pairings. If you have an existing Device registry on a compatible profile, reconnect each Git Device before renewing it or expecting its queued work to resume. The first authenticated request records the checkout’s Git directory without extending the grant. Keep linked worktrees in their original locations until then. If that directory is replaced after verification, pair again. Plain folders need no new pairing.

The first new or upgraded Git grant converts the shared Device registry to format 2. Older Servers cannot read that file, including after rollback. Keep a compatible build available. If Fleet cannot verify the Terminal Daemon, finish the old shells with their original build and retry. Compatible shells stay running. Use `fleet pair revoke DEVICE_ID` even if the checkout is offline.

## Getting around on a phone

Fleet keeps conversations, activity and occasional tools separate, following [Orca’s mobile navigation](https://github.com/stablyai/orca/blob/07f7dcd78ebb1114d9e4bf71294f75397a19072b/mobile/src/home/tabs/home-tab-order.ts).

- **Updates** shows Bots, blocked and active Conversations, and the paired computer. Tap the computer name for connection details or the gear for Settings.
- **Bots** is available with chat and create access. Tap **＋** to name a Bot, describe its role and pick a model. Creating the profile starts no agent. The Host saves the profile for this Device and workspace. The first message creates its Home and includes the role as ordinary user text. Anyone with read access to the workspace can read that Conversation, including the role. Keep secrets out of it. Open the Bot again to continue in the same Home. The chat shows a reply indicator until the saved answer arrives. Tool progress and intermediate text stay out of the thread. Approval prompts and delivery warnings remain visible. Find the role in **Chat details**. This first version has no group rooms or automatic memory.
- **Chats** groups Conversations by Bot and workspace, with saved Runs below. Use the bottom search field or filter unread chats. Tap the purple **＋** to start a draft. Pick the agent and model beside the attachment button. Choices come from eligible adapters and depend on account availability. Sending the first message binds that chat to its route. Start another chat to change models.
- **Images** can be added with **＋** inside a compatible composer. Select up to six PNG, JPEG, GIF or WebP images totaling 8 MiB. Reselect them after reloading the page. Tap **View image** in history to load an image. Pi models that report image input in the native catalog accept photos even in **No tools** mode. Fleet passes temporary image files to Pi and removes them after the turn. Conversation history and the native session may retain the images.
- **Chat details** opens from **…** in the header. Tap **Mark read** to advance the shared read position through the latest incoming item. **Stop reply** targets the displayed attempt.
- **Check delivery** looks up the original request after a lost response. A cold reopen revalidates the target and checks the receipt without submitting again. Drafts and reading positions stay on this browser. Open a linked Run for its own progress, approvals and cancellation controls.
- **Activity** puts outstanding decisions, blocked work and pending phone messages first, followed by active work and recent completions. Tap a task to open its conversation. The badge counts items needing attention.
- **More** lets you drag three destinations into the tab bar after Updates. Code and Terminal appear when available. Tap **Reset** to restore the default order.
- **Usage** summarizes completed Conversation turns in this workspace. Tap an agent for its totals. Only turns with reported token counts contribute to the token total. Tap refresh to update the figures.
- **Automations** shows schedules and opens the source Conversation. Manage and run rules on the computer. **Tasks** shows task progress by Run and opens the Run for details.
- **Settings** opens from More or Updates. Choose a theme, adjust chat typography and decide how chat links open. Terminal display settings require terminal access. These choices are saved for this pairing in this browser. Open **Hosts** for device access and pairing controls.

In a multi-agent Run, tap **View activity** to open the participant list at a running worker. You can inspect recent tool outcomes without changing the recipient of your draft. Tap **Message** on a participant to switch recipients when available. **Review** jumps to the original tool request for a decision.

If a draft outgrows its text box, tap **Expand**. **Collapse** or Escape returns to the compact editor. The draft, recipient and attachments stay in the same composer. Finish composing a character with your input method before sending.

## Add workspaces on a paired phone

The Host can share a dedicated folder with one Device that has chat and create access. The phone can list its immediate subfolders, open existing folders and ordinary Git checkouts, and create new folders. Only share a directory whose contents this Device may access. The picker limits which projects Fleet opens. It does not sandbox the agent.

1. Create a directory outside any Git checkout, for example with `mkdir -m 700 "$HOME/Fleet Workspaces"`. Run `fleet pair devices` to find the Device ID.
2. Add the entry below to `~/.coding-fleet/settings.json`, preserving other settings. Replace the ID and absolute path. Restart Fleet Server with the same workspace and origin.

```json
{
  "remote": {
    "workspaceDirectories": {
      "DEVICE_ID": "/Users/me/Fleet Workspaces"
    }
  }
}
```

3. Open **Chats → Workspaces → New workspace** on the phone. Enter a folder name and tap **Create and open**. To switch back, tap the workspace name and choose the original project.

Each workspace has separate conversations, Bots and drafts. Switching leaves running work in place. The Device can add up to 64 workspaces. Symbolic links and linked worktrees are excluded. The Host account must own the shared directory and selected folders, with no group or other write permission. Additional workspaces inherit only the Device’s read, chat, create, stop, decision and approval grants. Revoking the pairing also revokes access to these workspaces.

## Return after a network change

The page shows the current snapshot first. If you were reading an older message in the selected Run, Fleet looks back up to three pages for it. Scrolling takes precedence over the saved position. Use **Load earlier messages** to go further, or tap **Latest** or the new-message count to return to the bottom. To browse older messages from another room member, open that member's Run.

Open **More → Host → Connection** for the last stream update, the time to receive the first snapshot of a connection and the last interruption. Updates include heartbeats. These measurements stay in page memory and clear on reload or pairing. **Checking delivery** means Fleet is looking up a receipt. **Queued** means the host accepted the message. Check activity for actual execution progress.

## Address a teammate

In a chat, type `@` to filter teammates and tap an icon, type `@claude ` followed by your request, or tap **＋** and choose one recipient. Check the name and icon beside Send. Each recipient has a separate draft. Ambiguous mentions require an explicit selection. An existing task can be addressed only while the host offers it as a recipient. The Run picker lists installed tools without starting them. When you choose Antigravity for a new Run, Runtime asks `agy models` for the first available Gemini model. If none is available, the Run stays uncreated.

Following [Orca’s group mentions](https://github.com/stablyai/orca/blob/07f7dcd78ebb1114d9e4bf71294f75397a19072b/docs/site/content/docs/bots/index.mdx), a new teammate joins on the first send. This requires **create** and a regular single-workspace chat. Each added agent gets a fresh ask-mode Run. A room supports up to eight Runs including archived members. The phone combines recent messages and replies. Tap the group icons in the header and choose a member for earlier history, live output and decisions. Only the addressed session receives the new message and attachments. To hand off work, share the PR or specific context explicitly. The sessions share host access and the checkout. Use separate worktrees for concurrent edits.

Choose the recipient first, then **＋ → Photos** or **Files**. Attach up to six nonempty files totaling 8 MiB. Send while connected. The browser keeps file data in memory until sent or dismissed. Reloading requires reselecting unsent files. If delivery is unknown after reload, check the receipt and host history before keeping the text as a new draft. The host stores attachments in the Run directory. Image input depends on the native agent, and other files are supplied by host path.

In **Code → Files**, text previews show a line count and fixed line numbers. Common languages get local syntax highlighting. Large or unsupported sources remain readable as plain text.

## Pair a phone with Tailscale

Install [Tailscale](https://tailscale.com/download) on both devices and sign in to the same tailnet. On the host, check that `tailscale status` works as the user who runs Fleet. Enable MagicDNS and HTTPS certificates for your tailnet. From your project directory in an interactive terminal, run:

```sh
fleet serve --tailscale
# In another terminal on the Host
fleet pair --qr --allow read
```

Fleet discovers the device name, starts its loopback gateway and checks the private HTTPS route on port 443. Scan the QR with the phone camera and tap **Connect to Fleet**. Scanning fills the code and clears it from the address bar. A code is valid once for five minutes. Treat the QR and code as secrets. Anyone who can reach the service and scan the QR can claim its permissions.

For a trusted phone that should start chats, send messages and answer ordinary decisions, issue this invitation instead.

```sh
fleet pair --qr --allow chat,create,decision
```

**Full OS account access.** `fleet pair --qr --allow-all` grants every [capability](#grant-control-to-a-trusted-browser) and the workspace Agent policy. This includes shell access, tool approvals, Host maintenance, publication and merge. Check the displayed account, target and policy before sharing the code. The Host's Ask or Auto setting and delivery checks still apply.

**Only give `chat,create` to a trusted device.** In Self mode the device can choose Auto (YOLO) and act as the Host account. This also applies to existing pairings with these grants. Add `--agent-policy` to enforce the displayed Host policy instead. Use `--allow-all` on its own.

Keep the Server terminal open. Issue each code privately with `fleet pair`. Pass `--renew DEVICE_ID` to rotate a valid credential without changing its permissions. Redeem the code in the original paired browser before expiry. A new pairing replaces the old grant and leaves workspace shells running.

- **Missing CLI or signed-out host**. Install the CLI, start the Tailscale app or daemon and run `tailscale up`. Follow the sign-in link and get device approval if your tailnet requires it. Retry the Fleet command. Fleet never installs software, signs in or runs sudo for you.
- **Serve unavailable**. Check `tailscale serve status` and local permissions. Fleet requires a dedicated private origin. It refuses public Funnel on 443 and conflicting routes. It reuses an exact match for the gateway and leaves that rule unchanged when Fleet stops. Otherwise, the foreground Serve rule lasts for this gateway session.
- **Ports and origins**. `--port` changes the loopback port (default 8765). `--tailscale` discovers the primary origin instead of using the configured origin. Omit `--origin` when using it. An explicitly configured second listener remains separate.

## Check one Host on a real phone

Use an isolated test account and a clean, committed Git checkout with Claude installed and signed in. These checks can spend provider quota and terminate test processes. Keep other people's work and real credentials out of the test profile. Pair only a phone you trust with full access to that account.

When testing a checkout of `main`, use Node.js 24+ and the same build in both Host terminals. Run the following in each terminal, substituting the absolute path of your Fleet checkout. This function lasts only for the current shell. Keep the working directory set to the test project.

```sh
fleet_test() { node /absolute/path/to/coding-fleet/bin/fleet.ts "$@"; }
fleet_test serve --help
```

Use `fleet_test` in place of `fleet` below. Use a managed installation for the managed stop, update and rollback checks.

1. Check the Host defaults. For automatic delegation the saved permission must be **Auto**. To set it in a test profile, open `fleet`, use `/mode self` and `/permissions` in a blank chat, send a harmless message and choose **Auto**. From a new blank chat choose `/mode workers`. These preferences apply across projects in the profile. Existing chats keep their settings.
2. From this checkout run `fleet serve --tailscale`. In a second terminal in the same checkout run `fleet pair --qr --allow chat,create,decision,stop,terminal --agent-policy`. Check for **workers** and **auto** in the invitation. Both terminal access and the agent policy confer full OS account access. Keep the QR, code and browser credential private.
3. Scan the code with the phone and tap **Connect to Fleet**. Send a simple question in a new chat on the phone. Open two shells in **More → Terminal**. In each, set a different marker with `export MARK=one` or `export MARK=two`, then change directories in one. Compare `printf '%s %s %s\n' "$$" "$PWD" "$MARK"` and **Identity** before and after reconnects. Confirm there are still zero Runs.
4. Ask the Workers chat for a small, testable repository edit. Verify one linked Run starts and keep it active. Open **Chat details → Technical details** during a reply to record its Conversation and attempt IDs. Choose **Open Run** for linked work. Leave a draft and scroll back. Follow the [six resilience checks](rfcs/0004-fleet-server.md#p21--single-host-checks-required-before-p3) in order. Use **40 cols** and **80 cols** for resize races. Use a separate browser profile for expiry and revocation checks. Redeem `fleet pair --qr --renew DEVICE_ID` in the original browser to test renewal. Reserve Daemon termination for the end in the isolated account.
5. Record the build, phone OS, browser, network change, expected and actual results for each check. Report only whether identifiers matched. Never share a pairing code, token, terminal contents or full network trace. Stop test shells and revoke test grants with `fleet pair revoke DEVICE_ID` when finished.

## Try it locally

Use Fleet v0.6.0 or later. From a source checkout with dependencies installed, substitute `node bin/fleet.ts` for `fleet`. Use the workspace where your Runs live.

```sh
fleet serve --workspace ~/coding-fleet --port 8765
```

Optionally set primary listener defaults in `~/.coding-fleet/settings.json`. For a local gateway use `{"remote":{"port":8765}}`. For a private HTTPS proxy add `"origin":"https://your-host.example"` inside `remote`. Use a file you own that no one else can write. If the gateway refuses it, run `chmod 600 ~/.coding-fleet/settings.json`. The gateway reads it at startup. Explicit `--port` and `--origin` override their respective defaults. Extra listeners still require explicit flags.

Leave that terminal open. In another terminal on the same host, run:

```sh
fleet pair --allow read
```

Open the printed address and enter the code. Each code works once, expires in five minutes and replaces any older unused code for that origin. If the response is lost, check the device list, revoke the unrecognized grant and issue another code.

## Connect a phone

The gateway always listens on IPv4 loopback. Choose one of these private routes.

- With SSH, forward port 8765 on the phone's loopback interface to 127.0.0.1:8765 on the host. Open the printed loopback address on the phone.
- With [Tailscale Serve](https://tailscale.com/kb/1312/serve), use a dedicated private HTTPS origin. Proxy its root to the loopback listener. Start the gateway with the exact browser origin, for example:

```sh
fleet serve --workspace ~/coding-fleet --origin https://aws-dev.example.ts.net
```

Keep the original Host header, Authorization header and unbuffered SSE responses. Pair after choosing the origin. The host rejects unexpected origins and hosts. Never expose the listener publicly. For a Home Screen shortcut, open the plain HTTPS address without a pairing code. In Safari on iPhone, choose **Share → Add to Home Screen** and open Fleet from the new icon. If it asks you to pair, generate a fresh code on the computer and enter it there. The standalone browser may use separate storage. Keep the Server running while using Fleet.

## Use Tailscale and Cloudflare Access together

Keep Tailscale Serve on port 8765. Use a [named Cloudflare Tunnel](https://developers.cloudflare.com/tunnel/) on a separate port for phones using another VPN. [Quick Tunnels](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/) lack SSE support. Cloudflare terminates HTTPS and can see traffic including Fleet credentials. Use this route only if you trust that service.

1. Before routing any traffic, protect the entire dedicated hostname with a Cloudflare Access self-hosted application. Allow only your intended identities. Do not use a bypass policy. Configure the tunnel connector to [validate the Access token](https://developers.cloudflare.com/tunnel/reference/origin-parameters/) for that team and application audience.
2. Replace both example origins below. Stop the old Server with Ctrl+C or your service manager before starting the new one. Use the same workspace and primary origin to retain current grants.

```sh
fleet serve --workspace ~/coding-fleet \
  --port 8765 --origin https://aws-dev.example.ts.net \
  --extra-port 8766 --extra-origin https://fleet.example.com
```

3. Route only the Access-protected hostname to `http://127.0.0.1:8766`. Preserve Host, Origin and Authorization. Disable caching and response buffering. For a locally managed tunnel, the following example shows the ingress section. Replace the placeholders and keep the final catch-all last.

```yaml
ingress:
  - hostname: fleet.example.com
    service: http://127.0.0.1:8766
    originRequest:
      access:
        required: true
        teamName: your-team
        audTag:
          - YOUR_ACCESS_APPLICATION_AUD
  - service: http_status:404
```

4. Check in a private browser that Access requires sign-in before Fleet loads. Sign in, then obtain a fresh code in a second terminal. Verify live updates after pairing. If Access expires, reload to sign in again.

```sh
fleet pair --origin https://fleet.example.com --allow read
```

Without `--origin`, pairing targets the primary listener. Invitations, devices and permissions are separate for each origin. Both show the same workspace. In dual mode, `fleet pair devices` includes each origin. Revoke by device ID from either list. Stopping Fleet Server closes both listeners. Manually configured proxies stay in place. To disable only Cloudflare, disable its tunnel route and retain the Access policy until the hostname is no longer routed.

## Manage access

One Server runs per local user profile. Listing and revocation work while offline. **More → Host** shows the current browser's ID.

```sh
fleet pair devices
fleet pair revoke DEVICE_ID
# Stop the foreground Server with Ctrl+C or stop its service.
```

Revocation ends access and closes live streams for that Device. Shells belong to the workspace and survive revocation, replacement and expiry. On another Device with terminal access, open **More → Terminal** and select the shell. On the Host, open Fleet in the same workspace and use [`/ps`](guide.md#return-to-a-native-terminal). To terminate a shell, choose **Stop** explicitly. Revoking access cannot undo commands that have already run.

Stopping the gateway invalidates outstanding codes and preserves paired devices. Restart with the same workspace and origin to manage those grants again. Credentials expire after 30 days. The Host keeps Device records and credential digests in `~/.coding-fleet/fleet-devices.json`. The browser stores a bearer credential in origin-local storage. Reserve the origin for Fleet, including the loopback port. Other scripts served from that origin could read the credential. Revoke access before reusing the origin.

On startup, Server moves an existing `~/.coding-fleet/remote/grants.json` into place without changing pairings. If the Terminal Daemon is still running, revocations continue to use the original file until a later Server start can move it safely. A work snapshot leaves Device access unchanged. Keep the registry file private. Its parent directory must be owned by your account and must not allow other users or groups to write.

## Grant control to a trusted browser

Run one pairing command on the Host. Unrecognized or repeated grants are rejected. To change access, choose **More → Host → Update pairing**. Revoke lost devices from the Host. Use `--agent-policy` with explicit `chat,create` for work within the displayed workspace, Self or Workers mode, vendor list and permission ceiling. Publication and merge require independent authorization.

```sh
fleet pair --allow read,decision
fleet pair --qr --allow chat,create --agent-policy
fleet pair --allow chat,create,decision,approval
fleet pair --allow chat,decision,stop
fleet pair --qr --allow-all
```

| Grant | On the phone | Boundary |
| --- | --- | --- |
| read | Read Conversations and Runs. | Includes past and future history. |
| create | Start a Conversation or save a Bot profile for this Device. | Requires chat. Allows full OS account access via Auto unless restricted by an explicit policy. Choose only a model offered by an eligible adapter. The phone can open [shared workspaces](#add-workspaces-on-a-paired-phone). It cannot specify an arbitrary path, command or publication policy. |
| chat | Type in the bottom composer. Tap Message beside another eligible participant to switch recipients. Check the @name before sending. | Direct Run messages and new managed Runs require an explicit Workers policy with automatic execution enabled. Queue text for an idle or running Leader or a running Worker. Sending may trigger commands, edits, network activity or paid model use under the Run's existing policy. |
| decision | Tap Answer on an ordinary question and submit an option or a short answer. | The first valid response wins. This cannot authorize tools or governance approvals. |
| approval | Read the command and requester, then choose **Deny** or **Allow once**. | Only a pending native tool request for this Conversation or Run and attempt. This grant gives full OS account access. No session-wide permission, publication or policy changes. |
| stop | Tap Stop and confirm the named participant. | Request interruption of that supervised attempt. Stopping the Leader leaves its Workers running. Check the subsequent state for completion. |
| maintain | Restart Runtime and manage builds. | Installation-wide. Managed mode enables main updates and rollback. |
| code | Browse repository files and diffs. | Can reveal sensitive tracked content. |
| publish | Authorize publication and merge a reviewed PR. | Requires code and current delivery evidence. |
| projects | List and create worktrees and open previews in this workspace. | Pair each workspace separately. In a folder this grant also allows selecting repositories for an isolated multi-repo task. |
| terminal | Manage every shell in this workspace, including existing ones. | Unrestricted OS account access. |
| agents | Check accounts and usage, run configured actions. | A host-configured account switch or CLI update can affect other projects using the same native CLI. Sign in on the host. |

Following [Orca’s phone routing table](https://github.com/stablyai/orca/blob/07f7dcd78ebb1114d9e4bf71294f75397a19072b/src/main/runtime/rpc/server/runtime-rpc-mobile-method-routing.ts), Fleet lists each phone action with its required permission and accepted fields. Unknown actions are denied. Only the local host can issue invitations, list devices or revoke another device. Replacing or revoking a pairing ends its event streams and removes its push subscription. Workspace shells keep running. Never give a device shell access unless you trust it as much as a local login. Fleet checks the grant again after acquiring the Run writer slot. A revocation cannot undo work already admitted. A Chat grant gives a browser substantial control over the agent, including anything the agent can do automatically. Treat free-text decisions as potentially influential instructions too.

Sign in to the native agent on the Host first. Restricted Claude chats use isolated settings. If the phone reports a sign-in issue, check `claude --setting-sources '' auth status` on the Host. Complete sign-in locally with `claude --setting-sources '' auth login` if needed.

### Select a session mode

In a new Conversation or Bot, choose the agent, model and execution mode. Each Bot keeps its selection when its Home opens. Existing Conversations keep their mode on resume. Start a new Conversation to change it. Selecting a mode never changes the Host profile or the Device grant.

| Agent | Ask or limited access | Auto-edit | Auto (YOLO) |
| --- | --- | --- | --- |
| Claude Code | Ask uses isolated settings and native permission requests. | Accept edits and keep other native requests interactive. | Bypass native permission prompts. |
| Codex | Ask opens a read-only sandbox with approvals on request. | Workspace write permits edits and sandboxed commands. | Full access without sandbox prompts. |
| Antigravity (agy) | Default or Plan with terminal sandboxing. | Accept edits in the native session. | Native Auto and Fleet automatic decisions. |
| Pi | No tools disables all tool calls. Read only allows read, grep, find and ls. | Add edit and write. | Also enable Bash. |

With `chat,create` in Self mode, the phone can choose any mode offered by its agent. The default is Ask, or No tools for Pi. Auto lets the agent edit files and run commands without further confirmation. Pairings with an explicit Agent policy still require both an Auto ceiling and the current Host Auto setting for Auto-edit and Auto. Workers keep their separate delegation policy. Approval on the phone needs a separate approval grant. Ask follows native requests and can allow routine operations without prompting.

Pi uses a tool allowlist, with extensions, MCP and project configuration disabled in these Device sessions. Its file tools can access files outside the project under the Host account. Pi does not offer per-command approval here. Antigravity must confirm the selected mode before the first prompt.

Look up the original receipt after a lost response. Check **Activity** for outstanding decisions. Items labeled **on host** require review in the host TUI.

### Review a tool request

Grant `approval` only to trusted browsers. The command can contain sensitive text and allowing it can modify files or run code. This grant applies across the workspace. Browsers without this grant receive a host-only notice for these prompts. Choose **More → Host → Update pairing** to replace an existing grant with a fresh code.

In a Conversation, the phone can answer a one-time command request only when Fleet can show the complete command. Review file edits and requests for additional permissions on the Host. If the Device that sent the message loses access while an approval is pending, Fleet refuses the tool request.

In an ask-mode conversation, a wake from an approval-enabled device prefers Fleet's live leader controller. It can receive native requests without an open TUI. Keep the host online. Open **Activity** and select a Run. Review the command, its requester and any agent-supplied reason. The reason is untrusted text. Approval can permit execution outside the sandbox. A choice applies once to that native prompt. Reload if the response is uncertain and check the current state before acting again. Closing the page cannot cancel a submitted choice.

The agent must supply a clear execution request, a complete single-line command and unique one-time allow and reject options. Unsupported tools, ambiguous commands, commands naming Fleet, explicit Claude sandbox bypasses and approval gates remain on the host. A CLI that cannot offer interactive permission requests may decline the operation itself. Pairing does not change an existing Run's automatic tool policy.

### Delivery after a disconnect

A queued message has a durable receipt. It does not promise the agent has read the message or completed the task. If a reply is lost, the phone asks for the receipt before offering a retry with the same request ID and target. The browser stores chat drafts and queued text in local storage scoped to the pairing. Clear site data before giving someone else this device. After a reload, use **Check delivery**. If the result is still unknown, check host history before clearing the warning. Clearing the warning cannot cancel an in-flight request. Only send a new message if you are sure the original is no longer outstanding.

If the browser reports `Offline` before you send, choose whether to queue that message. Confirmed offline sends drain when the paired page reconnects. Before then, open **Activity** and choose **Return to drafts** to cancel one. Unsent drafts stay editable. If you switch away while Fleet Remote starts a chat, return to **Chats → Check delivery**. A confirmed receipt opens the original Run without sending the first message again.

A decision uses the original gate ID. A stop uses the displayed attempt ID. Neither automatically retargets a later attempt. If the outcome is unclear, check current state before acting again.

The implementation follows Orca's [mutation admission](https://github.com/stablyai/orca/blob/eac10d555a162fec3f5339f96e30cd9df568343d/src/main/runtime/rpc/orchestration/mutations/orchestration-mutation-admission.ts) and [unknown delivery handling](https://github.com/stablyai/orca/blob/eac10d555a162fec3f5339f96e30cd9df568343d/mobile/src/transport/rpc/rpc-delivery-ambiguity.ts). Fleet keeps the message and its receipt in the existing SQLite transaction.

## Maintain a host from the phone

To run a development host that can switch to upstream main, start the managed gateway once. Use a persistent session or your service manager. Keep the launcher installation intact.

```sh
fleet serve --managed --tailscale
```

Existing pairings keep their grants. Replace a pairing with `fleet pair --qr --allow chat,create,decision,approval,stop,maintain,code,publish,projects,agents` to enable these controls on a trusted device.

1. Open **More → Host** to check the Runtime, open shells and running work. **Restart Runtime** works with or without managed mode. Active clients, attached dashboards and supervised work block retirement. A busy host offers to wait up to an hour. You can cancel a pending request.
2. In managed mode, tap **Check main**. Review the target commit before choosing **Install**. The supervisor uses the HTTPS origin of `gtchaos/coding-fleet`, Node 24+, Git and npm on the host. It clones the selected main revision into private storage, checks the SHA again, runs `npm ci --ignore-scripts` and typechecks the candidate. If main moves, check again. This channel trusts the upstream source and dependencies.
3. Server waits for Runtime to be idle. A compatible build reconnects to existing shells. If terminal or grant compatibility is unknown or changes, close the shells and allow the Daemon to drain before switching. The phone reconnects at the same origin. Check the build and result in **More → Host**. Reload for the new web assets.
4. A candidate must start the gateway and answer Runtime status and workspace snapshot requests before the supervisor saves the active build. A startup failure triggers one fallback. **Roll back** switches to the previous build. The initial target named **launcher** is the installation used to start the supervisor.

Managed mode upgrades the gateway and the Runtime it launches. Your project, global CLI, separate installations and their active clients keep their own versions. A build rollback does not reverse database migrations or agent changes. Keep backups. The supervisor also runs in the foreground and needs a live host. A failure of both builds or the network still needs host access.

## Review code and delivery

**More → Code** shows the workspace's tracked changes, committed files and recent commits. Select a governed Run for its integration diff against the plan base. Open **Files** to browse folders or search by path. Back returns to the same list. Files are read from the displayed Git commit. The workspace shows a count of untracked files without their names. **Changes** appears only when there is something to review. Symlinks, untracked files, binary blobs and files over 250,000 bytes are excluded from file browsing. The picker lists at most 5,000 paths. Large diffs are marked as partial. Treat repository data as sensitive.

Live patches and untracked file counts exclude nested registered workspaces. Open each nested workspace through its own pairing. If Fleet cannot verify a nested root, it withholds the live preview. Files already committed to the parent repository remain visible at that revision.

Like [Orca’s mobile PR menu](https://github.com/stablyai/orca/blob/07f7dcd78ebb1114d9e4bf71294f75397a19072b/mobile/src/source-control/review/pull-request/actions/use-pr-tab-menu.ts), Fleet lets the phone open the original GitHub URL. Tap a link in an agent reply to follow it directly. With the **code** grant, a Run with a recorded pull request also shows **GitHub PR**, **Files changed** and **Checks** in the conversation and Code view. Start with **GitHub PR** for the best chance of opening GitHub Mobile. The phone decides which links open in the app. Other links open on the GitHub website. On iOS, [long-press the link and choose Open in GitHub](https://docs.github.com/en/get-started/using-github/github-mobile#managing-universal-links-for-github-mobile-on-ios) to restore app handling. Use your GitHub account there for review and comments. Opening a link never authorizes Fleet to publish or merge.

**Authorize publication once** grants the leader one ready publication for the displayed audit, repository, branches and commit. A leader still needs to publish it. The review panel checks the live PR, CI and unresolved thread count. Use the PR link to read and leave comments on GitHub. **Merge reviewed PR** checks the current Run, local delivery gate, default branch, independent GitHub approval, checks and unresolved discussions before requesting a squash merge at the displayed SHA. The same review rules as automatic follow-up apply. A missing CI result blocks merge. Existing automatic merge monitors keep ownership. If the result is uncertain, check GitHub before retrying.

## Multi-repo tasks from a phone

For a project with several repositories, start `fleet serve --tailscale` in the shared [project folder](guide.md#multi-repo-projects). Run `fleet pair --qr --allow chat,create,projects,code` for the correct origin.

- In **New chat** select the repositories for this task before sending the first message. An empty selection starts a regular chat in the parent folder. New chat drafts keep the selection on this device. If the gateway rolls back to a version without this draft format, reopen the draft after upgrading again. Grant access only to a parent whose contents you trust this device and its agent to access.
- **Projects** allows listing direct clones and selecting them at creation. **Review repositories** uses both **Projects** and **Code**. Choose a repository to compare its worktree with the starting commit and browse files at the current commit. When GitHub reports a matching PR for that branch and head, use its review links for the published changes. Open **Changes** for local edits on top.
- The project conversation cannot authorize publication or merge for any member. Each repository needs its own governed Run for Fleet delivery.

## Use more than one Host

Open each Host's own HTTPS address in a separate browser tab. On each machine, start `fleet serve --tailscale` and run `fleet pair --qr` in another terminal. Add `--allow read` to the pairing command to read Conversations and Runs. Check the address in **More → Host** before acting.

Each site has its own pairing, drafts and notification subscription. To end access on one machine, run `fleet pair devices` and `fleet pair revoke DEVICE_ID` there. Other Hosts keep their connections.

## Projects, shells and agents

For more projects on one machine, configure separate origins and ports in the existing `remote` object of `~/.coding-fleet/settings.json`. Set up private HTTPS routing to the corresponding loopback listeners. Pair each project with `fleet pair --origin https://docs.example.net --qr --allow chat,create,projects,code`. The example uses placeholder hosts and local executables.

```json
{
  "remote": {
    "projects": [
      { "workspace": "/home/me/docs", "origin": "https://docs.example.net", "port": 8767 }
    ],
    "previews": ["https://preview.example.net"],
    "agentCommands": [
      { "tool": "codex", "action": "update", "label": "Codex CLI", "program": "/usr/local/bin/update-codex", "args": [] },
      { "tool": "codex", "action": "switch", "label": "Work", "program": "/usr/local/bin/select-work-account", "args": [] }
    ]
  }
}
```

- **Projects** lists worktrees and can create a new `mobile/NAME` branch from HEAD under the host's Remote worktree directory. Clean up with normal Git worktree tools. Browser previews use a sandboxed frame or open a separate tab on the phone. Use dedicated HTTPS origins reachable from the phone. Sites may block embedding.
- **More → Terminal** lists independent shells. Grant access separately with `fleet pair --qr --allow terminal` only if you trust this device with the entire OS account, including secrets and publication tools. Shell commands execute outside Fleet governance. One controller can type at a time. Detaching or stopping Server preserves the shell. A lost connection releases the writer after at most 15 seconds. The shell can keep running without a viewer. Stop unused shells in **Terminal** to free one of the eight independent shell slots on this profile. Other Devices with terminal access to this workspace can attach to or stop the same shells.

A shell stays tied to the checkout or folder where it started. After `git init`, the local owner can still list and stop earlier folder shells. Devices paired to the new checkout cannot use them. If a running Daemon predates root checks, remote terminal access waits until that Daemon exits. Finish existing shells locally when convenient.

After a minute without output or a controller, the Daemon compresses inactive screen cells in memory. Incoming output or reattachment wakes the same screen. The shell keeps running.

The Daemon checks independent shells every 30 seconds. It stops a shell if its original workspace directory disappears or is replaced, or its home or previously observed Fleet profile disappears, for at least five minutes across checks. A temporary outage or failed permission check resets the confirmation period. Changing directories inside the shell leaves its workspace unchanged. Keep the workspace mounted during long jobs.
- **Agents** checks installed versions, native sign-in readiness, estimated host-wide token usage and the latest known rate limits where available. Account identity and native status output stay private. Sign in locally. Only configured actions appear. The launcher and managed builds of this version share an account maintenance lock. Active Fleet work blocks changes and a switch or update blocks new work. Older installations and native CLIs started outside Fleet do not participate. Use absolute paths to trusted, noninteractive tools under your control, with no credentials in arguments. The phone can choose a configured action but cannot supply its command. Refresh after completion. Verify account identity on the host when needed.

## Activity and notifications

Tap **More → Host → Enable notifications** on a supported secure browser and allow notifications. A service worker receives generic alerts about pending decisions and tasks leaving the running state. On iOS, use the Home Screen app. The gateway samples activity every ten seconds while subscriptions exist. Short transitions may be missed. Push is best effort and requires access to a supported Apple, Google or Mozilla push service. Notification payloads omit project titles, commands, prompts and replies. Keep the private push keys and subscriptions under the Remote directory protected.

## What the phone can see

Read access covers the paired checkout or folder. The header shows the saved workspace name alongside the root when they differ. Saving a workspace keeps the same pairing and running shells. Other checkouts, including linked worktrees, need their own pairing. A checkout grant excludes joint Runs and their linked chat items, replies and reports. Titles, ordinary decision text and chat may contain sensitive information. Only pair trusted browsers. Only devices with approval access see eligible pending commands. Raw logs, full tool payloads and native session metadata stay on the host.

While visible, the page receives changed snapshots over SSE, sampled about every three seconds when idle and more frequently while the selected Leader is active. Live protocol Leaders and background Pi turns can show partial reply text before completion. Reconnecting restores the current preview, if available; the saved reply replaces it when the turn settles. The preview does not include private reasoning or raw tool output. Agent replies render as Markdown without executing HTML or loading embedded images, and the composer stays below the scrolling conversation. Run detail shows up to six recent tool outcomes per participant and the latest 40 user-facing messages and worker results. Scroll up or tap **Load earlier messages** to fetch another 40 without losing your place. For messages longer than 2,000 characters, tap **Show more** to read the full text saved by Fleet and **Show less** to collapse it. Returning from the background or restoring the phone's network fetches fresh state for the same view. `Offline` means any visible snapshot may be stale; `Live` means the page received a fresh snapshot. Viewing does not mark messages read or suppress local notifications. The page keeps no offline Run cache. Optional Web Push works separately.

To verify on a phone, open a Run, switch apps or turn on airplane mode, and advance the Run on the host. Return to the page or restore the network: the same Run should return to `Live` with the latest state. If a send was in flight, check its receipt rather than sending again. Only explicitly queued offline messages send on reconnect. Decisions and approvals require a live request.

The design borrows Orca's [ticket exchange](https://github.com/stablyai/orca/blob/eac10d555a162fec3f5339f96e30cd9df568343d/src/main/runtime/rpc/server/pairing/pairing-ticket-exchange.ts), [device removal](https://github.com/stablyai/orca/blob/eac10d555a162fec3f5339f96e30cd9df568343d/src/main/runtime/rpc/server/pairing/paired-device-removal.ts), [mobile method allowlist](https://github.com/stablyai/orca/blob/eac10d555a162fec3f5339f96e30cd9df568343d/src/main/runtime/rpc/server/runtime-rpc-mobile-method-allowlist.ts) and [subscription recovery](https://github.com/stablyai/orca/blob/eac10d555a162fec3f5339f96e30cd9df568343d/mobile/src/transport/connection/stable-logical-rpc-client.ts) patterns. Fleet uses a single-use exchange, a fixed read projection and fresh snapshots on reconnect.
