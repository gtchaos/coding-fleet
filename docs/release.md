## Coding Fleet v0.6.1

**Set up alerts again after upgrading.** Fleet now stores permissions and notification preferences in the shared SQLite profile. It ignores old preferences in `~/.coding-fleet/settings.json`. Keep host settings such as the gateway port and origin there.

- Choose permissions again when you start your next new chat.
- Open `/notify` to configure Run alerts. The default is desktop notifications. Fleet encrypts saved destinations. Environment overrides still work.
- Manage PR groups and contact aliases under each webhook. Send a test explicitly and inspect the latest 100 delivery attempts.

If you are upgrading from v0.5.0 or another JSON build, finish active Runs first. Fleet does not import JSON Runs.

### Install or update

Run `fleet update` for an existing installation. For a first install on macOS or Linux, use Node.js 24+, curl and tar.

```sh
curl -fsSL https://github.com/gtchaos/coding-fleet/releases/latest/download/install.sh | sh
fleet --version
fleet doctor
```

[Guide](https://github.com/gtchaos/coding-fleet/blob/v0.6.1/docs/guide.md) · [Changelog](https://github.com/gtchaos/coding-fleet/blob/v0.6.1/CHANGELOG.md)
