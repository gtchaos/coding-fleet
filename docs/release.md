## Coding Fleet v0.7.0

**Leave a team running and come back to finished work.** This release makes the shared Runtime carry a Run through outages, dead processes and slow repositories without a dashboard open.

- A leader cut off by a provider outage, a time limit or a dead process continues the same session after a short pause, up to three times in a row. Sign-in and quota problems still wait for you.
- When the process behind a worker, a check or an audit dies, the leader hears about it and recovers the work. A finished worker's result survives a busy Run and a Runtime that dies while taking it.
- Audits and verification checks run in the background and wake the leader with the result, so a shell time limit can't cut them off.
- A leader that stops with a step left gets one reminder. A task out of attempts no longer holds up independent tasks.
- Automatic PR follow-up survives GitHub outages and lasts seven days. A merge conflict alerts you.

### Storage and recovery

Fleet backs up its database every day. Open `/storage` to see usage, restore a backup, export read-only history or archive old conversations. See the [guide](https://github.com/gtchaos/coding-fleet/blob/v0.7.0/docs/guide.md#storage-and-recovery).

### Install or update

Run `fleet update` for an existing installation. For a first install on macOS or Linux, use Node.js 24+, curl and tar.

```sh
curl -fsSL https://github.com/gtchaos/coding-fleet/releases/latest/download/install.sh | sh
fleet --version
fleet doctor
```

[Guide](https://github.com/gtchaos/coding-fleet/blob/v0.7.0/docs/guide.md) · [Changelog](https://github.com/gtchaos/coding-fleet/blob/v0.7.0/CHANGELOG.md)
