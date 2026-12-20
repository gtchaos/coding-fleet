# Engineering Governance

**Start a fleet with one prompt. Get a pull request backed by tests and independent review.**

Give your coding agent the feature and your acceptance criteria. It can use the agents you already have on your machine. You don't need to assign each task to a model or tune its reasoning effort.

> Start a fleet to add cursor pagination to the orders API. Automatically choose from my authorized local agents. Split implementation, regression testing and independent review. Open a PR only after the integrated change passes all required checks and approvals.

> 启动 Fleet，给订单 API 加上游标分页。自动选择我本机已授权的 Agent，分工完成开发、回归测试和独立评审。集成后的代码通过所有必要检查和审批后，再提交 PR。

**How the host adapts to your setup**

- **One provider.** The host uses native subagents when available. For example, Codex can delegate implementation and review to separate agents.
- **Multiple providers.** With Codex, Claude Code and Gemini CLI available, the host could assign the API to Claude, regression tests to Codex and independent review to Gemini. The host chooses roles based on the task and your permissions.

**What you get back.** The host reports who did what, which checks ran, their exit codes and the exact commit reviewed. A new commit invalidates the previous audit. If a check fails or a required reviewer is unavailable, the host reports the blocker and holds the PR.

[Install](#install) · [Verify a change](#verify-a-change) · [Fleet workflow](skills/engineering-governance/references/fleet.md) · [Design influences](#design-influences)

## Design philosophy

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
    I --> R["Independent peer reviews the integrated SHA"]
    R --> V
    A --> V["verify.py · Git diff and trusted base policy"]
    V --> D{"Delivery path"}
    D -->|Single change| E["Report checks and review evidence"]
    D -->|Fleet| C["fleet_audit.py · measure tests and validate review at one SHA"]
    C --> G["gate · require current passing audit"]
    G -->|Findings| H
    G -->|Pass| P["Repository CI and owner approval"]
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

## Install

Review and pin a revision. Copy the entire [skill directory](skills/engineering-governance/) into your host's discovery directory. Keep its scripts and references together.

| Host | Project | User |
| --- | --- | --- |
| [Codex](https://developers.openai.com/codex/skills/) | `.agents/skills/` | `~/.agents/skills/` |
| [Claude Code](https://code.claude.com/docs/en/skills) | `.claude/skills/` | `~/.claude/skills/` |

For other hosts, load [SKILL.md](skills/engineering-governance/SKILL.md) through their supported mechanism. The checker requires Python 3 and recent Git. Fleet operations use POSIX file locks on macOS/Linux. No third-party Python packages are required.

Try a single change first.

> Use engineering-governance to fix the pagination bug. Reuse the existing parser, add a regression test and show what passed.

For [fleet work](skills/engineering-governance/references/fleet.md), the host discovers local CLIs and checks access and authorization before sharing code. For OpenCode, confirm the actual backend, such as DeepSeek, before counting a distinct provider.

The optional fleet workflow uses `claim` for one host-selected task and `close --review` for commit-bound review evidence. Start a fresh fleet ID after upgrading. Existing worktrees and branches remain on disk.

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
| [Orca](https://github.com/stablyai/orca) | Isolate parallel changes in Git worktrees and reuse existing agent access. | Leave sessions, accounts and UI to the host. |
| [Ponytail](https://github.com/DietrichGebert/ponytail) | Look for existing solutions before writing code. | Preserve correctness and test coverage. Avoid line-count quotas. |
| [ECC](https://github.com/affaan-m/ECC) | Move repeatable engineering checks into executable controls. | Keep a small checker and reuse repository CI. |
| [Agent Skills](https://agentskills.io/specification) | Package instructions with focused references and scripts. | Load fleet guidance only for work that needs it. |

These are conceptual influences. The skill has no runtime dependency on those projects.

## Contributing

Run `python3 -m unittest discover -s tests -v` from the repository root. Tests use temporary Git repositories, simulated CLI executables, review fixtures and real command exits. No model credentials are needed.

Before adding a new command, identify the repository rule it enforces, the failure it prevents and why native host tools cannot already do the job.
