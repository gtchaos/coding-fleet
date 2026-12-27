# Coding Fleet

**Your agents. One terminal.**

Ask one coding agent a question or let it split a task across your local agents. Coding Fleet keeps their sessions in one terminal, gives each worker a Git worktree and checks the exact commit you want to publish.

[Install](#install) · [Guide](docs/guide.md) · [Commands](docs/guide.md#chat-commands) · [Notifications](docs/guide.md#notifications) · [Design](docs/design.md) · [Changelog](CHANGELOG.md)

![Fleet startup screen with three blue jets in formation and an empty prompt on the main branch](docs/images/welcome.png)

*Preview from main. The latest release may have a different interface. See [Unreleased](CHANGELOG.md#unreleased).*

## Install

Install with Node.js 24+, curl and tar on macOS or Linux. Open Fleet in any trusted folder. Sign in to a [coding agent](#components) to chat. Team worktrees, audits and delivery require Git 2.38+ and a repository with a commit.

```sh
curl -fsSL https://github.com/gtchaos/coding-fleet/releases/latest/download/install.sh | sh
fleet doctor
fleet
```

The installer links the [Fleet skill](skills/fleet/SKILL.md) into each installed agent's own folder and names the agents it linked. Install with `FLEET_SKILLS=skip` to leave them untouched, or run `fleet skills remove` later.

The installer tracks the [stable release](https://github.com/gtchaos/coding-fleet/releases/latest). To try the interface shown above, [run from source](#development).

**Before sending a task**, review [permissions](docs/guide.md#permissions). Fleet defaults to `--permissions auto`. Agents can run commands, edit files and use paid quota. Use trusted code and agents. See [what Fleet can enforce](docs/design.md#what-does-fleet-trust).

## Work with your team

![Fleet Command Center showing Claude and Codex fixing checkout in parallel while the user sends a follow-up to the backend worker](docs/images/workspace.svg)

*Example session with simulated agent replies.*

| In Fleet | What happens |
| --- | --- |
| Press **←** at an empty prompt | See who's working, which tasks are blocked and who needs you. |
| `@backend Test retries` | Send a task directly to an existing worker. Type `@leader` to return. |
| `@claude` | Open Claude Code or [reconnect to its terminal](docs/guide.md#return-to-a-native-terminal). **Ctrl+X** then **F** returns to Fleet. |
| `/resume` | Reopen a conversation. Managed tasks can keep running while Fleet is closed. |
| `/notify` | Check where alerts go. [Set up desktop alerts, chat webhooks or Telegram](docs/guide.md#notifications). |

## Feishu PR review requests

Add a custom bot to the review group with the group administrator’s permission. Check that the bot can post and that group policy permits any requested @all. A successful webhook response cannot confirm who received a mention.

Set the webhook in your local environment before launching Fleet. It applies across repositories. Keep it out of chat, command arguments and version control. Only use it with trusted agents and child processes that inherit the environment.

```sh
export FLEET_FEISHU_WEBHOOK="$FEISHU_WEBHOOK_URL"
export FLEET_FEISHU_MEMBERS='{"Ada":"ou_example1","Lin":"ou_example2"}'
export FLEET_FEISHU_DEFAULT_MENTION=none
```

Use the bot webhook at `https://open.feishu.cn/open-apis/bot/v2/hook/…`. The optional JSON map associates aliases with group members’ Feishu open IDs. The optional default is `none` or `all` and falls back to no mentions when unset.

Ask the leader “After creating the PR, request review in Feishu and mention Ada and Lin.” For an authorized publication on `main`, use `fleet pr create --notify=feishu --mention=Ada,Lin`. Check `fleet pr create --help` for the flags in your installed version.

Use `--mention=all` for everyone or `--mention=none` for no mentions. Omit `--mention` to use the configured default. An unknown name cancels the notification.

Creation sends once after confirmed publication. Reuse, repairs and uncertain creation skip the message.

For an **existing PR**, ask “请 Ada 再 Review 一下这个 PR” or “请 Lin 帮忙合入 #42”. Check the Feishu group mention, request and PR link, then choose **Send**. Fleet leaves GitHub approval and merging to your colleague. [CLI examples](docs/guide.md#existing-pr-requests)

PR requests are separate from `/notify` alerts. Fleet reports the Feishu outcome separately and never retries automatically.

## How it works

![The TUI and CLI share a local runtime that coordinates native agents. Checks, independent review and authorization govern publication of the integrated commit.](docs/images/architecture.svg)

[Follow a checkout bug from two parallel fixes to one reviewed commit](docs/design.md#one-checkout-bug-two-workers).

## Components

| Layer | What it uses |
| --- | --- |
| Terminal | [Pi TUI](https://github.com/earendil-works/pi/tree/main/packages/tui) for chat. [`@lydell/node-pty` and `@xterm/headless`](package.json) for native panes. |
| Agents | [Native CLIs and ACP](src/agents/adapters.ts) for Codex, Claude Code, Gemini CLI, Antigravity, Pi, OpenCode, Kimi, Qwen and Cursor. |
| Local coordination | [TypeScript on Node.js](src/orchestration), Git worktrees and local files. No database setup. |
| GitHub delivery | [GitHub CLI](src/integrations/github.ts) (`gh`) for optional PR operations. |

## Development

From a checkout of `main`, try the latest code without replacing your installed version.

```sh
npm ci --ignore-scripts
./bin/fleet.ts
```

[Tests and setup](docs/development.md) · [Contributor guide](AGENTS.md) · [Apache 2.0](LICENSE)
