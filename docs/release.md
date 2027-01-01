## Coding Fleet v1.0.0

### Before you upgrade

**Start with a fresh Fleet profile.** Version 1.0.0 requires SQLite schema 20. It cannot open the v0.8.0 database (schema 18), import earlier profiles or restore their snapshots. `fleet update` replaces the program and leaves the old database in place.

Finish active work. On v0.8.0, run `fleet storage backup` before stopping Fleet processes. Keep the old build, `~/.coding-fleet`, backups and checkouts together so you can return to them. Use a separate OS account to try v1.0.0 without changing the old profile.

Pair Devices again on a fresh profile. If you retain a Device registry, the first new or upgraded Git grant converts it to format 2. Older Servers cannot read that format. Existing shells on a Daemon without root checks remain available locally. Remote shell access waits for that Daemon to exit. See the [Server upgrade notes](https://github.com/gtchaos/coding-fleet/blob/v1.0.0/docs/remote.md).

### What's new

- Switch workspaces with `/workspace` or Ctrl+X W. Keep drafts in this window, browse sessions by tool and find pending decisions with `/activity`.
- Use Tab in `/resume` to search the current workspace, its Project or the entire local profile.
- Reuse Run names in different workspaces. Fleet uses the Run ID for storage and default branch names. Find exact paths and branches in `fleet history --json`.
- Web identifies the paired root. A checkout pairing excludes other worktrees, joint Runs and their linked replies. Saving a workspace keeps active shells running.

### First install

Use Node.js 24+, curl and tar on macOS or Linux.

```sh
curl -fsSL https://github.com/gtchaos/coding-fleet/releases/latest/download/install.sh | sh
fleet --version
fleet doctor
```

[Guide](https://github.com/gtchaos/coding-fleet/blob/v1.0.0/docs/guide.md) · [Changelog](https://github.com/gtchaos/coding-fleet/blob/v1.0.0/CHANGELOG.md)
