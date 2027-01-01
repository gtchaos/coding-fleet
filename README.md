# Coding Fleet

**Your agents. One terminal.**

Ask one coding agent a question or let it split a task across your local agents. Coding Fleet keeps their sessions in one terminal, gives each worker a Git worktree and checks the exact commit you want to publish.

[Install](#install) · [Guide](docs/guide.md) · [Multi-repo projects](docs/guide.md#multi-repo-projects) · [Commands](docs/guide.md#chat-commands) · [Notifications](docs/guide.md#notifications) · [Fleet Server](docs/remote.md) · [Design](docs/design.md) · [Changelog](CHANGELOG.md)

![Codex assigns two Claude Code tasks to fix duplicate orders. The first commit passes review. A follow-up fails review despite passing all 15 tests.](docs/images/checkout.svg)

*Four moments from a local run on a development build. The first fix passed review. On the follow-up, all 15 tests passed, but Codex found a way to bypass the cart check. Nothing was published.*

[Startup screen](docs/images/welcome.png) · [Release notes](CHANGELOG.md)

## Install

**Upgrading from v0.6.x or v0.7.0?** The existing SQLite profile (schema 1) cannot be opened or imported by v0.8.0. Finish active work. On v0.7.0, run `fleet storage backup`. Stop Fleet processes and preserve `~/.coding-fleet` and backups with the old build. Start with a fresh profile, for example in a separate OS account. Running `fleet update` alone will leave the old database unreadable by the new build.

**Building from main?** Use a fresh Fleet profile. This branch creates schema 20 and refuses older databases and snapshots. Keep existing work and backups with their matching build. Use a separate OS account to try the new build without disturbing active work. Running `fleet update` alone will not convert an existing profile.

Each workspace has its own Run names and launch keys. Two linked worktrees can each have a Run called `demo`. Each Run uses its ID for storage. An explicit integration branch still belongs to one Run across the whole repository. Use `/doctor` to check saved work and missing or replaced directories.

Install with Node.js 24+, curl and tar on macOS or Linux. Open Fleet in any trusted folder. Sign in to a [coding agent](#components) to chat. Team worktrees, audits and delivery require Git 2.38+ and a repository with a commit.

```sh
curl -fsSL https://github.com/gtchaos/coding-fleet/releases/latest/download/install.sh | sh
fleet
```

The installer links the [Fleet skill](skills/fleet/SKILL.md) into each installed agent's own folder and names the agents it linked. Install with `FLEET_SKILLS=skip` to leave them untouched, or run `fleet skills remove` later.

The installer tracks the [stable release](https://github.com/gtchaos/coding-fleet/releases/latest). **Upgrading from v0.5.0 or earlier?** Finish active Runs first. Fleet now uses SQLite and does not import old JSON Runs.

**Permissions.** Agents can run commands, edit files and use paid quota. Fleet asks you to choose **Ask me** or **Auto** before sending your first chat message. Use trusted code and agents. [Automated work](docs/guide.md#automate-work) starts independent Runs in Auto mode after you save the objective and choose to run or schedule it. See [permissions](docs/guide.md#permissions) and [what Fleet can enforce](docs/design.md#what-does-fleet-trust).

### Install with npm

On macOS or Linux with Node.js 24+, choose one installation method per machine. For releases that include `coding-fleet.tgz`, install or upgrade directly from GitHub without an npm account. Finish active Runs before replacing the global package.

```sh
npm install -g https://github.com/gtchaos/coding-fleet/releases/latest/download/coding-fleet.tgz
fleet --version
```

The npm package leaves agent folders untouched. Run `fleet skills link` to opt in. If you linked the skill, run `fleet skills remove` before `npm uninstall -g coding-fleet`. Use the same npm install command for updates. The shell installer uses `fleet update`.

To try an unreleased build from a checkout, run `npm ci --ignore-scripts`, `npm run pack:npm`, then `npm install -g ./dist/coding-fleet.tgz`. Run `sh scripts/test-npm.sh` to test the archive in a temporary prefix instead of changing your global installation.

## Work with your team

![Fleet Command Center showing Claude and Codex fixing checkout in parallel while the user sends a follow-up to the backend worker](docs/images/workspace.svg)

*Example session with simulated agent replies.*

| In Fleet | What happens |
| --- | --- |
| Type a question | Start a Conversation with the selected agent. |
| `/work Fix checkout retries` | Review the goal and base, then follow the new Run from your current Conversation. |
| `/new Fix checkout retries` | Start a managed Run with a fresh leader. |
| Press **←** at an empty prompt | Browse the team. Press **→** to return or **Enter** to open an agent. |
| `@backend Test retries` | Send a task directly to an existing worker. Type `@leader` to return. |
| `@claude` | Open Claude Code or [reconnect to its terminal](docs/guide.md#return-to-a-native-terminal). **Ctrl+X** then **F** returns to Fleet. |
| `/workspace` | Switch workspaces or find a session by tool. Use Ctrl+X W with a draft. |
| `/resume` | Reopen a Conversation or Run. Tab changes the search scope. |
| `/activity` | See pending decisions and recent work across local workspaces. |
| `/usage` | Check [reported limits and token history](docs/guide.md#usage) for this project or across local projects. |
| `/notify` | Check where alerts go. [Set up desktop alerts, chat webhooks or Telegram](docs/guide.md#notifications). |

## PR review requests

Open `/notify` → **Channels**, choose a service and add its bot URL and **Contacts**. You can test each channel and enable alerts independently. Ask the leader “请在飞书上让老王再 Review 一下这个 PR” or “Ask Ada in Slack to merge #42 if ready.” Check the recipients and PR link before choosing **Send**.

```sh
fleet pr notify --channel=feishu --mention=老王 --request=merge
```

`fleet pr create` only publishes. A separate request can reach Feishu, Slack, Telegram, DingTalk or WeCom. GitHub approval and merge stay with your colleague. [Set up PR notifications](docs/guide.md#existing-pr-requests)

## How it works

![Fleet chat, CLI and the optional phone gateway share a local Runtime. It coordinates native agents, Git worktrees, SQLite and reviewed delivery.](docs/images/architecture.png)

Open `fleet` in several terminals and each window keeps its own drafts. Windows using the same profile and installation [share a local Runtime](docs/design.md#how-windows-share-a-runtime). Close a window and managed work can continue. Use `/resume` to reconnect.

[Fleet Server](docs/remote.md) connects a trusted phone to this workspace. Run `fleet serve --tailscale` in your project, then `fleet pair --qr --allow read` in a second terminal. Bare pairing gives status only. Pair every device again after upgrading from Fleet Remote. Shells, command approval and the workspace Agent policy each require an explicit opt-in and grant full OS account access.

[Follow a checkout bug from two parallel fixes to one reviewed commit](docs/design.md#one-checkout-bug-two-workers).

## Components

| Layer | What it uses |
| --- | --- |
| Terminal | [Pi TUI](https://github.com/earendil-works/pi/tree/main/packages/tui) for chat. [`@lydell/node-pty` and `@xterm/headless`](package.json) for native panes. |
| Agents | [Native CLIs and ACP](src/agents/adapters.ts) for Codex, Claude Code, Gemini CLI, Antigravity, Pi, OpenCode, Kimi, Qwen and Cursor. Each has a [support tier](docs/guide.md#agent-support) that `fleet doctor` reports. |
| Local coordination | A [shared local runtime](docs/design.md#how-windows-share-a-runtime), Git worktrees and [SQLite](docs/design.md#what-survives-when-you-leave). Fleet starts the runtime automatically. |
| GitHub delivery | [GitHub CLI](src/integrations/github.ts) (`gh`) for optional PR operations. |

## Development

**Upgrading from a JSON-based build?** Finish active Runs there first. The [SQLite store](docs/design.md#what-survives-when-you-leave) starts with fresh Run history.

From a checkout of `main`, try the latest code without replacing your installed version.

```sh
npm ci --ignore-scripts
./bin/fleet.ts
```

[Tests and setup](docs/development.md) · [Contributor guide](AGENTS.md)

## Acknowledgements

Thanks to [Orca](https://github.com/stablyai/orca), [Pi TUI](https://github.com/earendil-works/pi/tree/main/packages/tui) and [Codex CLI](https://github.com/openai/codex) for the inspiration.
