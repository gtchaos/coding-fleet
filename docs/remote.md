# Fleet Remote

[User guide](guide.md) · [Gateway architecture](design.md#fleet-remote)

Check saved Runs from a trusted phone browser. Pairing defaults to **Observe**. The host can also grant new conversations, messaging, ordinary decisions, one-time command approvals and stopping individual attempts. Governance approvals, publication controls and session recovery stay on the host. Closing the page or stopping the gateway leaves the Runtime and agents alone.

## Pair a phone with Tailscale

Install [Tailscale](https://tailscale.com/download) on both devices and sign in to the same tailnet. On the host, check that `tailscale status` works as the user who runs Fleet. Enable MagicDNS and HTTPS certificates for your tailnet. From your project directory in an interactive terminal, run:

```sh
fleet remote serve --tailscale
```

Fleet discovers the device name, starts its loopback gateway and checks the private HTTPS route on port 443. Scan the QR with the phone camera and tap **Connect to Fleet**. Scanning fills the code and clears it from the address bar. A code is valid once for five minutes. Treat the QR and code as secrets. Anyone who can reach the service and scan the QR can claim its permissions.

The default is read-only. For a trusted phone that should start chats, send messages and answer ordinary decisions, use the following command instead:

```sh
fleet remote serve --tailscale --allow chat,create,decision
```

For a trusted browser that needs every mobile permission, use `fleet remote serve --tailscale --allow-all`. This includes one-time tool approvals and stopping attempts. Publication and governance decisions stay on the host. Choose either `--allow` or `--allow-all`.

Keep that terminal open. To issue a fresh QR or change permissions, run `fleet remote pair --qr` in another terminal and specify the desired [grants](#grant-control-to-a-trusted-browser) again. Redirected startup output omits invitations to keep them out of service logs. Run the pairing command in a private terminal. A browser with a valid pairing will ask to update its access. If its previous grant has expired, confirm the new pairing again.

- **Missing CLI or signed-out host**. Install the CLI, start the Tailscale app or daemon and run `tailscale up`. Follow the sign-in link and get device approval if your tailnet requires it. Retry the Fleet command. Fleet never installs software, signs in or runs sudo for you.
- **Serve unavailable**. Check `tailscale serve status` and local permissions. Fleet requires a dedicated private origin. It refuses public Funnel on 443 and conflicting routes. It reuses an exact match for the gateway and leaves that rule unchanged when Fleet stops. Otherwise, the foreground Serve rule lasts for this gateway session.
- **Ports and origins**. `--port` changes the loopback port (default 8765). `--tailscale` discovers the primary origin instead of using the configured origin. Omit `--origin` when using it. An explicitly configured second listener remains separate.

## Try it locally

Use Fleet v0.6.0 or later. From a source checkout with dependencies installed, substitute `node bin/fleet.ts` for `fleet`. Use the workspace where your Runs live.

```sh
fleet remote serve --workspace ~/coding-fleet --port 8765
```

Optionally set primary listener defaults in `~/.coding-fleet/settings.json`. For a local gateway use `{"remote":{"port":8765}}`. For a private HTTPS proxy add `"origin":"https://your-host.example"` inside `remote`. Use a file you own that no one else can write. If the gateway refuses it, run `chmod 600 ~/.coding-fleet/settings.json`. The gateway reads it at startup. Explicit `--port` and `--origin` override their respective defaults. Extra listeners still require explicit flags.

Leave that terminal open. In another terminal on the same host, run:

```sh
fleet remote pair
```

Open the printed address and enter the code. Each code works once, expires in five minutes and replaces any older unused code for that origin. If the response is lost, check the device list, revoke the unrecognized grant and issue another code.

## Connect a phone

The gateway always listens on IPv4 loopback. Choose one of these private routes.

- With SSH, forward port 8765 on the phone's loopback interface to 127.0.0.1:8765 on the host. Open the printed loopback address on the phone.
- With [Tailscale Serve](https://tailscale.com/kb/1312/serve), use a dedicated private HTTPS origin. Proxy its root to the loopback listener. Start the gateway with the exact browser origin, for example:

```sh
fleet remote serve --workspace ~/coding-fleet --origin https://aws-dev.example.ts.net
```

Keep the original Host header, Authorization header and unbuffered SSE responses. Pair after choosing the origin. The host rejects unexpected origins and hosts. Never expose the listener publicly. Add the page to the home screen if your browser supports it. A standalone browser profile may require its own pairing.

## Use Tailscale and Cloudflare Access together

Keep Tailscale Serve on port 8765. Use a [named Cloudflare Tunnel](https://developers.cloudflare.com/tunnel/) on a separate port for phones using another VPN. [Quick Tunnels](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/) lack SSE support. Cloudflare terminates HTTPS and can see traffic including Fleet credentials. Use this route only if you trust that service.

1. Before routing any traffic, protect the entire dedicated hostname with a Cloudflare Access self-hosted application. Allow only your intended identities. Do not use a bypass policy. Configure the tunnel connector to [validate the Access token](https://developers.cloudflare.com/tunnel/reference/origin-parameters/) for that team and application audience.
2. Replace both example origins below. Stop the old gateway with `fleet remote stop` before starting the new one. Use the same workspace and primary origin to retain existing Tailscale grants.

```sh
fleet remote serve --workspace ~/coding-fleet \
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
fleet remote pair --origin https://fleet.example.com
```

Without `--origin`, pairing targets the primary listener. Invitations, devices and permissions are separate for each origin. Both show the same workspace. In dual mode, `remote devices` includes each origin. Revoke by device ID from either list. Stopping Fleet Remote closes both listeners. Manually configured proxies stay in place. To disable only Cloudflare, disable its tunnel route and retain the Access policy until the hostname is no longer routed.

## Manage access

One gateway runs per local user profile. The commands below talk to the running gateway over a private Unix socket. The Device tab shows the current browser's ID.

```sh
fleet remote devices
fleet remote revoke DEVICE_ID
fleet remote stop
```

Revocation closes live streams. Stopping the gateway invalidates outstanding codes and preserves paired devices. Restart with the same workspace and origin to manage those grants again. Credentials expire after 30 days. The host keeps digests under `~/.coding-fleet/remote`. The browser stores a bearer credential in origin-local storage. Reserve the origin for Fleet, including the loopback port. Other scripts served from that origin could read the credential. Revoke access before reusing the origin.

## Grant control to a trusted browser

Run one pairing command on the host. Use a comma-separated subset of the grants below. Unrecognized or repeated grants are rejected. Existing devices retain their original grants, including read-only devices from earlier builds. To change access on a trusted browser, choose **Device → Update pairing**. A valid new code replaces the old credential and grants in one write. Revoke lost devices from the host.

```sh
fleet remote pair --allow decision
fleet remote pair --allow chat,create,decision,approval
fleet remote pair --allow chat,decision,stop
fleet remote pair --qr --allow-all
```

| Grant | On the phone | Boundary |
| --- | --- | --- |
| create | Tap **New chat**, choose an installed agent and send the first message. | Requires chat. Creates a fresh Run with the ask policy. The phone cannot set a model, command, publication policy or workspace. |
| chat | Type in the bottom composer. Tap Message beside another eligible participant to switch recipients. Check the @name before sending. | Queue text for an idle or running Leader or a running Worker. Sending may trigger commands, edits, network activity or paid model use under the Run's existing policy. |
| decision | Tap Answer on an ordinary question and submit an option or a short answer. | The first valid response wins. This cannot authorize tools or governance approvals. |
| approval | Read the command and requester, then choose **Deny** or **Allow once**. | Only a pending native command request for this Run and attempt. No session-wide permission, publication or policy changes. |
| stop | Tap Stop and confirm the named participant. | Request interruption of that supervised attempt. Stopping the Leader leaves its Workers running. Check the subsequent state for completion. |

The gateway accepts no terminal, PID, environment, filesystem path or arbitrary Runtime method from the browser. Fleet checks the grant again after acquiring the Run writer slot. A revocation cannot undo work already admitted. A Chat grant gives a browser substantial control over the agent, including anything the agent can do automatically. Treat free-text decisions as potentially influential instructions too.

New chat lists installed CLI adapters that can launch without extra model or provider parameters. Sign in on the host first. Selecting a tool does not launch it. The first message uses the same launch receipt as a keyed local start. A matching retry opens the same Run. Check the **Needs you** tab for outstanding decisions. Items labeled **on host** require review in the host TUI.

### Review a tool request

Grant `approval` only to trusted browsers. The command can contain sensitive text and allowing it can modify files or run code. This grant applies across the workspace. Browsers without this grant receive a host-only notice for these prompts. Choose **Device → Update pairing** to replace an existing grant with a fresh code.

In an ask-mode conversation, a wake from an approval-enabled device prefers Fleet's live leader controller. It can receive native requests without an open TUI. Keep the host online. Open **Needs you** and select a Run. Review the command, its requester and any agent-supplied reason. The reason is untrusted text. Approval can permit execution outside the sandbox. A choice applies once to that native prompt. Reload if the response is uncertain and check the current state before acting again. Closing the page cannot cancel a submitted choice.

The agent must supply a clear execution request, a complete single-line command and unique one-time allow and reject options. Unsupported tools, ambiguous commands, commands naming Fleet, explicit Claude sandbox bypasses and approval gates remain on the host. A CLI that cannot offer interactive permission requests may decline the operation itself. Pairing does not change an existing Run's automatic tool policy.

### Delivery after a disconnect

A queued message has a durable receipt. It does not promise the agent has read the message or completed the task. If a reply is lost, the phone asks for the receipt before offering a retry with the same request ID and target. The browser keeps drafts in memory and the pending request ID in tab storage. After a reload, use **Check delivery**. If the result is still unknown, check host history before clearing the warning. Clearing the warning cannot cancel an in-flight request. Only send a new message if you are sure the original is no longer outstanding.

If the browser reports `Offline` before you send, Fleet Remote keeps the draft editable and does not submit it. Reconnecting does not send it automatically. If you switch away while Fleet Remote starts a chat, return to **Runs → Check delivery**. A confirmed receipt opens the original Run without sending the first message again.

A decision uses the original gate ID. A stop uses the displayed attempt ID. Neither automatically retargets a later attempt. If the outcome is unclear, check current state before acting again.

The implementation follows Orca's [mutation admission](https://github.com/stablyai/orca/blob/eac10d555a162fec3f5339f96e30cd9df568343d/src/main/runtime/rpc/orchestration/mutations/orchestration-mutation-admission.ts) and [unknown delivery handling](https://github.com/stablyai/orca/blob/eac10d555a162fec3f5339f96e30cd9df568343d/mobile/src/transport/rpc/rpc-delivery-ambiguity.ts). Fleet keeps the message and its receipt in the existing SQLite transaction.

## What the phone can see

All saved Runs in the selected workspace are visible, including other worktrees sharing the Git common directory. Titles, ordinary decision text and chat may contain sensitive information. Only pair trusted browsers. Only devices with approval access see eligible pending commands. Raw logs, full tool payloads and native session metadata stay on the host.

While visible, the page receives changed snapshots over SSE, sampled about every three seconds when idle and more frequently while the selected Leader is active. Live protocol Leaders and background Pi turns can show partial reply text before completion. Reconnecting restores the current preview, if available; the saved reply replaces it when the turn settles. The preview does not include private reasoning or raw tool output. Agent replies render as Markdown without executing HTML or loading embedded images, and the composer stays below the scrolling conversation. Run detail shows up to six recent tool outcomes per participant and the latest 40 user-facing messages and worker results. Scroll up or tap **Load earlier messages** to fetch another 40 without losing your place. For messages longer than 2,000 characters, tap **Show more** to read the full text saved by Fleet and **Show less** to collapse it. Returning from the background or restoring the phone's network fetches fresh state for the same view. `Offline` means any visible snapshot may be stale; `Live` means the page received a fresh snapshot. Viewing does not mark messages read or suppress local notifications. There is no background push or offline Run cache.

To verify on a phone, open a Run, switch apps or turn on airplane mode, and advance the Run on the host. Return to the page or restore the network: the same Run should return to `Live` with the latest state. If a send was in flight, check its receipt rather than sending again. Reconnecting only refreshes the view; it does not resend chat, decisions, or approvals.

The design borrows Orca's [ticket exchange](https://github.com/stablyai/orca/blob/eac10d555a162fec3f5339f96e30cd9df568343d/src/main/runtime/rpc/server/pairing/pairing-ticket-exchange.ts), [device removal](https://github.com/stablyai/orca/blob/eac10d555a162fec3f5339f96e30cd9df568343d/src/main/runtime/rpc/server/pairing/paired-device-removal.ts), [mobile method allowlist](https://github.com/stablyai/orca/blob/eac10d555a162fec3f5339f96e30cd9df568343d/src/main/runtime/rpc/server/runtime-rpc-mobile-method-allowlist.ts) and [subscription recovery](https://github.com/stablyai/orca/blob/eac10d555a162fec3f5339f96e30cd9df568343d/mobile/src/transport/connection/stable-logical-rpc-client.ts) patterns. Fleet uses a single-use exchange, a fixed read projection and fresh snapshots on reconnect.
