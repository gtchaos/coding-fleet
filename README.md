# Fleet

**One prompt for implementation, regression tests and independent review on one pull request.**

Fleet is a skill for coding agents. Your current agent chooses the team, models and reasoning effort from the tools you authorize. Engineering Governance is the design philosophy behind Fleet. The repository defines what must pass before a change can ship.

**[v0.1.0 Early Preview](CHANGELOG.md)** · [Install](#install) · [Worker selection](#how-fleet-chooses-workers) · [Recovery](#resume-first) · [Architecture](#architecture) · [Contributing](#contributing)

## Quick start

On macOS or Linux with Git and Python 3, review the [installer](install.sh) and run this once for all your repositories.

```sh
curl -fsSL https://raw.githubusercontent.com/gtchaos/engineering-governance-skill/main/install.sh | sh
```

Restart your agent in a Git repository. Use `$fleet` in Codex, `/fleet` in Claude Code or ask your host to use Fleet.

> $fleet Add cursor pagination to the orders API. Use my authorized local agents. Test empty pages and invalid cursors. Get independent review, open one PR when checks pass and report CI status.

> /fleet 给订单 API 加游标分页。使用我已授权的本地 Agent，覆盖空页和无效游标。通过测试和独立评审后提交一个 PR，跟踪 CI。

The installer follows `main`. See [Install](#install) for a pinned preview. You control which providers may see your code. Worktrees share host access. Use a sandbox for sensitive work.

## What happens next

- **One provider.** The host uses native subagents when available. For example, Codex can delegate implementation and review to separate agents.
- **Multiple providers.** With Codex, Claude Code and Gemini CLI available, the host could assign the API to Claude, regression tests to Codex and independent review to Gemini. The host chooses roles based on the task and your permissions.

**What you get back.** The host reports who did what, which checks ran, their exit codes and the exact commit reviewed. A new commit invalidates the previous audit. Failed local checks or missing review block submission. After submission, the host tracks CI and updates the same PR for repairs.

[Verify a change](#verify-a-change) · [Fleet workflow](skills/engineering-governance/references/fleet.md) · [Design influences](#design-influences)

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
    G -->|Pass| PR["Native GitHub or gh · create or update PR"]
    PR --> P["Repository CI and owner approval"]
    P -->|Changes requested| H
    E --> P
```

### Three layers

| Layer | Question | What enforces it |
| --- | --- | --- |
| L3 · Execution isolation | Who can change which paths, and when? | The host assigns ownership. Optional fleet checks validate the dependency graph, reject unordered shared resources and check task diffs. |
| L2 · Engineering minimalism | Can we solve this with less code? | [Implementation guidance](skills/engineering-governance/references/minimalism.md) and [review checklist](skills/engineering-governance/references/review-checklist.md). These require judgment. |
| L1 · Verification | What passed on this exact revision? | Git checks, policy from the trusted base, measured fleet test exits and commit-bound audit records. CI enforces merge requirements. |

### What belongs where

| Owner | Responsibility |
| --- | --- |
| Host agent | Understand the goal, split work, select authorized models and reasoning effort, delegate, resolve conflicts and decide which fixes to attempt. |
| Skill and scripts | Define contracts, check scope and protected paths, preserve handoff state, measure checks and reject missing or stale evidence. |
| Repository | Define checks and owners. Enforce approval, branch protection and deployment policy. |

Use the host's [Codex subagents](https://developers.openai.com/codex/subagents/), [Claude Code teams](https://code.claude.com/docs/en/agent-teams) or [Gemini CLI subagents](https://geminicli.com/docs/core/subagents/) where available. The host owns scheduling, retries and provider access. Fleet discovery looks up local tools without reading credentials. One authorized provider uses native subagents. With several, the host can launch individual CLI workers in their assigned worktrees. There is no separate scheduler or subscription manager.

## How Fleet chooses workers

Eight installed agents give the host options. For an orders API change it might start two workers together, one to implement pagination and one to test the agreed contract. After integration a third session reviews the exact commit. If the contract is still changing, tests wait. A small edit outside Fleet can stay with the host.

| Decision | Default |
| --- | --- |
| Team size | The host picks the smallest useful team from dependency-ready tasks. Fleet enforces three simultaneous task claims per fleet by default. The host can set a positive `init --max-workers N` and reads free slots from `status`. |
| Provider and model | Honor user constraints, check access and tool support, then choose by task needs. Prefer a different vendor for independent review when available. No fixed vendor ranking or automatic subscription probing. |
| Reasoning effort | Low for mechanical changes, medium for routine development and tests, high for risky design or review. Use native defaults when controls are unavailable. CLI effort overrides support Codex, Claude and Pi. |

The host explains its choices before starting and revisits them as tasks finish. A claim reserves capacity until `finish` or safe `release`. The coordinator and later review are separate. The limit applies to governed claims only. The host controls native processes. See the [dispatch rules](skills/engineering-governance/references/fleet.md#choose-the-team-before-dispatch).

### Authorization and failure recovery

The host verifies repository permissions and account access, then supplies an explicit provider list. Discovery alone cannot authorize a worker. The host can request native Pi and OpenCode catalogs with `discover --catalog pi:deepseek --catalog opencode:moonshotai`. Pi checks account readiness without refreshing credentials. Catalogs may contact providers. The host verifies unknowns and groups routes by actual vendor before dispatch. For example, `--provider company=openai` identifies a custom OpenAI route. Custom vendor mappings are host assertions.

Worker and reviewer receipts separate `requested` and `effective` settings. Pi checks the final assistant model in JSON events. Other model identities and unreported reasoning levels remain unknown. Finish existing runs before upgrading. New runs use state version 7.

### Resume first

If a worker times out halfway through a change, the host inspects progress and repeats the launch with the same settings. Fleet uses the recorded Codex thread, Claude or Pi session, Gemini session or OpenCode session when available. Native subagents use the host's own resume controls. CLI support varies by version. Fleet never selects a global latest session.

| Situation | Next action |
| --- | --- |
| Temporary interruption | Resume the same session in the same worktree. |
| Session missing or expired | Start a fresh session in place with a short progress summary. |
| Account unavailable or out of quota | Skip that route. Hand scoped work to another authorized worker without sending the transcript. |
| Unsafe or unrelated local changes | Preserve the old checkout in quarantine. Start clean only when needed. |

The host supplies the worker ID for each operation. A replacement must have a new ID. The worker lease prevents concurrent managed writes. Each external worker gets up to two attempts on a task, with four attempts total across replacements. The separate CI repair budget is unchanged. See [recovery examples](skills/engineering-governance/references/fleet.md#resume-first).

A resumed worker reports `confirmed` only if its native ID matches the request. A missing observation yields `unverified`. A mismatched ID blocks acceptance. An ID match alone cannot prove recall. If acceptance rejects a successful execution, the original worker can correct its unchanged output or the host can quarantine it. For a recorded change interrupted during testing, `launch --verify-only` allows verification without extra edits. Pinned checks and independent review still gate delivery.

A cross-vendor handoff starts a new worktree from the task base and applies the checked Git tree. Local ignored artifacts stay behind. Review the snapshot for secrets before authorizing the handoff. Worktrees share Git metadata and host access. Use separate sandbox permissions for sensitive repositories.

Use `python3 "$SKILL/scripts/fleet.py" --fleet pagination report` for per-attempt outcomes, requested and verified settings, peak claims, reassignments, checks, reviewer and delivery status. The report counts resume outcomes and sums only reported worker tokens. Missing values are null. Cache and input accounting vary across providers. These figures do not estimate savings. The first PR URL and base branch stay fixed across repairs. GitHub CLI delivery reads the base SHA through `gh api`. The host still owns CI monitoring and permission to publish. Host snapshots require fresh check metadata as described in the [delivery workflow](skills/engineering-governance/references/fleet.md#5-submit-and-track-one-pr). Prefer live checks when metadata is unavailable.

## Install

The [quick start](#quick-start) links both skills into the user directories of detected hosts. It creates or fast-forwards `~/.engineering-governance`. Rerun after adding a CLI or to update. Keep the checkout clean and on `main`. The installer preserves local edits and conflicting paths. Restart your host after installation.

**Pin v0.1.0** by cloning the tag into a separate directory.

```sh
git clone --depth 1 --branch v0.1.0 https://github.com/gtchaos/engineering-governance-skill.git fleet-preview
```

Copy both `fleet-preview/skills/fleet` and `fleet-preview/skills/engineering-governance` into one directory below. Keep scripts and references together. Choose either the manual copy or the installer for a given host. In Gemini CLI, check discovery with `/skills list`.

| Host | Project | User |
| --- | --- | --- |
| [Codex](https://developers.openai.com/codex/skills/) | `.agents/skills/` | `~/.agents/skills/` |
| [Claude Code](https://code.claude.com/docs/en/skills) | `.claude/skills/` | `~/.claude/skills/` |
| [Gemini CLI](https://geminicli.com/docs/cli/using-agent-skills/) | `.gemini/skills/` | `~/.gemini/skills/` |
| Pi | `.pi/skills/` | `~/.pi/agent/skills/` |
| OpenCode | `.opencode/skills/` | `~/.config/opencode/skills/` |

For other hosts, load [SKILL.md](skills/engineering-governance/SKILL.md) through their supported mechanism. The checker requires Python 3 and recent Git. Fleet operations use POSIX file locks on macOS/Linux. No third-party Python packages are required.

Try a single change first.

> Use engineering-governance to fix the pagination bug. Reuse the existing parser, add a regression test and show what passed.

For [fleet work](skills/engineering-governance/references/fleet.md), the host discovers local CLIs and checks access and authorization before sharing code. For Pi and OpenCode, confirm the actual backend and model, such as DeepSeek, Kimi, GLM or MiniMax, before counting a distinct provider. The host selects among configured authorized providers. A CLI alone does not establish model availability.

Cross-provider fleets measure CLI exits and run an independent reviewer on a fresh snapshot. Single-provider fleets use a native peer session record, labelled as a host assertion. The host handles PR delivery through GitHub or the optional `gh` integration. No command merges a PR. Start a fresh fleet ID after upgrading. Existing worktrees and branches remain on disk.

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

Protected changes require review. Test and lockfile edits are advisory signals by default. Check names are labels. The host pins trusted commands with `init --check` and repeats them at `close`. This binds argument lists only. CI must still control executable content and environment. See [verification guidance](skills/engineering-governance/references/verification.md).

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

Use `openai`, `anthropic` or `google` with an optional `:MODEL` suffix, or `pi:PROVIDER/MODEL` and `opencode:PROVIDER/MODEL`. Use `--review-effort` for supported reviewers. The test uses a temporary Git repository, asks for a file containing 42, checks it, runs a second vendor's independent review and verifies the gate. Without a sandbox it stops before publication. Run in an isolated environment with trusted CLI settings and read-only reviewer permissions. The temporary directory is removed on exit. Normal CI uses simulated CLIs only.

To test actual session recall, run the following from a trusted checkout with one authorized CLI. Repeat with each worker selector you use. This sends two paid or quota-consuming prompts. The second turn must return the random code from the first turn without receiving it again. The test checks assistant output and reports ID evidence separately. Use an isolated environment. The CLI may retain its transcript.

```sh
python3 tests/smoke_fleet.py --live --worker openai --continuity
```

For a **real GitHub PR** append `--sandbox OWNER/REPO` to the two-vendor reviewer command only for a disposable trusted repository with a main branch, Git push access, authenticated gh and CI. This shares the sandbox checkout with both agents, pushes a unique branch, opens a PR and polls checks. The PR and remote branch remain for inspection. It never merges. To exercise one repair, also pass `--exercise-repair` and configure the sandbox CI to fail until `verified.txt` contains 42. The second worker adds that file and repeats checks and review on the same PR. Keep both answer.txt and verified.txt absent from the initial checkout.

Before adding a new command, identify the repository rule it enforces, the failure it prevents and why native host tools cannot already do the job.
