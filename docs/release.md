Coding Fleet now ships as one portable TypeScript archive for macOS and Linux. Requires Node.js 24+, Git, curl and tar. No npm package or background service is required.

```sh
curl -fsSL https://github.com/gtchaos/coding-fleet/releases/latest/download/install.sh | sh
fleet --version
fleet doctor
```

For existing release installations run `fleet update`. The installer verifies the SHA-256 digest and switches the active release only after a successful startup check. Source checkouts are left untouched.

This release is about leaving a Run alone. The leader keeps working after you close the dashboard, Fleet notifies you when a task finishes or the Run needs you, and reopening it shows what happened while you were away. `fleet notify` chooses where notifications go: the desktop, Feishu, DingTalk, WeCom, Slack, Telegram or your own command. The dashboard is rebuilt on pi-tui, keeps multi-line messages whole and uses plain words. The preview features remain: cross-provider handoff, login-aware session recovery, verification repair and opt-in Antigravity ACP support. See the [README](https://github.com/gtchaos/coding-fleet#readme) for details.
