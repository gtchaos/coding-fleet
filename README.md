# Engineering Governance

A small, host-agnostic Agent Skill for **minimal implementation, isolated execution, and deterministic verification**.

Use it with coding agents that support the Agent Skills format, or load its `SKILL.md` and references explicitly. No runtime, daemon, subscription, or third-party Python package is needed.

## Principles

| Layer | Responsibility |
| --- | --- |
| L3 — Execution isolation | Independent worktrees when needed; task and contract boundaries |
| L2 — Engineering minimalism | Reuse first, smallest complete change, dependency restraint |
| L1 — Deterministic verification | Tests, evidence, protected-path checks and trusted CI |

Install the `skills/engineering-governance` directory in your coding agent's skill discovery directory (see the host's documentation), or reference it directly. Review the source and pin a reviewed revision before installation.

Example request: "Use engineering-governance to implement this feature, reuse existing code, verify it, and prepare a PR."

For a repository-specific AGENTS.md, reference the skill and list only local commands, requirements, and risk policies. The skill honors repository and user authorization. It does not automatically deploy, change security settings, or merge.

## Optional checker

Run from the target repository, selecting a trusted comparison commit:

```sh
python3 /path/to/engineering-governance/scripts/verify.py --base <commit> --worktree
python3 /path/to/engineering-governance/scripts/verify.py --base <commit> --head HEAD
```

The checker reports changed paths, protected paths needing review, and whether Git's tracked diff check passed, in JSON. Add protected path patterns with repeatable `--protect` flags. Exit codes: 0 pass, 1 tracked diff check failure, 2 input/Git error, 3 protected path review required.

It is not a full secret scanner, complexity checker, build runner, or policy engine. In worktree mode untracked paths are checked against protected patterns, not against Git whitespace diagnostics. Legitimate changes to protected paths need owner review. For enforcement, run a trusted version of the checker in server-side CI with required checks; a local skill can be bypassed.

## Test

```sh
python3 -m unittest discover -s tests -v
```

Requires Python 3 and Git for the optional script and tests.

## Inspiration

The design draws on the ideas of worktree-based parallel development, engineering minimalism, and deterministic governance—not on external projects' code. No third-party runtime or copied skill bundle is required.
