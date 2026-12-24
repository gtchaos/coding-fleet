Coding Fleet ships as one portable TypeScript archive for macOS and Linux. Requires Node.js 24+, Git 2.38+, curl and tar. No npm package or background service is required.

```sh
curl -fsSL https://github.com/gtchaos/coding-fleet/releases/latest/download/install.sh | sh
fleet --version
fleet doctor
```

For existing release installations run `fleet update`. The installer verifies the SHA-256 digest and switches the active release only after a successful startup check. Source checkouts are left untouched.

### Highlights in v0.3.0

- **Unattended delivery**: `--permissions auto` is now the default (keep `--permissions ask` for interactive approval), and `--publish draft|ready` authorizes Run-level PR publication at startup once `fleet gate` passes. Fleet never merges a PR.
- **ACP v1 & cross-vendor support**: `agy` uses ACP by default, Gemini CLI has opt-in `--transport acp`, and Kimi, Qwen Code and Cursor are registered over ACP (protocol-fixture verified). ACP now queues permission requests sequentially, honours `$/cancel_request`, fails closed on unwithdrawn pending permissions, tolerates non-protocol stdout banners and classifies auth/quota errors.
- **Lifecycle & governance hardening**: atomic dispatch worktree reservation, reboot-aware write-lock recovery, `fleet stop` settlement for exited controllers, three-in-a-row failure breaker, `fleet finish` commit-tree integration, single-Git-listing status reachability and modularized store/CLI layers.
- **Dashboard & TUI**: numeric decision picks, PgUp/PgDn/Home/End roster paging, terminal-accurate emoji width, consolidated `read.json` markers, cached log parsing and unified `attention` (`Needs You`) hints.

See the [README](https://github.com/gtchaos/coding-fleet#readme) and [CHANGELOG](https://github.com/gtchaos/coding-fleet/blob/main/CHANGELOG.md) for full details.
