## Coding Fleet v0.8.0

### Before you upgrade

**Upgrading from v0.6.x or v0.7.0?** The existing SQLite profile (schema 1) cannot be opened or imported by v0.8.0. Finish active work. On v0.7.0, run `fleet storage backup`. Stop Fleet processes and preserve `~/.coding-fleet` and backups with the old build. Start with a fresh profile, for example in a separate OS account. Running `fleet update` alone will leave the old database unreadable by the new build.

**Development profiles on schemas 13–17** upgrade to schema 18 on first open. Finish shells and native panes with their original build, close older Fleet processes and make sure `lsof` is available. Keep a backup with the matching build. Older builds cannot open upgraded profiles. Run `fleet doctor` after upgrading to preview workspace changes.

Review Device grants first. Terminal access now includes every independent shell in the workspace. New `fleet pair --allow-all` invitations include full OS account access. Use `--allow read,chat,create,decision,stop` for the previous scope.

### What's new

- Start a Conversation, resume it with `/resume` and delegate work to linked Runs. Automations can start work manually or on a schedule.
- Fleet Server replaces `fleet remote`. Run `fleet serve` and pair each old Device again with `fleet pair --qr --allow read` for observation. Open each Host's own Web page and remove `--allow-page-origin` and `--page-origin` from old commands.
- Reconnect to running shells and native panes through `/ps`. Disconnecting a Device leaves the shell running.
- Use `/doctor` or `fleet doctor --json` to check pending work, retained checkouts and conflicting Git locations before the next workspace upgrade. Workspace ownership has not changed in this release.

### First install

Use Node.js 24+, curl and tar on macOS or Linux.

```sh
curl -fsSL https://github.com/gtchaos/coding-fleet/releases/latest/download/install.sh | sh
fleet --version
fleet doctor
```

[Guide](https://github.com/gtchaos/coding-fleet/blob/v0.8.0/docs/guide.md) · [Changelog](https://github.com/gtchaos/coding-fleet/blob/v0.8.0/CHANGELOG.md)
