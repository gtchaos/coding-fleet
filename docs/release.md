## Coding Fleet v0.5.0

### Publish a PR, then ask a colleague to review or merge it

**Upgrading from v0.4.1** — Remove `--notify-feishu` from `fleet pr create`. Publish first, then run `fleet pr notify` for the open PR. Scripts using an interim build should also remove `--notify` and `--mention` from `pr create`.

In Fleet, ask “请在飞书上让老王帮忙合入这个 PR”. Check the channel, recipients and PR link, then choose **Send** or **Cancel**.

In a shell, this command **sends immediately** to the configured group for the current Run’s PR.

```sh
fleet pr notify --channel=feishu --mention=Ada,Lin --request=review
```

Use `--request=merge` to ask a colleague to merge. The request leaves GitHub approvals and merge status unchanged. [Configure member aliases and a group endpoint](https://github.com/gtchaos/coding-fleet/blob/v0.5.0/docs/guide.md#existing-pr-requests) for Feishu/Lark, Slack, Telegram, DingTalk or WeCom. Choose a channel for routine alerts with `/notify --channel=NAME`.

### Return to your draft and find stalled PRs

- Press **←** at an empty prompt to browse agents. **Tab** and **Shift+Tab** switch between **All** and **Needs you**. **Enter** opens the highlighted agent. **→** or **Esc** returns to your original conversation and draft.
- When automatic PR follow-up exhausts its three repair rounds, **Needs you** now flags the leader once. Press **F2** to find the PR that needs manual review. The repair limit and merge checks stay in place.

### Install or update

Run `fleet update` for an existing installation. For a first install on macOS or Linux, use Node.js 24+, curl and tar.

```sh
curl -fsSL https://github.com/gtchaos/coding-fleet/releases/latest/download/install.sh | sh
fleet --version
fleet doctor
```

[Guide](https://github.com/gtchaos/coding-fleet/blob/v0.5.0/docs/guide.md) · [Changelog](https://github.com/gtchaos/coding-fleet/blob/v0.5.0/CHANGELOG.md)
