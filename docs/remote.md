# Fleet Remote

Check saved Runs from a trusted phone browser. This development build supports **Observe** only. Use the host TUI to send instructions, answer decisions, stop work and approve tools. Closing the page or stopping the gateway leaves the Runtime and agents alone.

## Try it locally

Run these commands from the development checkout with dependencies installed. Use the workspace where your Runs live.

```sh
node bin/fleet.ts remote serve --workspace ~/coding-fleet --port 8765
```

Leave that terminal open. In another terminal in the same checkout, run:

```sh
node bin/fleet.ts remote pair
```

Open the printed address and enter the code. Each code works once, expires in five minutes and replaces any older unused code. If the response is lost, check the device list, revoke the unrecognized grant and issue another code.

## Connect a phone

The gateway always listens on IPv4 loopback. Choose one of these private routes.

- With SSH, forward port 8765 on the phone's loopback interface to 127.0.0.1:8765 on the host. Open the printed loopback address on the phone.
- With [Tailscale Serve](https://tailscale.com/kb/1312/serve), use a dedicated private HTTPS origin. Proxy its root to the loopback listener. Start the gateway with the exact browser origin, for example:

```sh
node bin/fleet.ts remote serve --workspace ~/coding-fleet --origin https://aws-dev.example.ts.net
```

Keep the original Host header, Authorization header and unbuffered SSE responses. Pair after choosing the origin. The host rejects unexpected origins and hosts. Never expose the listener publicly. Add the page to the home screen if your browser supports it. A standalone browser profile may require its own pairing.

## Manage access

One gateway runs per local user profile. The commands below talk to the running gateway over a private Unix socket. The Device tab shows the current browser's ID.

```sh
node bin/fleet.ts remote devices
node bin/fleet.ts remote revoke DEVICE_ID
node bin/fleet.ts remote stop
```

Revocation closes live streams. Stopping the gateway invalidates outstanding codes and preserves paired devices. Restart with the same workspace and origin to manage those grants again. Credentials expire after 30 days. The host keeps digests under `~/.coding-fleet/remote`. The browser stores a bearer credential in origin-local storage. Reserve the origin for Fleet, including the loopback port. Other scripts served from that origin could read the credential. Revoke access before reusing the origin.

## What the phone can see

All saved Runs in the selected workspace are visible, including other worktrees sharing the Git common directory. Titles, ordinary decision text and chat may contain sensitive information. Only pair trusted browsers. Tool permissions and approval requests show a local review prompt. Raw logs, tool arguments and native session metadata stay on the host.

While visible, the page receives changed snapshots over SSE, sampled every three seconds. Run detail shows up to six recent tool outcomes per participant and up to 40 user-facing messages and worker results from the last 120 events. Each message is limited to 2,000 characters. Reopening a page fetches fresh state. Viewing does not mark messages read or suppress local notifications. There is no background push or offline Run cache.

The design borrows Orca's [ticket exchange](https://github.com/stablyai/orca/blob/eac10d555a162fec3f5339f96e30cd9df568343d/src/main/runtime/rpc/server/pairing/pairing-ticket-exchange.ts), [device removal](https://github.com/stablyai/orca/blob/eac10d555a162fec3f5339f96e30cd9df568343d/src/main/runtime/rpc/server/pairing/paired-device-removal.ts), [mobile method allowlist](https://github.com/stablyai/orca/blob/eac10d555a162fec3f5339f96e30cd9df568343d/src/main/runtime/rpc/server/runtime-rpc-mobile-method-allowlist.ts) and [subscription recovery](https://github.com/stablyai/orca/blob/eac10d555a162fec3f5339f96e30cd9df568343d/mobile/src/transport/connection/stable-logical-rpc-client.ts) patterns. Fleet uses a single-use exchange, a fixed read projection and fresh snapshots on reconnect.
