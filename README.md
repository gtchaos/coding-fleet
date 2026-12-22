# Fleet

**A small terminal dashboard for coding agents.** Start work from the agent you already use. Open `fleet` in a second terminal or tmux pane to follow tasks, inspect changes and resume one interrupted worker.

[Install](#install) · [Terminal controls](#terminal-controls) · [How it works](#how-it-works) · [Host workflow](skills/engineering-governance/references/fleet.md) · [Changelog](CHANGELOG.md)

## Install

macOS or Linux, Git 2.31+, Node.js 20+ and a local coding agent. No npm install, build, database or background server. Review [install.sh](install.sh) first. Use the same command to install or upgrade.

```sh
curl -fsSL https://raw.githubusercontent.com/gtchaos/engineering-governance-skill/main/install.sh | sh
```

The installer fast-forwards a clean main checkout in `~/.engineering-governance`, links the CLI into `~/.local/bin` and installs both skills for detected hosts. A conflicting file or dirty checkout is preserved. Use `FLEET_BIN_DIR` for another absolute installation directory. The installer leaves your shell profile untouched. If needed, add the first line below to your shell profile.

```sh
export PATH="$HOME/.local/bin:$PATH"
fleet --help
fleet discover
```

Restart the agent after installing. The new Node.js edition uses its own commands and state. **Finish active Python runs before upgrading.** The installer leaves old Git worktrees and records alone. This edition cannot resume a legacy run. A Git symlink pointing into the old installation will follow the upgrade.

| Detected command | User skill directory |
| --- | --- |
| codex | ~/.agents/skills |
| claude | ~/.claude/skills |
| gemini | ~/.gemini/skills |
| agy | ~/.gemini/config/skills |
| pi | ~/.pi/agent/skills |
| opencode | ~/.config/opencode/skills |

## Start from your agent

In a trusted repository, ask your host in natural language.

> Use Fleet to add cursor pagination. Implement and test it in isolated worktrees, get an independent review and open one PR. Show me each session and its token usage.

The host selects approved routes, models and reasoning effort. It writes a plan with pinned checks and coordinates native sessions and external CLI attempts. Only authorize providers allowed to see this repository. Detection only checks executable paths. It cannot confirm accounts, licenses or remaining quota.

From another pane in the same repository, run `fleet`. A single fleet is selected automatically. With several, run `fleet list` then `fleet -f pagination`. Use `--repo PATH` from elsewhere. Each repository keeps its own fleets.

| Task | Vendor | Model | Effort | Session ID / host reference | Tokens | State |
| --- | --- | --- | --- | --- | ---: | --- |
| api | 🟢 OpenAI | ? | high | /root/api (host) | 1,240 | done |
| tests | 🟠 Anthropic | ~sonnet | ~medium | 12345678-1234-1234-1234-123456789abc | 2,306 (partial) | running |
| review | ✨ Google | ~Gemini | ? | — | ? | reserved |

Illustrative data. `~` marks requested settings. `?` means unavailable. Open task details for full IDs, session evidence, path scope and attempts. The host reports native activity explicitly. A claimed worktree alone does not prove execution. Tokens are reported counts per task across retries and handoffs. Missing attempts and in-progress counts can be partial. Cache and reasoning accounting differ by provider. Keep IDs, logs and history private.

## Terminal controls

| Key | Action |
| --- | --- |
| ↑ ↓ or j k | Select a task or scroll |
| Enter | Inspect the selected task |
| l / d | Read recent output or inspect changes |
| Esc | Return to the roster |
| r / s | Request resume or stop for this managed CLI attempt |
| y / n | Confirm or cancel |
| q / Ctrl+C | Leave the dashboard. Workers keep running. |

The roster refreshes local state every two seconds. Detail, log and patch views are snapshots. Reopen them to refresh. `fleet watch` disables control keys. Piping the bare command returns one status snapshot. No model calls are made to refresh the UI.

```sh
fleet status
fleet status api --json
fleet usage
fleet logs tests
fleet diff tests
fleet stop tests
fleet resume tests
```

Logs show the latest 100 stdout lines up to 64 KiB. Diff shows the patch from the task base and lists untracked names. Review contents of new files separately. Stop requests interrupt only a live managed CLI process group, potentially mid-write. Inspect the checkout before resuming. A targeted resume uses the same binary, worktree, model, effort and recorded ID once. If work is complete use `fleet resume tests --verify-only`. Missing or mismatched IDs block resume. Matching IDs cannot prove memory recall. Native subagents remain under the original host, including messaging, stopping and recovery.

## How it works

Fleet is the interface. Engineering Governance is the underlying design. Keep changes small, isolate concurrent writers, and attach evidence to the exact delivery commit.

```mermaid
flowchart TD
  A["Native host"] --> B["Plan and checks"]
  B --> C["Fleet CLI"]
  C --> D["Task worktrees"]
  A --> E["Native sessions"]
  E --> D
  C --> F["Local CLI workers"]
  F --> D
  D --> G["Host integration"]
  G --> H["Checks and independent review"]
  H --> I["Local gate"]
  I --> J["Host publishes if authorized"]
  C --> K["Private Git state"]
  K --> L["Terminal dashboard"]
```

| Layer | Responsibility |
| --- | --- |
| Host | Scope, route selection, native delegation, merging and authorized PR delivery |
| CLI and TUI | Commands, JSON output, selection, inspection and explicit control |
| Local engine | Dependencies, exclusive claims, bounded retries, snapshots and evidence |
| Git | Shared repository metadata, separate working trees and commit identity |

The interface borrows command discovery and machine-readable output from [Orca](https://github.com/stablyai/orca/tree/main/src/cli) and [kubectl](https://kubernetes.io/docs/reference/kubectl/), and keyboard navigation from [K9s](https://github.com/derailed/k9s). [Ponytail](https://github.com/DietrichGebert/ponytail) informs minimal changes. [ECC](https://github.com/affaan-m/ECC) informs deterministic checks. These tools are not dependencies.

### Execution boundaries

- Codex, Claude Code, Gemini CLI, Antigravity, Pi and OpenCode use their own binaries. DeepSeek, Kimi, GLM and MiniMax can use confirmed Pi or OpenCode backend IDs. Model catalogs and session support depend on local CLI versions. Antigravity here is restricted to confirmed Gemini models.
- Local records and private logs live under the Git common directory in `fleet-node/NAME`. Worktrees share history, credentials and machine access. Always use isolated, least-privilege environments. No local state file is tamper-proof against a process with the same user privileges.
- The host integrates commits. Checks and review run in separate detached checkouts for external reviewers. A native reviewer supplies host-attested evidence. Protected changes require an explicit human approval record. A changed integration SHA invalidates the gate. Local checks work without remote CI. Required repository checks and branch protections still apply.
- For standalone verification use `fleet verify --base SHA --worktree` or `fleet verify --base SHA --head HEAD`. Read [verification](skills/engineering-governance/references/verification.md) for policy semantics.

## Development

```sh
node --test tests/*.test.mjs
```

Tests create disposable Git repositories, fake CLI processes and an offline installer origin. The interactive test uses a Linux pseudo-terminal. They never request a real subscription. The [host workflow](skills/engineering-governance/references/fleet.md) includes a live smoke procedure.

MIT licensed. Early preview.
