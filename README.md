# Engineering Governance

**A portable engineering governance layer for coding agents.**

Use the same acceptance rules when you change coding agents, hand off work, or split a feature across several worktrees. Start with one agent. Add coordination only when independent work justifies it.

> A test exits with code 7. The agent reports success. Which result should a teammate trust?
>
> The fleet gate blocks delivery. A passing audit applies only to the commit it checked. A new commit needs a new audit.

[Install](#install) · [Verify a change](#verify-a-change) · [Fleet workflow](skills/engineering-governance/references/fleet.md) · [Design influences](#design-influences)

## Design philosophy

**Let the host plan. Let the repository define acceptance.** The host already knows the conversation, available tools, model choices and permission boundaries. The repository knows its protected files, tests and approval rules. This skill connects the two.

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
    F --> N["Native workers or approved local CLIs"]
    N --> I["Host integrates task commits on a dedicated branch"]
    I --> V
    A --> V["verify.py · Git diff and trusted base policy"]
    V --> D{"Delivery path"}
    D -->|Single change| E["Report checks and review evidence"]
    D -->|Fleet| C["fleet_audit.py · tests and review at one SHA"]
    C --> G["gate · require current passing audit"]
    G -->|Findings| H
    G -->|Pass| P["Repository CI and owner approval"]
    E --> P
```

### Three layers

| Layer | Question | What enforces it |
| --- | --- | --- |
| L3 · Execution isolation | Who can change which paths, and when? | The host assigns ownership. Optional fleet checks validate the dependency graph, order shared resources and check task diffs. |
| L2 · Engineering minimalism | Can we solve this with less code? | [Implementation guidance](skills/engineering-governance/references/minimalism.md) and [review checklist](skills/engineering-governance/references/review-checklist.md). These require judgment. |
| L1 · Verification | What passed on this exact revision? | Git checks, policy from the trusted base, measured fleet test exits and commit-bound audit records. CI enforces merge requirements. |

### What belongs where

| Owner | Responsibility |
| --- | --- |
| Host agent | Understand the goal, split work, select authorized models and reasoning effort, delegate, resolve conflicts and decide which fixes to attempt. |
| Skill and scripts | Define contracts, check scope and protected paths, preserve handoff state, measure checks and reject missing or stale evidence. |
| Repository | Define checks and owners. Enforce approval, branch protection and deployment policy. |

Use the host's [Codex subagents](https://developers.openai.com/codex/subagents/), [Claude Code teams](https://code.claude.com/docs/en/agent-teams) or [Gemini CLI subagents](https://geminicli.com/docs/core/subagents/) where available. The optional CLI adapters bridge hosts when native delegation cannot reach an approved worker. There is no account manager, model gateway, daemon or separate interactive shell.

## Install

Review and pin a revision. Copy the entire [skill directory](skills/engineering-governance/) into your host's discovery directory. Keep its scripts and references together.

| Host | Project | User |
| --- | --- | --- |
| [Codex](https://developers.openai.com/codex/skills/) | `.agents/skills/` | `~/.agents/skills/` |
| [Claude Code](https://code.claude.com/docs/en/skills) | `.claude/skills/` | `~/.claude/skills/` |

For other hosts, load [SKILL.md](skills/engineering-governance/SKILL.md) through their supported mechanism. The checker requires Python 3 and recent Git. Fleet operations use POSIX file locks on macOS/Linux. No third-party Python packages are required.

Try a single change first.

> Use engineering-governance to fix the pagination bug. Reuse the existing parser, add a regression test and show what passed.

For parallel work, name the providers allowed to receive repository context.

> Use engineering-governance for this feature. You may use Codex, Gemini and DeepSeek. Choose the roles and effort, test the integrated commit and prepare a PR.

Discovery checks installed executables. It cannot confirm subscription entitlement or quota. DeepSeek requires an existing OpenCode provider connection. No model account is created by this skill.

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

Run `python3 -m unittest discover -s tests -v` from the repository root. Tests use temporary Git repositories and simulated agent CLIs. They do not verify live subscriptions.

Before adding a new command, identify the repository rule it enforces, the failure it prevents and why native host tools cannot already do the job.
