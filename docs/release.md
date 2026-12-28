## Coding Fleet v0.6.0

**Before upgrading from v0.5.0 or another JSON build, finish active Runs with your current version.** Fleet now stores Runs in SQLite. It does not import old JSON Runs. Use `/resume` to reopen a saved SQLite Run.

### Follow a Run from your phone

Open [Fleet Remote](https://github.com/gtchaos/coding-fleet/blob/v0.6.0/docs/remote.md) in a phone browser through Tailscale Serve, SSH or a Cloudflare Tunnel protected by Access. You can keep Tailscale and Cloudflare active together. Pair each address separately.

- Start with read-only access to Runs, agent activity, recent tool outcomes and pending requests.
- Grant trusted devices permission to chat with a leader or worker, start a conversation, answer ordinary decisions or stop a specific attempt. Chat can cause agents to edit files and run commands.
- Enable `approval` separately to allow a supported command once or deny it. Governance and publication approvals stay on the host.

The shared local Runtime keeps agents working when you close the browser or disconnect the dashboard.

### Changes in the terminal

- Choose permissions before your first message. Use `/agents` to switch conversations, `/model` to configure a new chat and `/notify` to test alerts.
- Compare project and global token history in `/usage`. Open `fleet report` in a Run to inspect review and check evidence for the branch commit.
- Use Command Center (← at an empty prompt) in place of `/team` and `/sidebar`. Stop a terminal from `/ps` instead of `/stop` and sign out through the native CLI instead of `/logout`.

Fleet now ships under the [MIT License](https://github.com/gtchaos/coding-fleet/blob/v0.6.0/LICENSE) with third-party notices.

### Install or update

Run `fleet update` for an existing installation. For a first install on macOS or Linux, use Node.js 24+, curl and tar.

```sh
curl -fsSL https://github.com/gtchaos/coding-fleet/releases/latest/download/install.sh | sh
fleet --version
fleet doctor
```

[Guide](https://github.com/gtchaos/coding-fleet/blob/v0.6.0/docs/guide.md) · [Changelog](https://github.com/gtchaos/coding-fleet/blob/v0.6.0/CHANGELOG.md)
