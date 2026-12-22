# Fleet

**One prompt for implementation, regression tests and independent review on one commit.**

Fleet is the team of coding agents working on your change. **Your current agent orchestrates the team.** This skill lets it launch other vendors’ local CLIs, preserve interrupted work and verify a specific commit locally. No remote or CI is required. Engineering Governance is the design philosophy behind those checks.

**[Early Preview](CHANGELOG.md)** · [Install](#install) · [Worker selection](#how-fleet-chooses-workers) · [Recovery](#resume-first) · [Architecture](#architecture) · [Contributing](#contributing)

## Quick start

On macOS or Linux with Git and Python 3, review the [installer](install.sh) and run this once for all your repositories.

```sh
curl -fsSL https://raw.githubusercontent.com/gtchaos/engineering-governance-skill/main/install.sh | sh
```

Restart your agent in a Git repository. Use `$fleet` in Codex, `/fleet` in Claude Code or ask your host to use Fleet.

> $fleet Add cursor pagination to the orders API. Use my authorized local agents. Test empty pages and invalid cursors. Get independent review, open one PR when checks pass and report any configured CI checks.

> /fleet 给订单 API 加游标分页。使用我已授权的本地 Agent，覆盖空页和无效游标。通过测试和独立评审后提交一个 PR，若配置了 CI 则跟踪结果。

The installer follows `main`. See [Install](#install) for a pinned preview. You control which providers may see your code. Worktrees share host access. Use a sandbox for sensitive work.

## What happens next

- **One provider.** The host uses native subagents when available. For example, Codex can delegate implementation and review to separate agents.
- **Multiple providers.** With Codex, Claude Code and Gemini CLI available, the host could assign the API to Claude, regression tests to Codex and independent review to Gemini. The host chooses roles based on the task and your permissions.

With multiple eligible vendors, the host should use at least two across development and review. Even a host with only same-vendor subagents can run `fleet.py launch` for another vendor or `close` for external review. This requires local command access. If a route is blocked, the host should explain why. Fleet can verify participation among declared providers, but cannot detect a provider omitted by the host.

**What you get back.** The host reports who did what, which checks ran, their exit codes and the exact commit reviewed. A new commit invalidates the previous audit. Failed local checks or missing review block submission. If requested, the host opens one PR, tracks configured checks and updates that same PR for repairs.

[Verify a change](#verify-a-change) · [Fleet workflow](skills/engineering-governance/references/fleet.md) · [Design influences](#design-influences)

## See who is doing what

After dispatch the host pairs session names with concrete tasks. For example, a change spanning two repositories might look like this.

| Task | Vendor | Model | Effort | Session ID / host reference | Tokens | State |
| --- | --- | --- | --- | --- | ---: | --- |
| CLI · handle rebuild | 🟢 OpenAI | ? | ? | ? | ? | Implementing |
| Agent · renew lease | 🟢 OpenAI | ? | ? | `/root/agent` (host) | 1,240 | Done |
| Manager · check renewals | ✨ Google | Gemini (requested) | ? | `12345678-1234-1234-1234-123456789abc` | 2,306 (partial) | Running |
| Independent review | 🟠 Anthropic | Default | High requested | — | — | Reserved |

Ask “Which tasks are running?” for an updated roster. Vendor icons are text markers. Native session labels and activity come from the host. Each progress update and the final summary include the full roster, including completed tasks. Updates follow events. The host controls terminal rendering. Fleet does not pin a live panel or poll workers.

For a local view, run the following inside the repository, replacing `pagination` with your fleet ID.

```sh
python3 ~/.engineering-governance/skills/engineering-governance/scripts/fleet.py --fleet pagination status --brief
```

This reads recorded state without contacting models. External workers and reviewers show requested and observed model and reasoning effort separately. Native settings come from the host. A question mark indicates missing evidence. A model name containing “High” alone does not confirm an effort setting. An assignment alone does not establish that a native session started. Omit `--brief` for the full JSON record. See [progress reporting](skills/engineering-governance/references/fleet.md#show-task-progress).

## Engineering Governance

**Native agents orchestrate. The repository defines acceptance.** The host already knows the conversation, available tools, model choices and permission boundaries. The repository knows its protected files, tests and approval rules. This skill connects the two.

- Prefer the smallest complete change. Reuse code before adding dependencies. Keep validation, accessibility and regression tests intact.
- Use native delegation when the host can enforce the required isolation. A small fix needs no fleet state.
- Preserve evidence across sessions. A successful process exit, a model's opinion and an actual test result answer different questions.
- Keep the final decision with the repository's trusted CI and reviewers. Loading this skill grants no permission to publish, merge or deploy.

## Architecture

```mermaid
flowchart TD
    U["User goal and authorized providers"] --> H["Host agent · plan, delegate, choose models"]
    H --> S["SKILL.md · scope, risk and minimal change"]
    S --> A["Single agent or native subagents"]
    S --> F["Optional fleet.py · task contracts and worktrees"]
    F --> M{"Authorized providers"}
    M -->|One| N["Native subagents"]
    M -->|Several| X["Host launches local CLIs in isolated worktrees"]
    X --> I
    N --> I["Host integrates task commits on a dedicated branch"]
    I --> V
    A --> V["verify.py · Git diff and trusted base policy"]
    V --> D{"Delivery path"}
    D -->|Single change| E["Report checks and review evidence"]
    D -->|Fleet| C["fleet_audit.py · measure tests and validate review at one SHA"]
    C --> G["gate · require current passing audit"]
    G -->|Findings| H
    G -->|Pass| L["Local acceptance complete"]
    L -->|Publication authorized| PR["Host creates or updates one PR"]
    PR --> P["Repository approvals and configured checks"]
    P -->|Changes requested| H
```

### Three layers

| Layer | Question | What enforces it |
| --- | --- | --- |
| L3 · Execution isolation | Who can change which paths, and when? | The host assigns ownership. Optional fleet checks validate the dependency graph, reject unordered shared resources and check task diffs. |
| L2 · Engineering minimalism | Can we solve this with less code? | [Implementation guidance](skills/engineering-governance/references/minimalism.md) and [review checklist](skills/engineering-governance/references/review-checklist.md). These require judgment. |
| L1 · Verification | What passed on this exact revision? | Git checks, policy from the trusted base, measured fleet test exits and commit-bound audit records. The repository controls merge requirements. |

### What belongs where

| Owner | Responsibility |
| --- | --- |
| Host agent | Understand the goal, split work, select authorized models and reasoning effort, delegate, resolve conflicts, choose retries, publish when authorized and monitor configured checks. |
| Skill and scripts | Define contracts, check scope and protected paths, preserve handoff state, measure checks and reject missing or stale evidence. |
| Repository | Define checks and owners. Enforce approval, branch protection and deployment policy. |

Use the host's [Codex subagents](https://developers.openai.com/codex/subagents/), [Claude Code teams](https://code.claude.com/docs/en/agent-teams) or [Gemini CLI subagents](https://geminicli.com/docs/core/subagents/) where available. The host owns scheduling, retries and provider access. Fleet discovery looks up local tools without reading credentials. One authorized provider uses native subagents. With several, the host can launch individual CLI workers in their assigned worktrees. There is no separate scheduler or subscription manager.

## How Fleet chooses workers

Reserve a viable independent reviewer before assigning work. With a native host and only one other vendor CLI, use native development and that CLI for review. Fleet checks executable paths and vendor diversity. Account access and model readiness remain host checks.

Eight installed agents give the host options. For an orders API change it might start two workers together, one to implement pagination and one to test the agreed contract. After integration a third session reviews the exact commit. If the contract is still changing, tests wait. A small edit outside Fleet can stay with the host.

| Decision | Default |
| --- | --- |
| Team size | The host picks the smallest useful team from dependency-ready tasks. Fleet enforces three simultaneous task claims per fleet by default. The host can set a positive `init --max-workers N` and reads free slots from `status`. |
| Provider and model | Honor user constraints, check access and tool support, then choose by task needs. Prefer a different vendor for independent review when available. No fixed vendor ranking or automatic subscription probing. |
| Reasoning effort | Low for mechanical changes, medium for routine development and tests, high for risky design or review. Use native defaults when controls are unavailable. CLI effort overrides support Codex, Claude, Antigravity and Pi. |

The host explains its choices before starting and revisits them as tasks finish. A claim reserves capacity until `finish` or safe `release`. The coordinator and later review are separate. The limit applies to governed claims only. The host controls native processes. See the [dispatch rules](skills/engineering-governance/references/fleet.md#choose-the-team-before-dispatch).

### Authorization and failure recovery

The host verifies repository permissions and account access, then supplies an explicit provider list. Discovery alone cannot authorize a worker. The host checks installed CLI capabilities and account readiness with native tools. For Pi and OpenCode, confirm model IDs using authorized catalogs, which may contact providers. Group routes by actual vendor before dispatch. For example, `--provider company=openai` identifies a custom OpenAI route. Custom vendor mappings are host assertions.

Worker and reviewer receipts separate `requested` and `effective` settings. Pi checks the final assistant model in JSON events. Other model identities and unreported reasoning levels remain unknown. Finish existing runs before upgrading. New runs use state version 9.

### Google Antigravity

The installer recognizes `agy` even without `gemini`. Check `agy models` and authorize a Gemini model. The host can select Antigravity for development or independent review using `--provider agy --model "$MODEL"`. Fleet counts both routes as Google. Use a read-only isolated reviewer. A live review through `close` checks the integrated commit. Separate design notes cannot replace that review.

### Resume first

Ask “Resume only manager in its original session and stop if unavailable.” The private roster shows the host reference or CLI session ID when available. A host label such as `/root/manager` is meaningful within that host. Native recovery depends on the host retaining the session.

For a stopped CLI worker, inspect its changes and copy the command from `status --brief`. A stale running record needs `recover` after confirming the process has stopped. The command below attempts one continuation with the recorded model, effort and worktree. It checks the assignment and session and respects the four-attempt task budget. No automatic fallback runs.

```sh
python3 ~/.engineering-governance/skills/engineering-governance/scripts/fleet.py --fleet pagination resume --task api --worker dev-api --session "$SESSION_ID"
```

Requested IDs can be unconfirmed. An observed match confirms identity only. CLI retention determines whether history is available.

If a worker times out halfway through a change, the host inspects progress and repeats the launch with the same settings. Fleet uses the recorded Codex thread, Claude or Pi session, Gemini session, Antigravity conversation or OpenCode session when available. Native subagents use the host's own resume controls. CLI support varies by version. Fleet never selects a global latest session.

| Situation | Next action |
| --- | --- |
| Temporary interruption | Resume the same session in the same worktree. |
| Session missing or expired | Start a fresh session in place with a short progress summary. |
| Account unavailable or out of quota | Skip that route. Hand scoped work to another authorized worker without sending the transcript. |
| Unsafe or unrelated local changes | Preserve the old checkout in quarantine. Start clean only when needed. |

The host supplies the worker ID for each operation. A replacement must have a new ID. The worker lease prevents concurrent managed writes. The host allocates four external launches per task across attempts and replacements. A failed resume can be followed by a fresh session on the same worker. Local and external feedback share two repair rounds. See [recovery examples](skills/engineering-governance/references/fleet.md#resume-first).

A resumed worker reports `confirmed` only if its native ID matches the request. A missing observation yields `unverified`. A mismatched ID blocks acceptance. An ID match alone cannot prove recall. If acceptance rejects a successful execution, the original worker can correct its unchanged output or the host can quarantine it. For a recorded change interrupted during testing, `launch --verify-only` pins the original tree across retries. A verification that changes files cannot establish a new baseline. Pinned checks and independent review still gate delivery.

A cross-vendor handoff starts a new worktree from the task base and applies the checked Git tree. The first external launch rechecks the handed-off tree. Local ignored artifacts stay behind. Review the snapshot for secrets before authorizing the handoff. Worktrees share Git metadata and host access. Use separate sandbox permissions for sensitive repositories.

After a coordinator crash, `recover` checks the stopped worker’s branch, index and scope. A snapshot marked `tree_source=recovery` describes files at recovery time. Inspect the diff before using `--verify-only`. Unsafe snapshots cannot establish completion.

Use `python3 "$SKILL/scripts/fleet.py" --fleet pagination status` for assignments, attempts and local audit history. The Tokens column sums reported usage per task across retries and handoffs. A reported total takes priority, otherwise Fleet adds input and output without adding cache counters again. A partial count covers only known usage. Host references are labeled separately from CLI session IDs. The host can also summarize usage by vendor. Missing usage is unknown. Token counts vary by CLI and cannot establish savings.

### Local acceptance and optional publication

Fleet stops at `gate`. A pass requires the pinned local checks, independent review and any required local approvals for the exact integrated commit. You can use Fleet in a local Git repository without a hosting account.

| Repository situation | Host action after a local pass |
| --- | --- |
| Local work only | Report the verified SHA and stop. |
| PR requested, no CI configured | Create or update one PR and report that CI is absent. |
| CI configured | Monitor this revision and respect required checks and approvals. |
| Checks pending or access unavailable | Report the unresolved state. Never infer success or absence. |

For [external feedback](skills/engineering-governance/references/fleet.md#5-publish-only-when-requested), the host passes the audited SHA and reason to `repair`. Fleet invalidates the old audit, enforces the original scope and requires a new review. Publication and merge decisions stay with the host and repository.

## Install

The [quick start](#quick-start) links both skills into the user directories of detected hosts. It creates or fast-forwards `~/.engineering-governance`. Rerun after adding a CLI or to update. Keep the checkout clean and on `main`. The installer preserves local edits and conflicting paths. Restart your host after installation.

**Pin this revision** by cloning into a separate directory and checking out a reviewed commit.

```sh
git clone https://github.com/gtchaos/engineering-governance-skill.git fleet-preview
git -C fleet-preview checkout --detach "${REVIEWED_SHA:?Set REVIEWED_SHA to the reviewed commit}"
```

Copy both `fleet-preview/skills/fleet` and `fleet-preview/skills/engineering-governance` into one directory below. Keep scripts and references together. Choose either the manual copy or the installer for a given host. In Gemini CLI, check discovery with `/skills list`.

| Host | Project | User |
| --- | --- | --- |
| [Codex](https://developers.openai.com/codex/skills/) | `.agents/skills/` | `~/.agents/skills/` |
| [Claude Code](https://code.claude.com/docs/en/skills) | `.claude/skills/` | `~/.claude/skills/` |
| [Antigravity CLI](https://antigravity.google/docs/skills/) | — | `~/.gemini/config/skills/` |
| [Gemini CLI](https://geminicli.com/docs/cli/using-agent-skills/) | `.gemini/skills/` | `~/.gemini/skills/` |
| Pi | `.pi/skills/` | `~/.pi/agent/skills/` |
| OpenCode | `.opencode/skills/` | `~/.config/opencode/skills/` |

For other hosts, load [SKILL.md](skills/engineering-governance/SKILL.md) through their supported mechanism. The checker requires Python 3 and recent Git. Fleet operations use POSIX file locks on macOS/Linux. No third-party Python packages are required.

Try a single change first.

> Use engineering-governance to fix the pagination bug. Reuse the existing parser, add a regression test and show what passed.

For [fleet work](skills/engineering-governance/references/fleet.md), the host discovers local CLIs and checks access and authorization before sharing code. For Pi and OpenCode, confirm the actual backend and model, such as DeepSeek, Kimi, GLM or MiniMax, before counting a distinct provider. The host selects among configured authorized providers. A CLI alone does not establish model availability.

Cross-provider fleets measure CLI exits and run an independent reviewer on a fresh snapshot. Single-provider fleets use a native peer session record, labelled as a host assertion. Supply native developer sessions with `--session` on finish or release when available. Current and former developers cannot serve as independent peers. The host must verify identities that it cannot expose to Fleet. No command merges a PR. Start a fresh fleet ID after upgrading. Existing worktrees and branches remain on disk.

## Verify a change

From a target checkout, set `SKILL` to the trusted skill directory and `BASE` to a trusted ancestor SHA, typically the merge base with the target branch.

```sh
python3 "$SKILL/scripts/verify.py" --base "$BASE" --worktree
python3 "$SKILL/scripts/verify.py" --base "$BASE" --head HEAD
```

Worktree mode checks committed, staged, unstaged and non-ignored untracked paths, including index visibility flags. Commit mode compares the two commits. Add protected patterns with repeated `--protect` arguments. The JSON report separates built-in checks from external checks marked `not_run`.

| Exit | Meaning |
| --- | --- |
| 0 | Built-in checks passed |
| 1 | Diff or index failure |
| 2 | Invalid input, Git or policy error |
| 3 | Owner review required. Inspect all findings for concurrent failures. |

Git attributes can affect whitespace checks. Ignored files, untracked contents and submodule internals are outside the checker's coverage. Worktrees share credentials and Git metadata. Treat local reports as evidence and use a pinned checker in trusted CI. Avoid executing candidate code with privileged credentials.

### Optional repository policy

Add `.engineering-governance.json` at the repository root to extend defaults. A candidate cannot weaken its own checks by editing this file because policy is read from the base commit.

```json
{
  "version": 1,
  "protected_paths": ["infra/policies/**"],
  "review_paths": ["api/contracts/**"],
  "required_checks": ["unit-tests", "lint"]
}
```

Protected changes require review. Test and lockfile edits are advisory signals by default. Check names are labels. The host pins trusted commands with `init --check` and repeats them at `close`. This binds argument lists only. Use a trusted environment for executable checks. See [verification guidance](skills/engineering-governance/references/verification.md).

## Why these boundaries?

We apply [policy and mechanism separation](https://dl.acm.org/doi/10.1145/800213.806531) to worker selection and recovery. The host knows why a request failed. Fleet enforces the shared attempt budget and preserves the checkout. The [end-to-end argument](https://web.mit.edu/Saltzer/www/publications/endtoend/endtoend.pdf) also informs delivery. The host verifies remote outcomes where they happen. Fleet can attest to local checks on one commit.

| Host responsibility | What Fleet keeps | Why |
| --- | --- | --- |
| Inspect accounts and catalogs | PATH lookup, authorized routes and external CLI launch | Native tools know account state. A local executable alone proves no access. |
| Choose retries and summarize usage | Worker lease, session IDs, scoped Git trees and per-attempt receipts | These observations can disappear when the process exits. |
| Publish and monitor one PR | Commit-bound local audit and scoped repair | Only the host knows the hosting platform, available checks and merge policy. |

Before moving another responsibility, identify the equivalent host operation, the evidence still available after interruption and a regression test that would catch lost guarantees.

## Design influences

| Source | Idea we adopted | Boundary we chose |
| --- | --- | --- |
| [Orca](https://github.com/stablyai/orca) | Let the coordinator select workers and isolate parallel changes in Git worktrees. | Leave sessions, accounts and UI to the host. |
| [Ponytail](https://github.com/DietrichGebert/ponytail) | Look for existing solutions before writing code. | Preserve correctness and test coverage. Avoid line-count quotas. |
| [ECC](https://github.com/affaan-m/ECC) | Move repeatable engineering checks into executable controls. | Keep a small checker and reuse repository CI. |
| [Agent Skills](https://agentskills.io/specification) | Package instructions with focused references and scripts. | Load fleet guidance only for work that needs it. |

These are conceptual influences. The skill has no runtime dependency on those projects.

## Contributing

Run `python3 -m unittest discover -s tests -v` from the repository root. Tests use temporary Git repositories, simulated CLI executables, review fixtures and real command exits. No model credentials are needed.

### Optional live smoke test

From a trusted checkout with two authorized CLIs, run this only if you consent to real model requests and possible charges.

```sh
python3 tests/smoke_fleet.py --live --worker openai --effort medium --reviewer anthropic
```

Use `openai`, `anthropic` or `google` with an optional `:MODEL` suffix, `agy:MODEL` with a confirmed Gemini model, or `pi:PROVIDER/MODEL` and `opencode:PROVIDER/MODEL`. Use `--review-effort` for supported reviewers. The test uses a temporary Git repository, asks for a file containing 42, checks it, runs a second vendor's independent review and verifies the gate. It never publishes. Run in an isolated environment with trusted CLI settings and read-only reviewer permissions. The temporary directory is removed on exit. Normal CI uses simulated CLIs only.

To test actual session recall, run the following from a trusted checkout with one authorized CLI. Repeat with each worker selector you use. This sends two paid or quota-consuming prompts. The second turn must return the random code from the first turn without receiving it again. The test checks assistant output and reports ID evidence separately. Use an isolated environment. The CLI may retain its transcript.

```sh
python3 tests/smoke_fleet.py --live --worker openai --continuity
```

Before adding a new command, identify the repository rule it enforces, the failure it prevents and why native host tools cannot already do the job.
