---
name: fleet
description: Coordinate explicit Fleet requests, named agents, isolated changes and governed delivery. Keep ordinary questions and local work with the host.
---

# Coding Fleet

Deliver the smallest **complete, correct, maintainable** change. Treat code volume as a cost, not a success metric. Respect user authorization and repository instructions; this skill never grants new permissions.

If `fleet` is missing from PATH or points to another tool, use `node ~/.coding-fleet/current/bin/fleet.ts` for the shell installer or `node "$(npm root -g)/coding-fleet/bin/fleet.js"` for a global npm install.

## Choose the execution path

- Handle simple questions and minor edits locally. For independent reads, prefer native subagents if delegation is authorized.
- Honor explicit team requests. For separate write scopes, named external agents or governed delivery, follow the [host workflow](references/fleet.md). Reuse the current Run. Only start `fleet run "GOAL"` for an authorized new Run.
- Managed leaders follow the [dispatch loop](references/fleet.md#on-each-wake) for code changes, even with one developer. Workers and reviewers follow their assigned [role](references/roles.md) and brief. Never start a nested team.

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
- Isolate concurrent writes in authorized branches and worktrees. Agree on shared contracts first.
- For concurrent work, follow [isolation](references/isolation.md). Do not assume worktrees isolate databases, credentials, ports, external resources, or semantic changes.
- Assign each independently testable outcome and its tests to one owner. Keep coupled changes together.
- Before dispatch, [pin the plan](references/fleet.md#2-pin-a-local-plan) and reserve independent review. Use Fleet’s assigned worktrees. Follow the [recovery rules](references/fleet.md#resume-first) for interruptions.

## 3. Verify with evidence

- Discover trusted verification commands from repository instructions and existing CI. Run applicable checks; do not invent a new build stack or install dependencies without need and authorization.
- Follow [verification](references/verification.md) for deterministic checks, trust boundaries, and high-risk changes.
- For normal/high-risk Git changes, run the bundled read-only checker when Node.js, Git, and a trusted base are available; for low-risk changes use it when useful. Otherwise record why it was not run. Select an explicit trusted ancestor (usually the merge base with the target branch):

  `fleet verify --base <base-commit> --worktree`

  For committed changes use `--head HEAD` instead. Read any repository policy from that base, not the candidate. Treat protected paths or abnormal index flags as review-required; review advisory paths (tests, lockfiles) for weakened coverage or unnecessary changes. A pass is only for the built-in checks, not overall delivery.
- Preserve every failure and distinguish pass, fail, and not run. Do not treat a new passing test as proof of a fix without a meaningful assertion or baseline. Report the reason for skipped/unavailable checks and pre-existing failures. Use the evidence format in [verification](references/verification.md). Never manufacture passing evidence or claim tests passed from inspection alone.

## 4. Review and deliver

- Review the actual diff, including new files, deletions, and changed tests. Verify scope, correctness, failure modes, compatibility, and risk.
- Use [review checklist](references/review-checklist.md) before delivery. Request a separate reviewer when required and available; label self-review accurately.
- For Fleet delivery require [pinned checks and independent review](references/fleet.md#4-verify-the-integrated-commit) on the exact integrated SHA. A passing local `fleet gate` completes local delivery. Follow the [publication workflow](references/fleet.md#5-publish-only-when-requested) only when authorized.
- Create a branch, commit, push, or PR only within the user's authorization and repository policy. Never bypass required checks, approve your own protected changes, or merge without authority.
- Conclude with changes, verification results, remaining risks, and any required human decision. If approval, required checks, or independent review are unavailable, do not describe the work as ready for a protected merge. Do not disguise partial completion.

For Fleet delivery, summarize `status` with actual workers, retries, handoffs, tests, and review. Report PR and CI separately when applicable. Report pending or stale evidence explicitly. Summarize reported worker token usage by vendor, flag missing data and avoid cross-vendor totals.
