---
name: engineering-governance
description: Govern software engineering changes across repositories using minimal implementation, risk-based execution isolation, and deterministic verification. Use for implementation, bug fixes, refactoring, code review, task-to-PR delivery, parallel coding agents, or changing engineering policies, CI, dependencies, security, or public contracts.
---

# Engineering Governance

Deliver the smallest **complete, correct, maintainable** change. Treat code volume as a cost, not a success metric. Respect user authorization and repository instructions; this skill never grants new permissions.

## 1. Discover and scope

- Read applicable repository instructions, existing implementations, tests, and CI commands. Inspect Git status; preserve pre-existing work.
- Identify acceptance criteria, affected contracts, likely reuse, and the smallest safe change. Ask only when unresolved ambiguity materially affects correctness, security, or scope.
- Classify risk:
  - **Low:** isolated documentation, copy, or similarly reversible changes. Inspect the diff and run relevant lightweight checks.
  - **Normal:** ordinary application fixes and features. Run targeted tests plus repository-required checks.
  - **High:** authentication, authorization, payments, secrets, schema migrations, data deletion, concurrency, public interfaces, infrastructure, deployment, or governance/CI controls. Add focused regression and negative-path tests, inspect compatibility and rollback, and require the repository's applicable approval and independent review. Do not silently downgrade risk.
- Use [minimalism](references/minimalism.md) when introducing a dependency, architecture, abstraction, fallback, or duplicated implementation.

## 2. Isolate execution when needed

- Keep a single sequential task in its existing authorized checkout when safe. Never switch, reset, stash, or overwrite unrelated user changes.
- Use separate branches and Git worktrees for concurrent independent tasks only when authorized or consistent with the repository workflow. Define ownership of paths and shared contracts before execution.
- For concurrent work, follow [isolation](references/isolation.md). Do not assume worktrees isolate databases, credentials, ports, external resources, or semantic changes.

## 3. Implement with restraint

- Prefer deletion, reuse, built-in features, existing dependencies, and small local changes, in that order where appropriate.
- Avoid speculative extensibility, wrappers with no distinct responsibility, duplicate pipelines, and opportunistic unrelated refactors.
- Preserve security, validation, error handling, accessibility, compatibility, and observability. Avoid undocumented fallback or swallowed errors.
- Add regression coverage for changed behavior and high-risk branches. Never weaken tests, linters, type checks, policies, or CI to make a change pass.
- If a justified compromise remains, identify the impact and follow-up rather than pretending it is resolved.

## 4. Verify with evidence

- Discover trusted verification commands from repository instructions and existing CI. Run applicable checks; do not invent a new build stack or install dependencies without need and authorization.
- Follow [verification](references/verification.md) for deterministic checks, trust boundaries, and high-risk changes.
- Optionally run the bundled read-only Git checker with an explicitly selected trusted base:

  `python3 <skill-directory>/scripts/verify.py --base <base-commit> --worktree`

  For committed changes use `--head HEAD` instead. Its result supplements existing checks; it is not a security scanner or a complete CI harness.
- Preserve every failure and distinguish pass, fail, and not run. Report the reason for skipped or unavailable checks. Do not claim tests passed from inspection alone.

## 5. Review and deliver

- Review the actual diff, including new files, deletions, and changed tests. Verify scope, correctness, failure modes, compatibility, and risk.
- Use [review checklist](references/review-checklist.md) before delivery. Request a separate reviewer when required and available; label self-review accurately.
- Create a branch, commit, push, or PR only within the user's authorization and repository policy. Never bypass required checks, approve your own protected changes, or merge without authority.
- Conclude with changes, verification results, remaining risks, and any required human decision. Do not disguise partial completion.
