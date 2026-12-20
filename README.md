# Engineering Governance

A lightweight, host-agnostic Agent Skill for **minimal implementation, isolated execution, and deterministic verification**. Cover common engineering governance needs without imposing an agent runtime, a new CI stack, or third-party Python packages.

| Layer | Responsibility |
| --- | --- |
| L3 — Execution isolation | Independent worktrees when needed; task and contract boundaries |
| L2 — Engineering minimalism | Reuse first, smallest complete change, dependency restraint |
| L1 — Deterministic verification | Risk-based tests, evidence, protected-path checks, trusted CI |

## Install

Review and pin a trusted revision before copying the entire `skills/engineering-governance/` directory into the host's skill discovery directory.

| Host | Project scope | User scope |
| --- | --- | --- |
| Codex | `.agents/skills/` | `~/.agents/skills/` |
| Claude Code | `.claude/skills/` | `~/.claude/skills/` |

See [Codex documentation](https://developers.openai.com/api/reference/cli) and [Claude Code documentation](https://code.claude.com/docs/en/skills) for host-specific details. Other Agent Skills hosts can load the same directory; or explicitly reference SKILL.md.

Example request: “Use engineering-governance to implement this feature, reuse existing code, verify it, and prepare a PR.”

For always-on core principles, add a short instruction to your repository's AGENTS.md or CLAUDE.md: follow engineering-governance for code changes, preserve existing checks, and run repository-defined verification. Keep your existing local rules and build commands. The skill never grants authority to deploy, change security settings, or merge.

## Repository policy (optional)

Commit `.engineering-governance.json` at the repository root:

```json
{
  "version": 1,
  "protected_paths": ["infra/policies/**"],
  "review_paths": ["api/contracts/**"],
  "required_checks": ["unit-tests", "lint"]
}
```

Defaults protect common governance files; tests and lockfiles are advisory review signals. Local policy extends these rules, not replaces them, and is loaded only from the trusted base. The named checks document required evidence; the checker never executes them. Run the repository's existing tools. No policy file is necessary to start.

## Verify changes

Run from the target repository using an explicit trusted ancestor commit, typically its merge base with the target branch:

```sh
python3 /path/to/engineering-governance/scripts/verify.py --base <commit> --worktree
python3 /path/to/engineering-governance/scripts/verify.py --base <commit> --head HEAD
```

- Worktree mode checks committed, staged, unstaged and non-ignored untracked paths separately, plus index visibility flags.
- Commit mode inspects the given commit pair, avoiding mutable worktree state.
- Add protected paths with repeatable `--protect` patterns.
- Machine-readable JSON reports per-scope checks, policy source, protected/advisory paths, and required external checks marked `not_run`.

Exit codes: 0 built-in checks passed; 1 tracked diff/unmerged-index failure; 2 input/Git/policy error; 3 authorized review required (may coexist with other failure).

This is a read-only checker, not a complete security scanner or a CI service. Git attributes may affect whitespace diagnostics; untracked file contents, ignored files and submodule internals are not scanned. Sparse-checkout flags require review. The report's pass status does not establish that external tests or security checks passed.

Use a trusted/pinned version of the checker and base policy in CI; enforce required tests, branch protections, and owner review via your repository platform. Never run candidate-controlled governance scripts in privileged workflows.

## Optional fleet development

For parallel, multi-agent work, the separate standard-library `scripts/fleet.py` coordinator supports:

- Task DAG generation through an authorized planner CLI, or a plan authored by the host agent.
- Dependency-aware scheduling and detection of overlapping path scopes/shared contracts.
- Independent Git worktrees and branches with safe individual or bulk cleanup.
- Adaptive model routing by default: the coordinator chooses fast/balanced/deep, host-visible model and reasoning effort, with explicit escalation and no silent downgrade; optional operator route maps for advanced control.
- Local cross-agent state, installed-host discovery, and concurrent invocation of Codex, Claude Code, Gemini CLI, and DeepSeek via OpenCode (or an explicitly configured executable).
- Per-task scope and evidence checks, then parallel independent review and testing on the same integration commit, with measured exit codes and a bounded repair loop.

**Start from any supported Agent Skill host** (for example Codex or Claude Code):

> Use engineering-governance to launch a fleet for this feature. My authorized local subscriptions are Codex, Gemini and DeepSeek. Choose models, reasoning and roles yourself; develop, test, independently review and prepare a PR.

The host discovers installed CLIs, confirms the authorized subset, plans and drives the workflow. No separate interactive CLI, provider SDK, config file or daemon. Discovery does not establish login or subscription eligibility; DeepSeek uses an already configured OpenCode provider, not a separate DeepSeek web subscription.

Prefer native host orchestration when it meets the repository's isolation and review needs. Use the optional scripts to share state and enforce the same acceptance rules across hosts. Fleet operations use POSIX file locks on macOS/Linux. Shared `resource:` contracts serialize tasks within a fleet. Use `next` after handoff and `recover` after interruption. Only a successful `close` at the current integration commit can satisfy `gate`.

Auto dispatch requires only an installed, authorized CLI; no additional agent map is required. The coordinator selects an authorized host if several are installed. See the [fleet workflow](skills/engineering-governance/references/fleet.md) for plan format, agent mapping and commands. A dedicated integration branch is required; dependent tasks start only once prerequisite commits are integrated. The scripts never merge or push; the host integrates task commits only onto the authorized dedicated branch. They do not manage model credentials or provide hard sandboxing or a cloud scheduler. Ordinary single-agent changes do not need fleet state.

## Test

```sh
python3 -m unittest discover -s tests -v
```

Requires Python 3 and a recent Git for the optional checker and tests. The repository workflow runs these tests on push and pull requests; consuming repos remain responsible for their own gates.

## Inspiration

The design draws on the ideas of worktree-based parallel development, engineering minimalism, and deterministic governance—not on external projects' code. No third-party runtime or copied skill bundle is required.
