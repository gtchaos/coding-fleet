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
- For bug fixes, reproduce the failure before changing code when feasible. For normal/high-risk changes, capture targeted baseline results when existing failures could obscure regressions. Do not rerun an expensive full suite unnecessarily.
- Use [minimalism](references/minimalism.md) when introducing a dependency, architecture, abstraction, fallback, or duplicated implementation.

## 2. Isolate execution when needed

- Keep a single sequential task in its existing authorized checkout when safe. Never switch, reset, stash, or overwrite unrelated user changes.
- Use separate branches and Git worktrees for concurrent independent tasks only when authorized or consistent with the repository workflow. Define ownership of paths and shared contracts before execution.
- For concurrent work, follow [isolation](references/isolation.md). Do not assume worktrees isolate databases, credentials, ports, external resources, or semantic changes.
- For an explicitly requested fleet, use the optional [fleet workflow](references/fleet.md): decompose into a minimal task DAG with path scopes, shared contracts, checks and agent aliases; choose a fast profile for mechanical low-risk tasks, balanced for typical implementation, and deep for high-risk or complex reasoning. Default to adaptive routing: choose an authorized host, model and effort from the host-visible capabilities; users do not configure per-task profiles. Prefer native delegation when it can enforce the chosen worktree and select models/effort; otherwise use fleet Auto CLI dispatch. Use the current known model and profile-derived effort if the host has no alternate catalog. Explicit model/variant or effort failures must stop; never silently downgrade or switch providers. Explicit route maps are an advanced option; validate it, schedule ready tasks, collect their evidence, and integrate only through the authorized repository workflow. Use the host agent itself to plan or an explicitly authorized CLI planner. After failure, reassess the cause and escalate model/effort only when justified within authorized cost and retry limits; never auto-loop. Never launch a provider or transmit repository context without authorization. Use the fleet gate before final delivery; do not auto-merge or force-clean worktrees.

## 3. Implement with restraint

- Prefer deletion, reuse, built-in features, existing dependencies, and small local changes, in that order where appropriate.
- Avoid speculative extensibility, wrappers with no distinct responsibility, duplicate pipelines, and opportunistic unrelated refactors.
- Preserve security, validation, error handling, accessibility, compatibility, and observability. Avoid undocumented fallback or swallowed errors.
- Add regression coverage for changed behavior and high-risk branches. Never weaken tests, linters, type checks, policies, or CI to make a change pass.
- If a justified compromise remains, identify the impact and follow-up rather than pretending it is resolved.

## 4. Verify with evidence

- Discover trusted verification commands from repository instructions and existing CI. Run applicable checks; do not invent a new build stack or install dependencies without need and authorization.
- Follow [verification](references/verification.md) for deterministic checks, trust boundaries, and high-risk changes.
- For normal/high-risk Git changes, run the bundled read-only checker when Python, Git, and a trusted base are available; for low-risk changes use it when useful. Otherwise record why it was not run. Select an explicit trusted ancestor (usually the merge base with the target branch):

  `python3 <skill-directory>/scripts/verify.py --base <base-commit> --worktree`

  For committed changes use `--head HEAD` instead. Read any repository policy from that base, not the candidate. Treat protected paths or abnormal index flags as review-required; review advisory paths (tests, lockfiles) for weakened coverage or unnecessary changes. A pass is only for the built-in checks, not overall delivery.
- Preserve every failure and distinguish pass, fail, and not run. Do not treat a new passing test as proof of a fix without a meaningful assertion or baseline. Report the reason for skipped/unavailable checks and pre-existing failures. Use the evidence format in [verification](references/verification.md). Never manufacture passing evidence or claim tests passed from inspection alone.

## 5. Review and deliver

- Review the actual diff, including new files, deletions, and changed tests. Verify scope, correctness, failure modes, compatibility, and risk.
- Use [review checklist](references/review-checklist.md) before delivery. Request a separate reviewer when required and available; label self-review accurately.
- Create a branch, commit, push, or PR only within the user's authorization and repository policy. Never bypass required checks, approve your own protected changes, or merge without authority.
- Conclude with changes, verification results, remaining risks, and any required human decision. If approval, required checks, or independent review are unavailable, do not describe the work as ready for a protected merge. Do not disguise partial completion.
