# Coding Fleet

**Your agents. One terminal.**

Coding Fleet is a terminal workspace for coding agents. Ask one agent a question or let it split a task across Codex, Claude Code and other local agents. Fleet gives each worker a Git worktree and checks the exact commit you want to publish.

[Install](#install) · [Architecture](#how-it-works) · [User guide](docs/guide.md) · [Changelog](CHANGELOG.md)

![Fleet Command Center showing Claude and Codex fixing checkout in parallel while the user sends a follow-up to the backend worker](docs/images/workspace.svg)

*Example session on `main` with simulated agent replies.*

## Work with your team

| In Fleet | What happens |
| --- | --- |
| Press **←** at an empty prompt | See who's working, which tasks are blocked and who needs you. |
| `@backend Test retries` | Send a task directly to an existing worker. Type `@leader` to return. |
| `@claude` | Open Claude Code. Press **Ctrl+X** then **F** to leave the pane running. |
| `/resume` | Reopen a conversation. Managed tasks can keep running while Fleet is closed. |

## Install

On macOS or Linux, you'll need Node.js 24+, Git 2.38+, curl, tar and one signed-in [coding agent](docs/guide.md#agent-adapters-and-acp). Run these commands in a trusted Git repository with at least one commit.

```sh
curl -fsSL https://github.com/gtchaos/coding-fleet/releases/latest/download/install.sh | sh
fleet doctor
fleet
```

The installer tracks the [stable release](https://github.com/gtchaos/coding-fleet/releases/latest). To try the interface shown above, [run from source](#development).

**Before sending a task**, review [permissions](docs/guide.md#how-the-leader-chooses-a-team). Fleet defaults to `--permissions auto`. Agents can run commands, edit files and use paid quota. Start with `fleet --permissions ask` for more control.

## How it works

![The TUI and CLI share a local runtime that coordinates native agents. Checks, independent review and authorization govern publication of the integrated commit.](docs/images/architecture.svg)

Your agent owns reasoning, tools and context. Fleet tracks assignments, messages and Git changes. If a worker adds a fix after review, the commit changes. Fleet [blocks publication](docs/guide.md#github-delivery) until checks and independent review cover the new commit.

## Components

| Layer | What it uses |
| --- | --- |
| Terminal | [Pi TUI](https://github.com/earendil-works/pi/tree/main/packages/tui) for chat. [`@lydell/node-pty` and `@xterm/headless`](package.json) for native panes. |
| Agents | [Native CLIs and ACP](src/agents/adapters.ts) for Codex, Claude Code, Gemini CLI, Antigravity, Pi and OpenCode. |
| Local coordination | [TypeScript on Node.js](src/orchestration), Git worktrees and local files. No database setup. |
| GitHub delivery | [GitHub CLI](src/integrations/github.ts) (`gh`) for optional PR operations. |

## Development

To run the latest code from `main` without replacing your installed version, start in a source checkout.

```sh
npm ci --ignore-scripts
./bin/fleet.ts
```

[Tests and setup](docs/guide.md#development) · [Contributor guide](AGENTS.md) · [Apache 2.0](LICENSE)
