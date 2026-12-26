# Coding Fleet guide

[Back to the overview](../README.md)

| I want to… | Start here |
| --- | --- |
| Set up Fleet | [Install](#install) · [Update](#update) · [Agent adapters](#agent-adapters-and-acp) |
| Run a task | [Start in Fleet](#start-directly-in-coding-fleet) · [Start from an agent](#start-from-your-agent) · [Team selection and permissions](#how-the-leader-chooses-a-team) |
| Work in the terminal | [Controls](#terminal-controls) · [Screenshots](#paste-screenshots) · [Shell](#run-a-local-shell-command) · [Native terminals](#switch-between-chat-and-a-native-terminal) |
| Coordinate a team | [Command Center](#command-center) · [Messages](#messages-and-wake-ups) · [Recovery](#recovery-and-reassignment) |
| Ship a change | [Verification](#verification-and-review-evidence) · [Who decides](#who-decides) · [GitHub delivery](#github-delivery) |
| Understand the design | [Principles](#design-principles) · [Workflow](#how-it-works) · [Execution boundaries](#execution-boundaries) |
| Contribute | [Development](#development) · [Releases](#manual-releases) |

## Design principles

Fleet acts as a local agent gateway. It connects your terminal to installed coding agents and coordinates their work.

- **TUI First.** The conversation is the main place to start work, follow progress and make decisions.
- **CLI Internal.** Subcommands primarily serve agents, scripts, diagnostics and recovery. Existing CLI workflows remain supported.
- **Native Agent First.** Your coding agent handles reasoning, tools and context. Fleet coordinates sessions, workers and delivery checks.
- **Runtime Independent.** You can close the dashboard while a turn runs and use `/resume` later to see the result.

| Principle | Inspiration | How Coding Fleet applies it |
| --- | --- | --- |
| **Parallelize work.** | [Orca](https://github.com/stablyai/orca) gives parallel agents separate Git worktrees. | The leader selects the smallest useful team across authorized providers. Fleet [checks dependencies and overlapping paths](../src/store/store.ts) before workers start. Each claimed task gets its own [worktree](../src/orchestration/workers.ts). Worker events tell the lead when to step in. |
| **Minimize complexity.** | [Ponytail](https://github.com/DietrichGebert/ponytail) asks what existing code can do before adding more. | Fleet includes [reuse and simplicity rules](../skills/fleet/references/roles.md) at launch, on resume and after handoff. Authors explain why a new library is worth its cost. An independent reviewer checks for duplication and unnecessary abstractions. |
| **Verify delivery.** | [ECC](https://github.com/affaan-m/ECC) uses hooks and rules to enforce engineering standards. | Fleet applies this idea at [audit and delivery](../src/governance/audit.ts). `fleet audit` runs pinned checks and records independent review. `fleet gate` checks that evidence against the current commit. A managed agent also needs [human authorization](#github-delivery) to publish. |

These projects inform the design. None is a runtime dependency. The terminal UI is built on [pi-tui](https://github.com/earendil-works/pi/tree/main/packages/tui), with [node-pty and headless xterm](../package.json) for native terminal panes. Human-readable tables use Pi's terminal widths. Background agents and JSON commands can run without loading the UI. Fleet follows [Pi's interactive mode](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/modes/interactive/interactive-mode.ts) to update streaming replies separately from pending messages and status. Native agents still own their sessions and tool execution.

### Why Coding Fleet?

[Orca](https://github.com/stablyai/orca) brings parallel agents, remote workspaces and PR review into one workspace. Coding Fleet puts one delivery question front and center in your terminal. **Which commit did we actually test and review, and may we publish it?**

For example, a reviewer approves commit `A`. A worker then adds a one-line fix in commit `B`. Even if the agent reports success, `fleet gate` blocks delivery until the checks and review cover `B`. The local gate works without a remote or CI. Publishing through Fleet is a separate decision.

Start from your existing agent or type an objective directly in `fleet`. Open a second terminal or tmux pane to inspect tasks, send guidance or resume one interrupted worker.

## Install

Install once on macOS or Linux with Node.js 24+, Git 2.38+, curl and tar. No npm account, npm package, build step or background service is needed.

```sh
curl -fsSL https://github.com/gtchaos/coding-fleet/releases/latest/download/install.sh | sh
fleet --version
fleet doctor
```

Run `fleet doctor` inside a trusted Git repository. The [installer](../install.sh) downloads the latest stable [GitHub Release](https://github.com/gtchaos/coding-fleet/releases/latest), verifies the archive against its SHA-256 checksum and runs a version check before activation. The checksum detects corruption. The installer and manifest share GitHub as their trust source.

On macOS the installer prefers a writable `/usr/local/bin`. Otherwise it uses `~/.local/bin`. Set `FLEET_BIN_DIR` to choose an absolute directory. Add the selected directory to PATH if prompted. Existing commands, installations and unrelated skill directories are preserved. The installer never requests sudo or edits your shell profile.

### Update

```sh
fleet update
fleet --version
```

Run from any directory. If interrupted, rerun the same operation. The installer can reclaim its own lock after confirming the recorded process no longer exists. It preserves incomplete release directories under `releases/.orphan-*` and installs a verified copy. Unknown locks require manual inspection. The command checks the latest stable release, repairs missing Skill links even on the current version and refuses downgrades. The CLI and linked skills follow `~/.coding-fleet/current`. An atomic symlink switch activates the new version after verification. Earlier releases stay in `~/.coding-fleet/releases/` so running workers can finish on the original version. A failed download or checksum leaves the active installation unchanged. Restart agent sessions to load new skill instructions. Source checkouts and earlier Git-based installations are outside this updater.

After installation, restart your agent and invoke the `fleet` skill (for example, `/fleet` in Claude Code or `$fleet` in Codex), or run `fleet` directly. The CLI entry point lives in `bin/`. Runtime modules live in `src/`, and `skills/fleet/` contains the host instructions.

| Detected command | User skill directory |
| --- | --- |
| codex | ~/.agents/skills |
| claude | ~/.claude/skills |
| gemini | ~/.gemini/skills |
| agy | ~/.gemini/config/skills |
| pi | ~/.pi/agent/skills |
| opencode | ~/.config/opencode/skills |

### Check before you start

Run `fleet doctor` in a trusted Git checkout. It lists installed agents and tests temporary directory creation for local state, refs and worktrees. When Codex is present it repeats the checks via `codex sandbox` in workspace-write mode. It also reports the result of `gh auth status --hostname github.com` without printing credentials. GitHub access is optional. The probes use no model calls and cannot confirm agent logins or quota. Use `fleet discover` for executable paths alone.

Managed launches check local access automatically. Under `--permissions ask`, a Codex leader also needs a successful `workspace-write` sandbox probe. A read-only Git directory, an unwritable sibling workspace or an unavailable probe under `ask` stops startup before creating a fleet. In this case use `--permissions auto`, use the fleet skill in an existing host with appropriate permissions, or explicitly select another authorized agent with `fleet run "Your task" --agent claude`. Fleet never silently redirects the objective. A successful probe cannot guarantee permissions for every later Git operation.

### Agent adapters and ACP

The [adapter registry](../src/agents/adapters.ts) keeps each CLI's launch flags and event parser together. Fleet uses those definitions for discovery, route validation and execution. This follows Orca's [registration approach](https://github.com/stablyai/orca/blob/main/src/main/runtime/agent-session/installation/structured-agent-runtime-registrations.ts) and [Antigravity launch strategy](https://github.com/stablyai/orca/blob/main/src/main/antigravity/antigravity-acp-launch-spec.ts). Native agents still own authentication and conversation history. Fleet owns worktrees, attempt limits, evidence and delivery checks.

| Command | What it verifies |
| --- | --- |
| `fleet discover` | Local executable paths |
| `fleet discover --models` | Ask Pi, OpenCode and agy for their native catalogs. Use `--agent pi` to limit the query. Other adapters show native defaults. |
| `fleet discover --models --agent agy --transport acp` | Explicitly open an ACP session to list model options without sending a prompt. |
| `fleet doctor --json` | Installed tools and adapter support for transports, resume flags and effort. Agent login and quota remain unknown. |
| `fleet doctor --agent claude` | Check the installed native agent and repository access without an ACP handshake. |
| `fleet doctor --agent agy --transport acp` | Live [ACP](https://agentclientprotocol.com/protocol/initialization) v1 handshake with the installed `agy acp`. Reports session resume or load support without creating a conversation or sending a prompt. |

Use `--agent` consistently for discovery, ACP diagnostics, launches and handoffs. For example, `fleet discover --models --agent pi` queries Pi alone. Catalogs can contact providers. An unknown result means no recognized listing was returned. Effort support describes the CLI flag only. Check access and quota with the provider.

**Kimi, Qwen Code and Cursor run over ACP only.** Fleet starts `kimi acp`, `qwen --acp` and `cursor-agent --disable-auto-update acp`, so `--agent kimi`, `--agent qwen` or `--agent cursor` needs no transport flag. These three follow the published protocol and are covered by local protocol fixtures. They have not yet been verified against the real CLIs. Run `fleet doctor --agent kimi --transport acp` for a live handshake first. When a worker asks for permission over ACP, Fleet opens a decision with the choices the agent offered. Answer it with `fleet gates resolve ID --message CHOICE` or **g** in the TUI. Only time waiting for a human pauses the attempt clock. Each answer resumes the remaining budget. Automatic approvals consume that same budget. A leader's request works the same way and appears on the leader row. One exception needs no answer: a leader's request to run this Fleet's own CLI with a command from a [closed list](../src/governance/approval.ts) is allowed once. Worker requests always go to you. Human authority, publication and anything with shell syntax still go to you. `fleet history` records the count as `autoApproved`. Reviewers still decline permission prompts. A permission answer goes only to the waiting process and starts no extra leader turn.

**Gemini CLI has an opt-in ACP channel.** `--agent gemini --transport acp` starts `gemini --acp --approval-mode default`. Without the flag Gemini keeps its CLI path.

**Antigravity uses ACP by default.** After the handshake, use an exact Gemini model listed by the local agent. A route without a transport runs `agy acp`. Use `--transport cli` or `"transport":"cli"` to keep the native CLI path.

```sh
fleet doctor --agent agy --transport acp
fleet run "Plan the API change" --agent agy --model "$GEMINI_MODEL"
```

For a worker or reviewer use `{"tool":"agy","model":"Gemini High"}` in the plan, replacing the example label with a confirmed local choice. A handoff to a route pinned with `"transport":"cli"` needs `--transport cli`. Each turn negotiates capabilities over stdio, checks the requested model and optional effort against the session options, streams text to the private log and requires an end-of-turn result. Resume prefers `session/resume`, then `session/load` when only loading is advertised. Replayed history is excluded. A missing capability or rejected setting stops the attempt. Only permission requests for the active prompt and session can reach the approval handler. On exit, stop or recovery, Fleet cancels outstanding ACP requests for that attempt and retains them in history. Ordinary human decisions stay open. Reviewers have no permission handler. Fleet exposes no client file or terminal tools. Native agent permissions still apply. No automatic replay through a different transport.

The default suite uses local protocol fixtures. To include a real handshake in a trusted checkout with agy installed, run `FLEET_SMOKE_AGY=1 node --test tests/acp.test.ts`. This checks negotiation only. Real tasks use your account and can consume quota.

## Start directly in Coding Fleet

Open `fleet` and type a message such as “Explain how login works” or “Fix the login redirect, add a regression test and request independent review.” Your local agent must already be signed in. Sending a message may use paid quota. Review the [permission settings](#how-the-leader-chooses-a-team) before you begin.

Each interactive `fleet` launch opens a blank chat. Fleet creates a Run when you send your first message. Use `/resume` to choose an existing Run, `fleet --resume ID` to open one directly, or `/new` to clear the current view and start fresh. Background tasks continue independently. See [Terminal controls](#terminal-controls) for navigation and shortcuts.

To reopen a conversation, use the eight hexadecimal digits from its Run ID, the full ID or a custom name. Find saved Runs with `fleet list`.

```sh
fleet --resume 233d95c3
fleet --resume run-233d95c3
fleet --resume cursors
```

Exact names take priority. If a Run is named `233d95c3`, use `run-233d95c3` to select the generated ID. Replace standalone `fleet --run NAME` and `fleet -f NAME` with `fleet --resume NAME`. Opening the conversation does not retry a stopped turn. The separate `fleet resume leader` command requests execution and may use quota.

### CLI for agents and automation

Noninteractive `fleet` prints status. Use `fleet tui` for the roster. Commands such as `fleet status --run NAME` still use `--run` or `-f` to select the target.

A **Run** is one objective, its leader, workers and delivery evidence. `fleet run` starts the team. For a single ready worker use `fleet dispatch api` in the background or `fleet dispatch api --wait` in the foreground. Use an explicit `run` or enter the goal in the TUI. A bare sentence or misspelled command exits before a model can spend quota.

`fleet --help` lists 34 top-level commands. Use `fleet pr --help` to see actions and `fleet pr create --help` for the exact flags. Inspired by [Orca’s CommandSpec](https://github.com/stablyai/orca/blob/main/src/cli/discovery/command-spec.ts), [Fleet’s command table](../src/cli/help.ts) drives both help and validation. Flags from another action and duplicate selectors such as `--run one -f two` fail before execution.

| Intent | Command |
| --- | --- |
| Inspect tasks and token usage, or follow without controls | `fleet status` · `fleet status --watch` |
| Check GitHub or request a local repair | `fleet pr checks` · `fleet pr fix` |
| List, request or answer human decisions | `fleet gates` · `fleet gates create TASK --message TEXT` · `fleet gates resolve ID --message TEXT` |
| Verify delivery evidence for this commit | `fleet gate` |
| Print the installed version | `fleet --version` or `fleet -V` |

```sh
fleet run "Fix the login redirect and add a regression test" --key login-42
fleet list
fleet status --running
fleet status --ready
fleet status --blocked
fleet resume --help
```

Repeat a launch with the same `--key`, objective and startup options to inspect the existing Run without invoking the leader again. A changed request conflicts. Keys are scoped to the Git common directory. Fleet keeps a separate key-to-Run index there. A damaged Run appears as `unavailable` in the picker. Retrying its key stops safely. When importing an older repository without an index, repair any unreadable records before retrying a keyed launch. Without a key, launches are independent. If the leader never started, inspect the queued objective before using `fleet wake`.

`fleet list` and the TUI picker show the objective, status, completed tasks, reported tokens and cached PR number. A plus sign marks partial usage. JSON lists now contain summary objects. With several Runs, use `fleet status --run NAME` to inspect one. A single Run needs no selector. The filters apply to roster rows. A pending task with no free slot is blocked even if all dependencies have landed. A claimed task already owns a slot and can still be ready. The JSON progress summary still covers the whole Run.

These conventions draw on Orca's [Run and passive note commands](https://github.com/stablyai/orca/blob/main/src/cli/specs/orchestration.ts), [bounded worker reads](https://github.com/stablyai/orca/blob/main/src/cli/specs/orchestration-worker-specs.ts) and [agent model discovery](https://github.com/stablyai/orca/blob/main/src/cli/specs/agent-launch.ts).

### Agent selection

```sh
fleet run "Add cursor pagination, test it and request independent review"
fleet run "Add a regression test for empty cursors" --agent claude --run cursors
fleet --resume cursors
```

Your local agent must support headless commands. **Starting a Run sends the objective to the selected agent and may use paid quota.** Auto filters the installed adapter registry by vendor scope, transport, effort and model requirements. An explicit `--model` narrows eligible clients before Fleet consults history. For example, `--model "Gemini Neon High"` selects agy. When a model matches several installed clients, specify `--agent` before Fleet sends a prompt. Auto selection ranks clients with a recent login or quota failure below other eligible routes, then prefers previous success in this repository and registry order. An explicit agent still takes precedence. For agy, provide a Gemini model or reuse a previous successful selection. If agy is the only eligible client and Google was explicitly authorized via `--vendors`, Fleet can use the sole Gemini entry from `agy models`. Multiple entries require a choice. Pi and OpenCode require both an explicit provider and model. An ambiguous or unavailable route stops before sending a prompt. This is a local selection rule. It does not probe logins or silently switch vendors after a failure. Pin a route with `--agent codex`, `--agent claude` or `--agent gemini`. For Antigravity use `--agent agy --model "$GEMINI_MODEL"`. For Pi or OpenCode supply `--agent pi --provider "$PROVIDER" --model "$MODEL"` or substitute `opencode`. Confirm model IDs, permissions and headless support locally.

The **leader** is the main agent that coordinates the workers and reviewer. A new fleet begins with a `leader` row. The agent reads the workflow, builds a plan and calls Fleet tools. A successful model turn alone does not prove a plan was created. If there are no task rows, check the inbox and leader logs. The agent needs shell access and permission to create Git branches, worktrees and private state. Review the permission policy below before launching it.

### How the leader chooses a team

The leader uses the conversation and repository context. No keyword filter or task count chooses a team. For example, ask “Why is login slow?” and follow up with “Implement the fix we discussed.” The first answer can stay in chat. The follow-up can start workers without a new objective. A local Run records the conversation even when no workers start. Say “Discuss only” or “Start a team” to steer the leader. **Leader only** means no plan has been initialized. Use **Esc** or `fleet status` to confirm which tasks actually started. A queued assignment still needs a worker turn.

| Leader decision | Execution |
| --- | --- |
| Answer directly | Leader only. No implementation plan, branch or worker checkout is needed. |
| `small` | A focused change with a developer and independent code review. |
| `standard` | Development and a read-only verification task, then independent code review. |
| `complex` | The leader drafts a design. An independent reviewer must accept it before development. Verification and code review follow. |

For delegated work the leader sets `complexity` in the existing init plan. Omitting it keeps the supplied team. Standard and complex plans reuse a verify task depending on all developers or add one using the first developer’s route in a fresh session. The leader dispatches tasks as dependencies land. Provider authorization and publication grants still apply.

For complex work include a one-line `design` describing the approach, risks and tests. Supplying a design also opts into this gate. `fleet audit --design` reviews the plan at the pinned base before any worker can claim a checkout. For native review, use `fleet brief review` and `fleet audit --design --review FILE`. After findings, revise with `fleet init FILE` within the original branch, checks and routes. After two attempts only a user can grant another with `--once`. A design pass cannot satisfy `fleet gate`. Run the usual `fleet audit` on the integrated commit.

Following [Orca’s orchestration guide](https://github.com/stablyai/orca/blob/main/src/cli/skills/guides/orchestration.md), the leader handles ordinary questions directly. The separate design decision follows [Orca’s plan review interaction](https://github.com/stablyai/orca/blob/main/src/shared/native-chat/input/questions/omp-plan-review-prompt.ts). Fleet reuses its existing independent reviewer and checkout isolation.

**Permission prompts follow the policy you choose at startup.** `--permissions auto` is the default, so a Run can finish while you are away. Fleet then answers an agent's ACP permission request with its allow-once option, for the leader and for workers, starts headless Claude with `--permission-mode bypassPermissions`, and starts Codex with `--sandbox danger-full-access`. This is the same trade Orca's full access makes: the agent can run any command without asking, so use it on code and machines where that is acceptable. Claude refuses this mode when it runs as root.

Under `auto`, an ACP request to run Fleet inside a shell, behind `env` or chained with another command still goes to you. This catches the direct way for an agent to drop its role and approve its own work. It is a check on the command text, not a sandbox. An agent that writes a script and runs it gets around it, and an agent in CLI mode is never asked at all. The gate, the audit and your review of the PR are what protect the result.

Use `--permissions ask` to answer prompts yourself. Then only a leader's own Fleet commands from a [closed list](../src/governance/approval.ts) are allowed without you, headless Claude follows your own Claude settings, and Codex keeps its `workspace-write` sandbox. Reviewers stay read-only under both, and a Claude or Pi reviewer starts without your MCP servers, and Gemini, Antigravity, Pi and OpenCode in CLI mode keep their own settings.

**Publication can be authorized at startup.** `fleet run "Fix login" --publish draft` lets the leader open a draft PR once the gate passes. `--publish ready` also covers a PR that is ready for review. This authorization belongs to the Run: it stays in place after a human-initiated `fleet handoff leader`, while the delivery gate and independent review still apply to the exact commit. A single-use `fleet pr allow` grant (scoped to one audit) and any pending ACP permission prompts are revoked on leader handoff. Without `--publish` the leader waits for `fleet pr allow`. Fleet never merges a PR.

### How the leader keeps work moving

Use `fleet status --json` to see `progress.nextAction`, ready and running tasks, blockers, missing acknowledgements and work awaiting integration. The same summary appears in each leader prompt. An empty first turn reports `planning_required`. A plan with available capacity and unclaimed work reports `dispatch_required`. A successful gate records `ready` for the audited commit. These hints do not spend model quota or start retries. A managed leader acts on the next event. You can also send it a follow-up.

If you already know which providers may see the code, scope a run explicitly.

```sh
fleet run "Implement cursor pagination" --vendors openai,google,deepseek
```

The list applies to the leader, workers, alternates and reviewer. A single-vendor plan needs a `singleVendorReason` when multiple vendors are authorized, or when no list was supplied and Fleet detects another direct vendor. For example, record “Only OpenAI is approved for this repository.” A single explicit vendor narrows the scope. Multiple clients for Google count once. Unconfigured backend clients do not establish a second vendor. The leader chooses specific models and effort. Without a list, the host handles authorization. Discovery checks local executables only. It does not establish consent or quota.

For Pi, Fleet checks every reported assistant provider and model against the pinned route, including the leader and reviewer. A later matching message cannot clear a mismatch. This detects reported drift after execution. It cannot prevent traffic inside a provider CLI. A verification task alone cannot establish reviewer independence from the implementation team.

### Automatic role instructions

One installation supplies both the CLI and the [Skill](../skills/fleet/SKILL.md). Start in the CLI or TUI without a separate Skill install or a special prompt. Fleet reads [role instructions](../skills/fleet/references/roles.md) from its own installation. Each managed prompt gets the shared rules plus one role. The full handbook stays out of the prompt. The leader can consult the host workflow separately.

| Recipient | When guidance is sent | What it covers |
| --- | --- | --- |
| Leader | Start, event wake and resume | Team size, independent review, recovery and native delegation |
| CLI worker | First run, resume and the first run after handoff | Scoped edits, reuse, regression tests and verification |
| External reviewer | Each review, including after a reviewer change | Independent assessment of the exact commit, test gaps and unnecessary complexity |
| Native subagent | The host forwards the generated prompt on delegation, resume and handoff | The same worker or reviewer guidance, scoped to the checkout or reviewed SHA |

**Native hosts own their sessions.** Fleet cannot write directly into an arbitrary host's subagent. The host workflow handles these steps on your behalf. For manual integrations, forward the entire `brief.prompt` from a native claim or handoff. On resume fetch `fleet brief TASK` and resend its `prompt`. Wait for the worker to echo the ID, then use `fleet bind TASK --session REF --brief ID`. For a native review, forward the prompt from `fleet brief review` and include the returned ID as `brief` in the review JSON. Never fill in a receipt on behalf of the recipient.

Fleet rejects missing or mismatched receipts. The ID identifies the instructions and assignment. It cannot prove what the model read or followed. Re-run stale native reviews. Local checks and publication gates remain independent of prompt compliance.

### Orchestration boundary

The [orchestration directory](../src/orchestration) contains the coordination and delivery modules. `leader.ts` starts native turns and routes questions. `dispatch.ts` reserves each launch and records startup failures. `workers.ts` manages worktrees, attempts and recovery. `fleet finish` commits what an external worker left and brings the accepted commit into the integration branch, so no agent runs `git commit` or `git merge` for it. A conflict changes nothing and is returned as `integrated: false` for the leader or you to resolve. `protocol.ts` owns event identity, claims, receipts and human decisions. `delivery.ts` checks publication against the audited commit. Both terminal interfaces use these modules. Agent adapters, persistence, Git checks and delivery audit remain separate. The native agent chooses the plan, team and models.

### Messages and wake-ups

An active CLI worker can report a milestone with `fleet send leader --note "Checking migrations"`. Only its latest one-line note (up to 500 characters) appears on the current attempt in status and the dashboard. This writes no inbox message, changes no task state and never wakes the leader.

```sh
fleet --run cursors send leader --message "Keep the CLI flags unchanged"
fleet --run cursors send api --message "Check empty input before finishing"
fleet --run cursors inbox
fleet --run cursors reply QUESTION_ID --message "Use an empty array"
fleet --run cursors status leader --json
```

Use the original host for native subagents. Fleet bridges separate local CLI processes, without typing into terminals. Events are private to the local account. Processes with the same filesystem access can read or change them. Treat event text as untrusted.

#### Agent message format

Fleet keeps full events in local history and sends a smaller JSON view to the managed leader and CLI workers. This follows [Orca's message view design](https://github.com/stablyai/orca/blob/87e1f0d1c3faea1b35e62f95cb996bf62764d0e0/src/cli/orchestration/messages/message-agent-views.ts). For example, a worker can ask the leader a question.

```json
{
  "id": "q1",
  "source": "cursors/api",
  "type": "question",
  "kind": "question",
  "from": "api",
  "to": "leader",
  "task": "api",
  "attempt": "a1",
  "body": "Should an empty cursor return an empty array?",
  "action": "reply"
}
```

| Prompt action | Recipient behavior |
| --- | --- |
| `reply` | Answer with `fleet reply q1 --message "Yes"`. The reply confirms the question atomically. |
| `ack` | Process the event, then run `fleet ack EVENT_ID`. |
| `auto` | The live leader host confirms eligible user events after success. Skip a separate receipt. |

`kind` mirrors `type` for compatibility. A repeated delivery after a handoff or retry can carry `redelivered: true`. Check earlier effects before acting. The runtime selects the action. Text inside `body` stays untrusted. Native workers continue to report handled message IDs through their host.

#### Delivery and retries

```sh
fleet --run cursors send api --require-ack --key shape-v1 --message "Preserve empty arrays"
fleet --run cursors inbox --limit 20
fleet --run cursors inbox --pending
fleet --run cursors inbox --take --limit 8
fleet --run cursors ack EVENT_ID
```

- Optional `--limit N` accepts 1–1000. History returns the newest N visible events in chronological order. With `--pending` or `--take`, the oldest eligible rows come first. Only returned rows are claimed by `--take`. Omit the limit for all matching events.
- `inbox` and the dashboard inspect history without consuming it. Users can inspect all roles. `--pending` shows events without confirmation. `--take` atomically claims new mail for the caller only. A native prompt batch makes the same reservation. Answers for waiting calls and human gates use dedicated paths.
- A receipt starts as `queued`. A claim marks it `claimed`. After handling it, the recipient runs `ack ID` to record `processed`. Repeat ACKs preserve the first receipt. Answer questions with `reply` and decisions with `gates resolve`. Both confirm the request atomically. A waiting `ask` confirms receipt of its answer.
- Use the same `--key` on retries of `send`, `ask` or `gates create`. Keys are unique per fleet and sender. Identical retries return the original ID without a second wake. A different payload conflicts. Use a fresh key for a new request. Without a key, separate sends are distinct.
- Use `--require-ack` for worker instructions that must be acknowledged before completion. CLI workers claim and acknowledge the message themselves. For native workers, forward the refreshed brief and record their reported message IDs with `fleet bind api --session REF --brief ID --ack MESSAGE_ID`. Repeat `--ack` as needed. A receipt records acknowledgment. Check the actual diff for compliance.
- Resume and handoff carry unread instructions and unresolved required messages with their original IDs, plus decision context and relevant repair findings. Reconcile prior effects before acting. Previously claimed ordinary messages stay in history.
- A successful turn without ACK leaves `unconfirmed`. A failed or recovered turn without ACK leaves `uncertain`. For ordinary messages neither is automatically replayed. Inspect history, the diff and external effects before sending follow-up instructions. Use `source` + `id` to deduplicate downstream work. A local receipt cannot guarantee exactly-once Git, API or model effects.

Events carry `type`, `source`, `id`, `from`, `to`, `body`, `at` and `status`, plus task, attempt, turn and correlation IDs when applicable. Types include `handoff`, `dispatch_failed`, `stalled`, `publication_allowed`, `objective`, `message`, `question`, `reply`, `decision_gate`, `decision_resolved`, `resume` and `worker_done`. Fleet derives the last one from the managed attempt, with `outcome` of `succeeded` or `failed` and the exact `phase` (e.g. `timed_out`). A worker report alone cannot accept a commit.

#### Human decisions

```sh
fleet --run cursors gates create api --message "Which shape?" --option array --option object
fleet --run cursors gates
fleet --run cursors gates resolve GATE_ID --message array
```

A managed worker can run `fleet ask "Which shape?"` for the leader or add `--human` to wait on a human gate. In the TUI select the `input_required` row and press **g**. The first valid human answer wins. If options were supplied, enter one exactly. Repeating the same answer returns its receipt. Other answers fail. Managed agent roles cannot resolve human gates. These local role checks assume trusted processes.

Use `fleet gates create api --approval --message "Proceed with the change?"` for an explicit veto. A worker can use `fleet ask "Proceed?" --approval`. Answer with `approve` or `reject` via **g** or `fleet gates resolve ID --message reject`. Rejection makes the waiting command fail and keeps the task blocked. Only a human can open a fresh approval and approve it. Ordinary decisions accept guidance without interpreting its wording.

One open decision per task blocks claim, dispatch, run, bind, resume, handoff and finish. Unrelated work, stop and recovery remain available. A timeout keeps the gate open. A running process must cooperate by waiting at `ask --human`. Opening a gate does not suspend an OS process. Resolution records guidance and notifies a managed leader. It grants no protected-edit, publish or merge permission. The separate `fleet gate` still checks delivery evidence.

The design follows Orca’s [mailbox transactions](https://github.com/stablyai/orca/blob/main/src/main/runtime/orchestration/db/messages/mailbox-delivery-finalization.ts), [keyed mutation retries](https://github.com/stablyai/orca/blob/main/src/cli/orchestration/recovery/mutation-request.ts), [worker payloads](https://github.com/stablyai/orca/blob/main/src/cli/orchestration/messages/message-payload.ts) and [decision store](https://github.com/stablyai/orca/blob/main/src/main/runtime/orchestration/db/decision-gates/decision-gate-store.ts). Fleet uses its existing local file lock and atomic state replacement. This is a local protocol with no Orca runtime or wire compatibility requirement. Other references include [CloudEvents identity](https://github.com/cloudevents/spec/blob/main/cloudevents/spec.md), [RabbitMQ consumer acknowledgements](https://www.rabbitmq.com/docs/confirms), [A2A input-required](https://a2a-protocol.org/latest/specification/) and [LangGraph interrupt replay](https://docs.langchain.com/oss/javascript/langgraph/interrupts).

#### Bounded wake-ups

The roster’s **LEFT** column shows remaining / allowed turns for the leader and attempts for each worker. `fleet status --json` exposes `remaining` and `limit` per row. External review has a separate budget. Each Run allows two external reviewer launches per integration SHA across all pinned reviewers. After that, only a human can grant one extra launch at a time with `fleet audit --once`. Changing reviewers preserves the count. A new SHA gets its own budget. Submitting native review evidence and failed checks before review do not spend it. After an explicit quota failure, agents must change to another authorized reviewer or wait for the user.

A message to the leader, a worker question or a managed worker exit (except an explicit stop) triggers a short-lived wake command. While the leader is busy, incoming events wait for the next batch. Only one turn can own the session. Each turn handles up to eight events. **The leader pauses after eight turns in a row that nobody asked for and that changed nothing.** Your own messages and decisions never count, so a conversation does not run out, and any message from you continues a leader that paused this way. A worker stops after three failures in a row. These are invocation limits, not token or cost ceilings. No model calls occur on dashboard refresh. No daemon is required.

**Manual stop.** `fleet stop api` keeps the interrupted attempt and worktree locally. Its exit sends no completion and schedules no leader wake. Previously queued messages and independent workers can still wake the leader.

**Human recovery.** Inspect `fleet status leader` and choose one action. Agents cannot authorize a transfer or additional turn.

| Situation | Action |
| --- | --- |
| Leader CLI missing before a wake | Restore the same executable, then run `fleet resume leader` to drain pending events in the confirmed session |
| New leader rejected at login before session creation | Sign in to that CLI, inspect the checkout and use `fleet resume leader` for one guarded retry of the handoff |
| Login expired | Sign in with the original CLI, then `fleet resume leader` with verified identity |
| No turns left | Send the leader a message, or `fleet resume leader --once` to grant and consume exactly one additional turn in the same session |
| Structured quota exhaustion | `fleet handoff leader --agent claude` starts a fresh session with another authorized vendor |
| Other blocked leader | Try Resume First. A human may explicitly override with `fleet handoff leader --agent claude --reason "Original tool unavailable"` |

Add `--once` to a transfer only when the budget is exhausted. Pass `--attempt ID` to guard against stale actions. Transfers preserve the objective, task plan, worktrees, evidence and remaining budget. The incoming leader reconciles progress and pending decisions from Fleet records. Private provider sessions stay with their original provider. Previously granted PR publication permission is revoked. A user must approve publication again. A transfer never changes a worker’s native host.

**After a host change**, external workers keep their CLI sessions. Native tasks pinned to the previous vendor show `host_change_required`. The new leader cannot bind its own sessions to an old assignment. For unstarted work, confirm the new host explicitly, then fetch a fresh brief. For example, after a move to Claude use `fleet handoff api --agent native --provider anthropic --summary "Continue API work"`. Use `review` instead of `api` for a native reviewer. Existing bound workers require confirmation that the original session stopped, with `--native-stopped --session ID`. Vendor independence rules still apply. If the new host conflicts with the reviewer, select a different authorized review route first.

#### Recover locally, then decide whether to resume

A worker attempt or a run of checks whose process exited without reporting shows as `stale` under **Needs You**. A managed leader is told once, on its next wake, and decides what to do after `fleet recover`. Nothing waits for you to notice.

**`fleet recover` makes no model calls and spends no tokens.** It checks that the recorded processes have exited, reconciles local evidence and returns a `next` suggestion. It never starts a worker, wakes the leader, queues a completion or dispatch failure for a later turn, or retries checks or audits. Existing processes and unrelated mail continue independently. Token counts can increase when Fleet reads usage already recorded by the interrupted process.

**`fleet resume` can spend model quota.** Use it directly when Fleet has already recorded an interruption. If a dead process still appears to be running, reconcile it first.

```sh
fleet recover api
fleet status api
fleet diff api
# Only after inspecting the changes and deciding to continue
fleet resume api
```

| Abandoned operation | Local repair | Separate next action |
| --- | --- | --- |
| Leader turn | `fleet recover leader` leaves it paused | Inspect `fleet status leader` before `fleet resume leader` |
| Worker turn | `fleet recover api` records the interruption | Inspect the diff and session before resuming or handing off |
| Dispatcher or verification | `fleet recover api` records failed startup or clears the abandoned check | Inspect the cause and budget before retrying `dispatch` or `finish` |
| Independent audit | `fleet recover review` marks the audit failed | Inspect retained worktrees before a fresh `fleet audit` |

Use `--attempt ID` to guard against stale actions. A suggested command never runs automatically. Repeat the same `--run NAME` selector when several Runs exist.

**After a crash**, recovering the leader leaves it paused. Messages cannot reactivate a stopped, signed-out or quota-blocked leader. After signing in, use `fleet resume leader` or `fleet resume TASK`. A confirmed session is resumed in place. A first attempt with no ID may start fresh only on a manual request after a single recognized authentication rejection, with no observed work and unchanged repository evidence. Initial planning requires a clean checkout, matching Git refs and only the original objective. For a new leader after transfer, the same clean Git evidence and an unacknowledged handoff batch permit one manual retry on that vendor. Fleet preserves event IDs and the transfer summary. It refuses uncertain starts without a recognized pre-session rejection. Workers require an unchanged clean scoped checkout and no consumed instructions. Inspect history when evidence is incomplete. Git checks cannot prove the absence of external effects.

Missing or contradictory session evidence blocks further automatic calls. Inspect `fleet history` privately. Use `fleet stop leader` to interrupt its current process group. Other workers remain independent. After a controller crash confirm both processes stopped, then use `fleet recover leader`. To continue a failed or interrupted turn with verified identity, run `fleet resume leader` or press **r** on its row. This consumes one available turn, asks the agent to reconcile history and the diff, and leaves uncertain events alone. New events that arrive during resume drain within the same turn budget. The budget is eight leader turns in a row without a successful work command, such as dispatch, finish, reply, send, audit or gate. Use `fleet wake` for any remaining queued work. `fleet wake` drains pending events only. It cannot replay a consumed turn or bypass a block. A fleet started manually with `init` keeps its existing host and does not acquire a second leader.

## Start from your agent

Your existing coding agent can lead the fleet. The [installer](#install) links the [Fleet Skill](../skills/fleet/SKILL.md) for detected hosts. If you installed your host later, rerun the installer and restart the agent session. In a trusted repository, ask the leader to use Fleet.

> Use Fleet to add cursor pagination. Implement and test it in isolated worktrees, get an independent review and open one PR. Show me each session and its token usage.

The leader breaks down the request, chooses models and reasoning effort, and writes a plan with pinned checks. It forwards [role instructions](#automatic-role-instructions) to native subagents, answers worker questions, unblocks dependent tasks and sends review findings back for fixes. Fleet records progress and enforces the delivery gate. Only authorize providers allowed to see this repository. Detection only checks executable paths. It cannot confirm accounts, licenses or remaining quota.

From another pane in the same repository, run `fleet --resume pagination`. Find the Run name with `fleet list` or select the task from `/resume` in Fleet. Use `--repo PATH` from elsewhere. Each repository keeps its own fleets.

| Task | Vendor | Model | Effort | Session ID / host reference | Tokens | State |
| --- | --- | --- | --- | --- | ---: | --- |
| api | 🟢 OpenAI | ? | high | /root/api (host) | 1,240 | done |
| tests | 🟠 Anthropic | ~sonnet | ~medium | 12345678-1234-1234-1234-123456789abc | 2,306 (partial) | running |
| review | ✨ Google | ~Gemini | ? | — | ? | reserved |

Illustrative data. `~` marks requested settings. `?` means unavailable. Open task details for full IDs, session evidence, path scope and attempts. The host reports native activity explicitly. A claimed worktree alone does not prove execution. Tokens are reported counts per task across retries and handoffs. Missing attempts and in-progress counts can be partial. Cache and reasoning accounting differ by provider. Keep IDs, logs and history private.

## GitHub delivery

GitHub is optional. Local work, review and `fleet gate` run without `gh`, a remote or CI. To publish, use an authenticated [GitHub CLI](https://cli.github.com/) and Git push access on the machine running Fleet. Run `gh auth status` to check the active account. Fleet stores no GitHub credentials.

```sh
fleet pr create --draft    # push the audited commit and request human review
fleet pr                   # refresh the linked PR and show its URL
fleet pr open              # open GitHub in your browser
fleet pr checks            # list the latest reported checks
fleet pr fix               # request one local repair for actionable feedback
```

Refresh with `fleet pr` or press `u` in the TUI. For the current head, `fleet status` uses that snapshot to show draft, pending or failed checks, review requests, approval, closure or merge. A repository without checks can proceed to review. There is no background GitHub polling.

**Publish yourself or delegate once.** Running `fleet pr create --draft` yourself authorizes that invocation. To let a managed leader publish instead, review the target and run `fleet pr allow --draft` after the gate passes. Add `--base BRANCH` for a different target. Fleet records one grant for this repository, base branch, integration branch, SHA, audit and draft mode. It notifies the leader and can wake an idle session within the turn budget. The matching create consumes the grant before writing to GitHub. After an uncertain result, inspect the remote and PR before granting again. A fresh audit needs fresh authorization.

The local role checks assume trusted processes. An unmanaged host with the same account can run Git and gh directly. Use restricted credentials and GitHub branch protection for enforcement outside Fleet.

**You decide when to merge.** Ask the agent to “open a draft PR and leave it for me”. Click the PR link or press **p** in the TUI. The CLI prints the full URL last, including on reuse. The dashboard shows the last fetched state, review and CI. It prints the link again when you exit. Press **u** or run `fleet pr` or `fleet pr checks` to refresh the timestamped snapshot. A local SHA mismatch displays `STALE`. Dashboard refreshes never poll GitHub.

- `fleet pr create` publishes only after a passing gate for the exact integration SHA. Use a dedicated branch on the same GitHub.com `origin` as the target. Forks, custom SSH aliases and multiple push destinations are outside this integration. The base defaults to the repository default branch for new PRs. Supply `--base BRANCH`, `--title TEXT` or `--body TEXT` as needed.
- The command uses a normal Git push, verifies the remote SHA, then creates or reuses one PR. A push can succeed before PR creation fails. Inspect the remote before retrying. A retry looks up the same branch first. Existing titles, bodies and draft status are preserved. Fleet never marks drafts ready or merges PRs.
- `fleet pr checks` reports GitHub's check snapshot. `none` means no checks reported yet, `unknown` means incomplete data. Exit codes are 0 for passed or no reported checks, 1 for failures, 2 for stale, unknown or lookup errors, and 8 for pending. For mandatory CI inspect the JSON `ci` field for `passed`. Review decisions and required branch protections remain with GitHub.
- `fleet pr fix` requires an open PR at the local SHA with failed checks or a changes-requested decision. It can use model quota. One request per PR head wakes the managed agent, subject to existing budgets. After the original turn completes, a human can request one additional attempt per head with `fleet pr fix --retry`. A native-only host receives instructions via the command output. Inspect, re-audit and explicitly publish any repair. There is no automatic retry or push loop.

The [GitHub adapter](../src/integrations/github.ts) delegates authentication, PR queries, creation and browser navigation to `gh`. The [delivery workflow](../src/orchestration/delivery.ts) uses the existing local gate and inbox. [Terminal formatting](../src/tui/format.ts) handles clickable links. The workflow borrows explicit repository and branch selection and recovery after uncertain creation from [Orca's PR client](https://github.com/stablyai/orca/blob/main/src/main/github/client/create/create-github-pull-request.ts).

## Terminal controls

Chat starts at the top of the conversation pane. The footer shows the model or CLI, effort, reported tokens, working directory and branch as space permits. At 18 rows or more, the footer adds a second line for shortcuts and alerts. A leading `~` marks a requested setting and a trailing `+` means usage is incomplete. Token counts include cached input for every CLI, so a Claude count is what the session read and wrote, not only what was billed at the full rate. The footer uses the integration branch once a plan exists, otherwise the checkout branch at startup. Type `/help` for commands.

A fresh chat keeps shortcut hints hidden. Press **?** for help or **←** for agents at any empty prompt. After the first message, these hints appear when the prompt is empty. A draft hides them. While the leader is busy, **Tab to queue** appears when a follow-up is ready to send.

When the footer shows **F2 to view**, press **F2** to focus the first active agent in Command Center. If anyone needs your attention, the **Needs You** count takes priority and **F2** opens that filtered list instead. **Esc** returns to your draft. Native terminals keep their own function keys.

Your messages start with **❯**. Agent replies show the Markdown content directly. Chat hides routine receipts after a successful turn. Waiting messages, uncertain delivery and outstanding confirmation requests stay visible. Use `fleet history` for the full record.

During a turn, the status line shows the phase and adds elapsed time after the first second. The **esc to interrupt** hint appears only when Escape can interrupt the leader. If a menu or the sidebar has focus, Escape returns to the prompt first. Interrupting the leader preserves the session and leaves workers and local commands running. The leader’s status line also counts user messages waiting for a later turn. Press **Ctrl+O** to expand or collapse recent steps without leaving your draft, and **Esc** to interrupt the leader. The line that shows a turn is alive names what is happening now first, then the time so far and, in the leader's thread, how many workers are active. A finished turn leaves what it did in the thread, between the message it read and its reply: a line such as `▸ 3 tool calls · 12s`, with the tool calls hung below it as branches. One call is shown at once, more stay folded. At the bottom, **Ctrl+O** toggles the active turn or the latest visible expandable turn. Scroll back with **PgUp** and **PgDn** to toggle the first visible expandable turn. Each turn keeps its own state. A worker's thread keeps the steps of each attempt the same way. When a result can be matched by call ID, the step shows its status, exit code or a recognized failure reason. Raw tool output stays in the log, which **l** opens in the team view. Press **Ctrl+T** to read the transcript and **Esc** to return to the draft. **F3** searches the transcript. Use **Enter** or **Shift+Enter** to move between matches and **Esc** to close search. **F4** also toggles activity details. Use `/team` for logs and diffs. Solo chat opens full width. With multiple participants excluding review, Command Center stays visible at 111 columns or more. On narrower screens it opens on demand.

The footer uses Pi-style token counts. In `↑1.2k ↓456 R2.0k W80`, the arrows show uncached input and output, and **R** and **W** show cache reads and writes. **CH** is the latest reported prompt’s cache hit rate. When the agent provides a context window, `12.3%/10k` compares the most recent request’s token count with that window. It does not use cumulative spend.

Fleet uses a native session total when available. **turn** marks a single turn and **last** marks a single model request. If only totals are available, the footer shows a compact count. A **+** means the reported total is incomplete. Narrow terminals omit details to keep the editor in place.

### Paste screenshots

Copy an image, then press **Ctrl+V** in Fleet chat. On macOS, use **Control+Shift+Command+4** to capture a selection to the clipboard. Each paste inserts a numbered marker like `[Image #1]` at the cursor. Add text or more images, then press **Enter**. **Backspace** after a marker or **Delete** before it removes the attachment.

Fleet uses Pi's native clipboard on the host running Fleet. A remote SSH host may have no access to your local clipboard. When only text is available, **Ctrl+V** inserts text. Native terminal panes keep their own shortcuts.

Images stay in the draft until you send them. Fleet saves sent files in the private Run directory. Live Codex and Claude leaders receive native image inputs, as do ACP leaders that advertise image support. Other routes and workers receive local file references and need permission to read them. Recalling a prompt from history restores the text only.

### Run a local shell command

Type `!ls` or `!git status` at an editable Fleet prompt. The prompt changes to a yellow **$**. Press **Enter** to run the command, or **Esc** to discard it. Each command runs in a new noninteractive shell in Fleet's project directory, including when you are chatting with a worker. A command can modify local files. Use it only for commands you trust.

Fleet streams stdout and stderr into the conversation and shows the exit status. **Ctrl+C** interrupts the local command and leaves the leader running. **Tab** never queues a shell command. Large outputs show only the last 200 lines within a 32 KiB text buffer.

**↑↓** recall recent inputs. **Ctrl+R** searches prompts and local commands. Type **!** then **Ctrl+R** to search only local commands. Selecting a match puts it back in the editor for review.

Local commands do not create a Run or call an agent. Fleet keeps the last 100 commands and their displayed output in memory per chat. It never adds them to the agent's context or saved Run. Opening another Run, starting a new chat or exiting Fleet clears this local history and stops any remaining local commands. Native CLI panes and decision answers keep their own input behavior.

### View or stop background terminals

When a local `!` command or an embedded terminal is running, Fleet shows the count beside **Working** or in the footer when space permits. Use `/ps` to return to a command's chat or reopen a native pane. Use `/stop` to interrupt one command or close one pane. The picker defaults to **Cancel**. Closing a native pane ends its process and can discard unsent input.

These commands only manage processes opened in this Fleet dashboard. Managed leader turns, automated workers and commands inside another agent's CLI stay under their own controls.

### Address a teammate or launch a local CLI

At an editable Fleet prompt, type @ to list team members and installed CLIs allowed for this Run. Use **↑↓** to select, **Tab** to complete or **Enter** to open. An exact team member name takes priority over an installed CLI.

| Input | Result |
| --- | --- |
| `@codex`, `@claude` or `@pi` | Open the native CLI in the current project or return to its running pane |
| `@codex check the connection pool` | Send a managed task to the current Codex leader or start a new Run with Codex as leader |
| `@backend` | Open the existing backend worker |
| `@backend check the connection pool` | Dispatch a ready external worker or queue the message in its inbox |
| `@leader` | Return to the Fleet leader |

A standalone native pane uses the CLI's normal configuration and permissions. It creates no Fleet Run. Type directly inside the pane to continue that native session. Press **Ctrl+X** then **F** to return to Fleet. Use **Ctrl+X** then **A** to switch panes without losing a draft.

**Adding a message at the Fleet prompt can start paid work.** Fleet delivers it through the managed protocol, independently of any standalone terminal. A managed CLI may require explicit model or provider settings. Existing workers keep their dependency and dispatch limits. Running workers read messages at checkpoints. Host-managed workers use the existing inbox. A worker instruction never creates a missing task, retries a stopped worker or starts an independent review.

### Switch between chat and a native terminal

Selecting a Claude worker with a confirmed session after its managed turn can open Claude Code in the right pane. Fleet starts the native CLI in the worker checkout with its recorded session ID. A running managed turn stays in Fleet's activity view. Other supported CLIs can still use full-screen `/attach`.

| Shortcut | Action |
| --- | --- |
| **Ctrl+X** then **A** | Focus Command Center, select another agent with **↑↓** and **Enter** |
| **Ctrl+X** then **J** | Toggle the Claude terminal and the Fleet thread for this worker |
| **Ctrl+X** then **F** | Return to the leader or the team overview |
| Wheel, trackpad or **PgUp** / **PgDn** | Scroll normal terminal history when available |

This experimental pane uses node-pty and xterm/headless. No tmux or daemon is required. The Fleet thread shows managed messages and activity. Private terminal keystrokes and output stay in the native pane. Use your terminal's text selection and paste controls. Image paste and terminal-specific key protocols may vary.

Switching views keeps native processes alive. Exit standalone CLIs before quitting Fleet. An attached worker stays exclusively reserved until you exit its CLI, which you must do before changing Runs. Fleet checks the checkout on return and flags changes for inspection before handoff. Embedded processes live only for this dashboard session. SSH reconnect recovery for these panes is not supported.

### Command Center

At an empty Fleet prompt, press **←** to open and focus Command Center on the current participant. With a draft or inside an embedded terminal, press **Ctrl+X** then **A** instead. **↑↓** browse without opening a thread. **Enter** opens the selection and **Esc** returns to your draft. **←→** switch between All and Needs you. **?** shows sidebar shortcuts.

By default, **Working**, **Ready** and **Inactive** group the current Run’s participants by status. Press **Ctrl+G** in the sidebar to group by agent CLI instead. Each agent lists task goals with the participant name and state underneath, active work first. Completed tasks remain available. Standalone terminals appear as **Interactive** under **Ready** because Fleet does not infer activity from terminal output.

Counts include every matching entry, even when collapsed. Each group previews three entries. Select **Show more (N)** and press **Enter** to reveal the remaining N entries, or **Show less** to collapse that group. Switching directly to a hidden task reveals it automatically.

Run `/sidebar` to pin or unpin the left pane for this dashboard session. When hidden, the pane closes when focus returns to chat. With a draft, **←** and **Ctrl+B** move the cursor left. In Command Center press **t** for the team view. **Needs You** flags decisions. A pending decision appears where you type: choose with **↑↓** and **Enter** or press its number, or type the answer when no options are listed. **Esc** sets it aside and `/decide` brings it back, with a half-written answer as you left it. A message and an answer are typed in separate fields, and what you are typing keeps its destination: a decision that arrives while you write a message waits until the message is sent or cleared, and an answer whose decision was settled elsewhere is sent nowhere. The leader’s conversation shows every pending decision, a worker’s its own.

The dashboard uses your terminal's own foreground, background and ANSI palette. The selected task has a pointer and reverse video. Status labels and the expanded footer use semantic colors. In a conversation your own messages and the editor stand on a shade of the terminal's background, a step toward its text color, so it suits a light theme and a dark one and follows a theme change. A terminal that does not report its colors shows them unshaded. The welcome and the summary of your time away stand in a frame. Nothing else in a thread does. Set `NO_COLOR=1` for plain text styling. The overview counts completed worker tasks and reported tokens across roles. A trailing `+` marks incomplete usage. In narrow splits, the selected worker’s provider and model move to the footer. Press **?** for shortcuts.

At 110 columns and 12 rows the roster and live preview sit side by side. Smaller panes keep one list with a summary below it. The roster uses about 42% of the width. Compact rows keep provider icons, task names, state and tokens. Larger panes add the full vendor column. Long previews wrap. Press **Space** to fold or expand a managed team. Move with **j/k** to see the leader’s report, changed files, recorded check counts and failures, or the reviewer’s verdict and findings. **Enter** opens the full evidence. The preview labels a superseded review or a different HEAD and keeps old findings in Enter. During a verification retry the old result is hidden. New verification records carry the worker attempt ID. Managed runs group workers and review under the leader. Host-managed runs keep a flat list.

**Needs You** appears for a human decision, login, native host change, exhausted attempt budget or required owner approval. Press **!** to cycle through flagged rows and **g** to answer a decision. When a managed run clears its delivery gate, the leader row suggests `fleet pr allow` if you intend to publish. This reminder grants no permission. The leader handles routine coordination within the existing plan and limits. A failed test or review alone does not page you.

In Command Center, each conversation keeps its title color as the list changes. A blue **●** marks unread messages, a red **!** signals failure, a red **●** requests attention, a green **●** indicates work in progress and a gray **○** means idle or finished. Unread takes priority until you read the thread. The blue row follows keyboard focus. With `NO_COLOR`, **•** marks unread and **◆** requests attention.

The roster uses **•** for unread direct messages across dashboard restarts. Fleet saves an empty local read marker in the run directory when you reach the bottom of the thread. Visit the latest message in **m** to clear it locally. Selecting a row leaves the mark in place. This never acknowledges protocol events or starts an agent.

Layout references include Orca’s [agent rows](https://github.com/stablyai/orca/blob/main/src/renderer/src/components/dashboard/DashboardAgentRow.tsx) and [terminal preview](https://github.com/stablyai/orca/blob/main/src/renderer/src/components/dashboard/terminal-preview/AgentTerminalPreview.tsx).

Closing the dashboard, or starting another objective from it, never interrupts the leader. A separate process owns its session, finishes the turn and any waiting messages, then exits. Later worker events wake the leader as usual. Use `/resume` or `fleet --resume ID` to see tool activity and the result. Text streams live only in the dashboard that started the turn. Use `fleet stop leader` to stop it. Attaching to the leader still ends its current turn first.

**Notifications.** When no dashboard has a Run open, Fleet tells you what happened to it. Four events are announced: a decision is needed (`decision`), the leader is blocked (`blocked`), a task finished or failed (`done`), and a reply arrived with nothing left running (`waiting`). One change to a Run sends at most one notification.

Choose where they go with `/notify` in the dashboard or `fleet notify` in a shell. Both do the same thing.

| Command | Effect |
| --- | --- |
| `fleet notify` | Show the current channel and events |
| `fleet notify feishu URL` | Send to a Feishu or Lark bot webhook |
| `fleet notify dingtalk URL` | Send to a DingTalk robot webhook |
| `fleet notify wecom URL` | Send to a WeCom (WeChat Work) group robot webhook |
| `fleet notify slack URL` | Send to a Slack incoming webhook |
| `fleet notify telegram URL` | Send through a Telegram bot. The address is `https://api.telegram.org/botTOKEN/sendMessage?chat_id=ID` |
| `fleet notify desktop` | Desktop notifications: `osascript` on macOS, `notify-send` on Linux when installed. This is the default |
| `fleet notify command COMMAND` | Run a shell command that reads `FLEET_NOTIFY_TITLE`, `FLEET_NOTIFY_BODY`, `FLEET_NOTIFY_RUN` and `FLEET_NOTIFY_REPO` |
| `fleet notify off` | Send nothing |
| `fleet notify events decision,done` | Announce only the events listed |
| `fleet notify test` | Send a test notification |

Choosing a channel sends a test at once and shows the answer, because a bot that requires a keyword or a signature refuses a message without telling the sender. Webhooks that require a signature are not supported. Webhook channels honor `HTTPS_PROXY` and `NO_PROXY`. If your bot requires a keyword, use `Fleet`: every notification starts with it.

The choice is saved for your user in `~/.coding-fleet/settings.json`, readable only by you. It applies to all your repositories and is never written to one, since a webhook address is a secret. `FLEET_NOTIFY` overrides the channel for one shell: `off`, `desktop`, a channel with its address such as `feishu:URL`, or a shell command. A notification can quote an agent's reply, so a webhook or command sends that text to the service you chose.

When you reopen a Run after more than a minute away, the leader chat ends with a short summary: how long you were away, what the workers reported, what is still running, the latest review and whether a decision waits for you. It disappears when you send a message.

An interactive `fleet run` opens the leader chat. Type `/new` and an objective to start another Run. The new Run starts without the previous Run’s publication permission or idempotency key. Resuming the same Run preserves its publication policy.

To continue directly in a supported provider CLI, type `/attach` in a chat, press **a** in the team view or use `fleet attach` for the leader and `fleet attach TASK` for a worker. Add `--json` to preview the command without launching it. Only users can attach. Fleet requires a confirmed session for the current assignment and the original working directory. After a handoff, wait for the new session. A missing worker checkout never falls back to the project root.

While attached, Fleet holds the session for you. Pending messages can wake an idle leader after you exit. Interactive work does not count as a managed turn. If you change an unfinished worker’s checkout, inspect the diff and hand off the changes before finishing.

Select a task and press **m** to chat. **Enter** sends one message and leaves the thread open. **Shift+Enter** starts a new line (use **Alt+Enter** or **Ctrl+J** where the terminal cannot tell it from Enter). A multi-line paste stays one message, and a paste over ten lines collapses to a marker until you send it. A message holds up to 4,000 characters. Type **/** to open the command menu with `/agents` selected. It opens below the prompt when there is room and above it near the bottom of the terminal. Up to eight commands appear at once. A blue bar highlights the current row, or a pointer when color is disabled. Type a prefix to filter. If no prefix matches, Fleet tries a fuzzy match (for example, `/rs` finds `/resume`). Use **↑↓** to select, **PgUp/PgDn** to page through matches, **Tab** to complete, **Enter** to run or **Esc** to dismiss. To quit, type `/quit` in full or select it explicitly.

At an empty prompt, **←** focuses Command Center and **?** toggles shortcuts. Use `/agents` for the searchable agent picker. The picker highlights the current participant. Type to filter agents by name or CLI, or search `/resume` by objective or Run name. The best match is highlighted. Press **Enter** to open it or **Esc** to go back. Pick an existing participant to switch conversations or a compatible CLI marked *New chat* to start a separate Run on your next message. The previous Run stays available through `/resume`. With a draft, **←** moves the cursor as usual.

The prompt follows the conversation until it fills the terminal, then stays at the bottom as messages scroll. In terminals with mouse reporting, the wheel or trackpad scrolls the conversation even over the prompt. On larger screens, a tip below the activity line shows shortcuts for the current task.

Press **Ctrl+R** to search prompts you sent to this participant in the current Run. Type to filter the list, then press **Ctrl+R** again or **↑↓** to move between matches. **Enter** puts the full prompt back in the editor for changes. **Esc** returns to your draft.

Agent replies render as Markdown. With an empty prompt use **Alt+←/→** to switch participants. **Tab** queues a follow-up while the leader is busy. Use **PgUp/PgDn** to scroll. **Esc** interrupts the leader’s turn and its session stays, so your next message continues it. From a worker’s thread **Esc** returns to the leader. **Ctrl+C** backs out one step at a time: it clears the draft, then interrupts the turn, then leaves on a second press. **Ctrl+D** leaves when the draft is empty. **↑↓** move through a draft and recall what you sent to this participant before, also in earlier sessions. `/resume` lists the other Runs in the repository by what was asked and opens the one you pick. Exiting leaves chat replies in Fleet without repeating them in the shell. If the leader is still working, Fleet prints how to resume or stop it. In split view the team list scrolls just enough to keep the selected participant visible. Drafts and reading positions stay in memory per conversation. Scrolling up pauses auto-follow until you return to the bottom or send. Reopening details restores your place for the same attempt. Sent messages live in the Run mailbox. This follows Orca’s [recipient and thread routing](https://github.com/stablyai/orca/blob/main/src/cli/orchestration/messages/message-send-handler.ts) and [mailbox ownership](https://github.com/stablyai/orca/blob/main/src/main/runtime/orchestration/db/messages/mailbox-consumer.ts) using Fleet's existing local events.

- Sending to a managed leader can spend a turn. Switching views, reading history and typing are local. An open chat never starts another worker.
- Worker messages are asynchronous. The worker reads its inbox at checkpoints and can answer with `fleet send user --message TEXT`. A queued message has no guarantee of a reply before exit. Chat always sends an ordinary message, even while a worker awaits a leader reply. Only an explicit reply answers that question. Use **g** for human decisions. Native subagents rely on the host to relay messages.
- The review and completed workers are read-only. Ask the leader about the result or inspect the recorded evidence. After a change of assignment reopen the thread before sending.

Press **Enter** on a roster row or run `fleet status review` or `fleet status tests` (replace `tests` with your task ID). The result appears above session metadata. Recorded checks show exit codes. Reviews show coverage, findings and simplicity assessments when supplied. Worker reports are agent statements. Missing evidence stays absent. No model summarizes the logs.

| Key | Action |
| --- | --- |
| ↑ ↓ or j k | Select a task or scroll |
| Space | Fold or expand a managed team |
| ! | Jump to the next flagged task |
| a | Attach to the selected provider session |
| m | Open the selected conversation. Use Alt+←/→ at an empty prompt to switch and /team to come back. |
| i | Read event history and receipt status |
| u | Refresh GitHub status once |
| p | Open the linked GitHub PR |
| g | Answer the selected task’s pending human decision. In a conversation it is asked inline. |
| Enter | Inspect results and session details, or send inside a chat |
| l / d | Read recent output or inspect changes |
| Esc | Close a detail view, or return to the conversation |
| r / s | Request resume or stop for this managed CLI attempt |
| y / n | Confirm or cancel |
| q / Ctrl+D | Leave the dashboard. The leader and workers keep running. Ctrl+C asks once before leaving. |

Concurrent writers publish a lock directory with a unique owner marker. After a crash, contenders remove only the dead owner’s marker and compete to replace the empty directory.

The roster refreshes local state every two seconds. Detail, log and patch views are snapshots. Reopen them to refresh. `fleet status --watch` disables control keys. Piping the bare command returns one status snapshot. No model calls are made to refresh the UI.

```sh
fleet status
fleet status api --json
fleet status --watch
fleet logs tests
fleet diff tests
fleet stop tests
fleet resume tests
```

The roster shows cumulative task tokens across handoffs. `fleet status TASK --json` breaks reported usage down in `tasks[0].tokensByVendor` by the vendor recorded on each attempt. A null count means no reported usage. `partial` flags incomplete totals. The current vendor label identifies the current assignment only.

At 80 columns the roster keeps task, vendor, state and tokens visible. Wider terminals add model and other details. Use `fleet status api --json` for full identifiers. When acting on a snapshot, pass its `--attempt ID` and, when available, `--session ID` to `stop`, `resume` or `handoff`. A stale identifier rejects the action. Refresh before deciding again.

### Recovery and reassignment

**Example — continue an agy draft with DeepSeek.** If Antigravity reports an explicit quota error in its terminal result, the leader can skip a futile retry and select a different pinned route. A generic 429 or a claim in model prose does not grant this exception. For manual coordination, after inspecting the diff, use the provider and model ID authorized in the plan.

```sh
fleet handoff api --agent pi --provider deepseek --model "$DEEPSEEK_MODEL" --summary "Parser done. Finish cursor tests."
fleet dispatch api
```

If only verification remains after a handoff, use `fleet dispatch api --verify-only` or `fleet dispatch api --wait --verify-only` in place of the dispatch above. The transferred change must be nonempty and its tree must remain unchanged. Commit the exact work, finish and run the normal audit. A provider failure such as Codex `turn.failed` blocks completion even with exit code zero.

**Failed checks.** A verify task never authorizes writes, including during repair. A verify-only fleet must keep the integration SHA at the base. A failed pinned check records `verification_failed`. Retry `fleet finish TASK` for transient failures within the four-check budget, including the original `--session` for native tasks. For a code fix, settle active work and run `fleet repair --plan FILE --commit SHA --reason TEXT` at the current integration SHA. Use new task IDs, authorized routes and paths covered by integrated implementation tasks. After integrating the fix, claim the requeued verification task on the new commit and repeat verification, audit and gate. Two repair rounds are available. A purely read-only plan needs a separate authorized implementation plan for code changes.

**Pauses and limits.** A Codex thread ID without a completed turn cannot finish a task. Inspect the diff and resume the confirmed session. After `fleet stop api`, managed agents must wait for a human to resume or hand off the task. After three failures in a row, inspect `fleet status api`. Failed starts and attempts that fail, time out or produce no output count. A completed attempt clears the count and a user stop does not add to it. A human can authorize one more attempt with `fleet resume api --once` or `fleet handoff api --agent claude --summary "Continue the saved draft" --once` followed by `fleet dispatch api --wait`. Route, snapshot, Resume First and handoff limits still apply. Managed roles cannot grant themselves an attempt.

On an explicit login expiry (`login_required`), sign back into the original tool locally and use `fleet resume api` when session identity is confirmed. Fleet preserves the worktree and pauses automated retries and reassignment. Check `fleet status --json` for `progress.login`. Use `fleet resume leader` for the leader or rerun `fleet audit` for a fresh review. A human can explicitly override a worker handoff with `--reason`. Do not send tokens, cookies or login codes through messages.

The replacement starts a fresh provider session on a new worktree containing the scoped snapshot, including non-ignored uncommitted work. The former checkout and session record remain available. Private model memory and ignored files stay behind. If the provider does not emit a recognized error, a human may record an explicit `--reason`. Fleet never grants a new provider access on its own.


- `fleet dispatch api` records a launch ID and PID before returning. A failed preflight emits `dispatch_failed` with the reason. Inspect the checkout and CLI, then dispatch again. Use `fleet recover api` if the dispatcher died before startup. The default limits are four dispatches and four worker attempts. No timer retries a model call.
- For a confirmed stopped CLI session, try `fleet resume api` before switching. A human can supply a handoff `--reason` for an unavailable session. If verification modified the checkout, handoff restores the pre-verification tree and retains the original checkout for inspection.
- To change the reviewer, run `fleet handoff review --agent gemini --summary "Quota exhausted"`. To move a Codex task to Claude and reserve Codex for independent review in one step, run `fleet handoff api --agent claude --reviewer codex --summary "Continue parser tests"`. Use pinned routes. The short reviewer selector must identify one route. A cross-vendor plan must retain an external reviewer and at least one different developer vendor. A reviewer change invalidates previous approval, audit and publication evidence. Run a new audit.

Logs summarize provider events from the last 100 stdout lines within 64 KiB. Use `fleet logs tests --follow` for live output pinned to that attempt. Immediately after dispatch, following waits up to five seconds for that dispatch's log. It never switches to a replacement worker. Following ends when the attempt exits or changes. Incomplete or invalid events display a marker instead of unparsed fragments in the default stdout view. Use `--tail 20` (1–1000), `--stderr` for diagnostics or `--raw` for original events with terminal controls sanitized. With `--follow --json`, each line is a JSON string. Logs may include private data.

 Diff shows the patch from the task base and lists untracked names. Review contents of new files separately. Stop requests interrupt only a live managed CLI process group, potentially mid-write. Inspect the checkout before resuming. A targeted resume uses the same binary, worktree, model, effort and recorded ID once. If work is complete use `fleet resume tests --verify-only`. A login failure before a retry returns an ID preserves the previously confirmed target for a user retry only. No new completion evidence is inferred. Missing initial or mismatched IDs block resume. Matching IDs cannot prove memory recall. Requested IDs alone cannot start a retry. A successful worker process without the expected identity enters `inspection_required`. Inspect its diff before handing it off. Finish and delivery also recheck identity. External reviews require a distinct observed session. Pi may instead use a fresh, restricted `--no-session` review in a separate checkout with a matching reported backend. Native reviews still rely on host attestation. Native subagents remain under the original host, including messaging, stopping and recovery.

## How it works

| Interface | Best for |
| --- | --- |
| `fleet` in an interactive terminal | Chat, task navigation, progress, interruptions and human decisions. |
| CLI subcommands | Native agent calls, scripts, diagnostics and recovery with explicit arguments, exit codes and optional JSON. |

Both interfaces call [shared orchestration code](../src/orchestration). For example, choosing a decision in chat and running `fleet gates resolve` use the same validation, save the same answer and wake the leader only when needed. Live and background turns share message claiming, progress accounting and reply delivery. See the [contributor guide](../AGENTS.md) for where to add new behavior.

Engineering governance follows the work from the first task assignment to the PR. The native agent coordinates the team. Both the CLI and TUI use the same local task records, session receipts and audit results.

```mermaid
flowchart TD
  U["Human objective"] --> A["Native agent plans the work"]
  A --> P{"Plan and scopes valid?"}
  P -->|Revise| A
  P -->|Yes| W["Fleet reserves task worktrees"]
  W --> N["Host delegates native sessions"]
  W --> C["Fleet dispatches local CLIs"]
  C -->|Interrupted| R{"Confirmed session available?"}
  R -->|Yes| S["Resume in the same worktree"]
  R -->|No| H["Inspect and hand off on an approved route"]
  S -->|Still blocked| H
  S -->|Completed| I["Host integrates task commits"]
  H -->|Completed| I
  N --> I
  C -->|Completed| I
  I --> Q["Check history, run tests and review the commit"]
  Q --> G{"Local gate passes?"}
  G -->|Repair within existing scope and budget| W
  G -->|Yes| L["Verified local commit"]
  L -->|Human authorizes publication| D["Git pushes the SHA and gh creates or reuses a PR"]
  D --> V["Human inspects the verified PR link"]
```

### Five layers of engineering governance

| Layer | What Fleet checks | When it matters |
| --- | --- | --- |
| 1. Planning | Dependencies, conflicting paths or contracts, concurrency and reviewer diversity | Two tasks that write the same path need an explicit order. |
| 2. Execution | Exclusive claims, worktree snapshots, task scope and human decisions | An out-of-scope change blocks task completion. A rejected approval keeps the task blocked. |
| 3. Recovery | Session identity, attempt limits and pinned handoff routes | Resume First preserves partial work. If verification changed files, handoff restores the pre-verification snapshot and retains the old checkout. |
| 4. Quality | Trusted check commands, exit codes, reviewer identity and findings for the integrated SHA | A plan cannot replace a pinned test command with `true`. A recorded author session cannot approve its own work. |
| 5. Delivery | Paths across commit history, protected changes, audit freshness and the publication target | Reverting an out-of-scope file leaves it in history. Fleet blocks delivery even when the final diff looks clean. |

### Verification and review evidence

Use a task with `"type":"verify"` and `"after":["api"]` to check integrated work without a new commit. The worker must leave its checkout unchanged. At `finish`, Fleet runs the pinned commands in a detached checkout and records their results against the task base. The final audit checks the integrated SHA independently. Implementation tasks still require a scoped commit. Fleet checks each task’s own history before acceptance, even when another worker owns a reverted path.

A reviewer must be independent of every recorded developer and leader session. The review JSON includes `simplicity` with three one-line assessments, as shown here.

```json
{"reuse":"Uses the existing cursor parser","dependencies":"No new packages","complexity":"One validation branch"}
```

Fleet checks the presence of these assessments. The reviewer owns their substance.

### Who decides

| Decision | Native agent | Fleet | Human |
| --- | --- | --- | --- |
| Team and plan | Breaks down the objective and chooses workers, models and effort | Validates the plan and enforces the concurrency limit | Authorizes providers and defines scope |
| Implementation | Reuses code, writes changes, tests and integrates commits | Isolates worktrees, records events and checks scope | Resolves decisions and can veto work |
| Recovery | Inspects progress and requests resume or reassignment | Verifies session evidence, preserves snapshots and limits attempts | Can record a reason to skip an unavailable session |
| Review | A separate reviewer evaluates correctness and coverage | Runs pinned checks and validates review evidence against the SHA | Signs off on protected changes |
| Publication | Prepares the PR and reports its link | Checks the gate and verifies the remote SHA through Git and `gh` | Publishes directly or grants a managed leader one attempt. Retains merge authority. |

#### Keeping changes small

**Choose the smallest maintainable solution.** A well-maintained library can be the simpler choice. For example, if a feature must read spreadsheets with formulas and multiple sheets, a proven parser may cost less to maintain than a custom implementation.

- **Author** — Follow the [Skill’s minimalism guidance](../skills/fleet/references/minimalism.md). Check existing code and standard libraries first. When a dependency fills a real gap, explain the gap, alternatives, license, transitive dependencies and maintenance or security costs in the PR. Follow the repository’s lockfile conventions.
- **Reviewer** — Assess whether the library earns its place and whether tests cover the behavior the project relies on. Fleet leaves that judgment to people and agents.
- **Fleet** — Changes to protected manifests such as `package.json`, `go.mod`, `pyproject.toml` and `Cargo.toml` require human sign-off on the audited SHA. This is a path check. It applies even to unrelated edits in those files. Teams can protect additional paths or pin existing license and dependency checks in the [base policy](../skills/fleet/references/verification.md). These checks run independently of whether the worker loaded the Skill.

The interface borrows command discovery and machine-readable output from [Orca](https://github.com/stablyai/orca/tree/main/src/cli) and [kubectl](https://kubernetes.io/docs/reference/kubectl/), and keyboard navigation from [K9s](https://github.com/derailed/k9s).

### Execution boundaries

- Codex, Claude Code, Gemini CLI, Antigravity, Pi and OpenCode use their own binaries. DeepSeek, Kimi, GLM and MiniMax can use confirmed Pi or OpenCode backend IDs. Model catalogs and session support depend on local CLI versions. Antigravity here is restricted to confirmed Gemini models.
- Local records and private logs live under the Git common directory in `fleet-node/NAME`. Worktrees share history, credentials and machine access. Always use isolated, least-privilege environments. No local state file is tamper-proof against a process with the same user privileges.
- The host integrates commits. Checks and review run in separate detached checkouts for external reviewers. A native reviewer supplies host-attested evidence. Protected changes require an explicit human approval record. A changed integration SHA invalidates the gate. Local checks work without remote CI. Required repository checks and branch protections still apply.
- Use a full Git checkout for delivery. Audit and gate check paths across all commits from the trusted base, including merge parents and reverted changes. Out-of-scope history blocks delivery. Protected paths require sign-off even when reverted. This path check cannot detect secrets in allowed files.
- Pin mandatory command arrays in the trusted base [policy](../.coding-fleet.json) under `checks`. Every `required_checks` name needs a matching entry. Fleet includes those commands automatically and rejects plan overrides. The gate compares executed arguments to the plan and policy. Check scripts and candidate code still need a trusted execution environment.
- For standalone verification use `fleet verify --base SHA --worktree` or `fleet verify --base SHA --head HEAD`. Read [verification](../skills/fleet/references/verification.md) for policy semantics.

## Development

The CLI, terminal dashboard, adapters and tests use TypeScript, like the [Orca CLI](https://github.com/stablyai/orca/tree/main/src/cli). Node 24 executes erasable TypeScript directly. The TypeScript compiler and Node declarations are development dependencies. The terminal panes and tests both use headless xterm. `src/tui` uses pi-tui at an exact version, because its minor releases can break the API. The release archive includes the locked runtime packages, so installing never runs npm. CI checks strict types before running the suite.

```sh
npm ci --ignore-scripts
npm run typecheck
npm test
```

Tests create disposable Git repositories, fake CLI processes and offline release fixtures. Interactive tests use pseudo-terminals. On macOS, set FLEET_TEST_PTY_PYTHON to the absolute path of Python 3.9 or later to enable keyboard tests. They never request a real subscription.

### Optional live smoke test

For an optional **paid** native session check from a source checkout, run `node scripts/smoke.ts --live --agent claude` or `node scripts/smoke.ts --live --agent agy --model "$GEMINI_MODEL" --transport acp`. Backend clients also need `--provider` and `--model`. The script uses your local credentials in a disposable Git directory and requests two turns at most. It verifies the session ID and recall of a random identifier. No real CLI call runs in CI. The [host workflow](../skills/fleet/references/fleet.md) covers full manual delivery checks.

[Apache License 2.0](../LICENSE).

## Manual releases

Pull requests run the tests their change can affect: none for prose, a changed test file alone, and everything for any other change. [`scripts/affected.ts`](../scripts/affected.ts) holds the rules, and `node --test $(node scripts/affected.ts)` runs the same selection locally. Merging to main does not publish anything. To ship a tested main commit, set the package version and lockfile, update [release notes](release.md), then choose **Actions → Publish Fleet → Run workflow** on main and enter a tag such as `v0.2.0`. Alternatively, explicitly push the same commit to `publish/v0.2.0`. Use only one trigger. The job checks the version and main SHA, builds the archive and publishes it alongside `install.sh` and `SHA256SUMS`. It never publishes to npm.
