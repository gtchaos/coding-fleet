---
name: fleet
description: Start a governed coding fleet for implementation, testing, independent review and optional PR delivery.
---

# Coding Fleet

Deliver the smallest **complete, correct, maintainable** change. Treat code volume as a cost, not a success metric. Respect user authorization and repository instructions; this skill never grants new permissions.

Use `node ~/.coding-fleet/current/bin/fleet.ts` if the installed `fleet` is missing from PATH or points to another tool.

Use [the host workflow](references/fleet.md) when coordinating a fleet. With multiple eligible vendors, use at least two across implementation and independent review. Report blockers honestly and show the exact `fleet --resume NAME` command for each repository.

Use `fleet run "GOAL"` only for an authorized new run. Check `fleet status --json` for task readiness and tokens. Pass the observed `--attempt` and available `--session` when stopping, resuming or reassigning a worker. Refresh on mismatch. Use `fleet gates` for human decisions, `fleet gate` for delivery evidence and `fleet pr checks` for CI. Check action flags with `fleet COMMAND [ACTION] --help`.

Discovery never grants access. Document single-vendor fallback in `singleVendorReason` when other vendors are detected or authorized. Respect remaining turns. Leave leader transfer and extra turns to the user. Pause on `host_change_required` and request explicit reassignment before issuing a fresh native brief. On takeover reconcile the existing plan and evidence before acting.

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
- When the user requests a fleet, run `fleet discover` and follow the [fleet workflow](references/fleet.md). Use the user's authorized, configured providers. Check authorized accounts with native tools. For Pi or OpenCode, use scoped catalog discovery and confirm exact provider/model IDs. Pass only verified, authorized backends to init and identify aliases of the same vendor. Treat authorized DeepSeek, Kimi, GLM, MiniMax and other backends as candidates. Catalogs may contact providers. Confirm actual backends for multi-provider tools. Never infer permission from installation or ask for a routing table.
- For Fleet, show the [task roster](references/fleet.md#show-task-progress) after dispatch and on status requests, unless Fleet launched you and shows it itself. Check `agy` even if Gemini CLI is absent. Bind native references with known host model and effort at startup. Repeat the full roster at every progress update and in the final summary, retaining completed tasks. Keep separate Task, Vendor, Model, Effort, Session ID / host reference, Tokens and State columns for every role. Use reported per-task counts only. Attribute handoff usage with `tokensByVendor`. Mark partial coverage and unknowns. Show private session IDs when available. For targeted resume, continue only that assignment once and stop if the original session is unavailable. Map actual native session labels to assignments. Include vendor icons, the leader and reserved review. Update on meaningful events without polling workers.
- Reserve an independent reviewer before assigning development. The host chooses the smallest useful team, model and effort per role using the fleet workflow. Briefly explain the choices and proceed. Reassess ready work and free slots after each completion or failure. Request the exact session first. Report confirmed recovery only for matching observed IDs. Preserve scoped progress and use the reviewed snapshot for cross-vendor handoff. Follow the recovery ladder before changing sessions or vendors. Check the current task and session before acting. Default to at most three concurrent claims. With one provider use its native subagents. With multiple providers actually launch workers across vendors, using native delegation where supported and `fleet dispatch TASK --wait` for external CLIs. Do not stop at a plan or substitute same-vendor sessions. Report unavailable roles and never fabricate activity.
- Respect manual stops. Worker stop records the interruption silently. Leave leader startup recovery to the user. Never retry a quota-blocked reviewer automatically on the same route. Two external reviews share one budget per integration SHA. Only a user may grant an extra call with `fleet audit --once`.
- For abandoned processes, `fleet recover TASK` repairs local state only. It spends no tokens and never wakes the leader. Report `next` and stop on a recovery-only request. Continuing with `fleet resume TASK` can consume quota and requires separate authorization.
- Pin trusted checks at init, claim scoped worktrees, inspect worker exits and diffs, and resume from `status`. Never self-approve protected changes.
- `fleet finish` brings each accepted commit into a dedicated branch. Merge by hand only to resolve a reported conflict. Obtain a separate review of that exact SHA, including coverage and open findings. Use `fleet audit` for live external review or `fleet audit --review FILE` for a separate native session. Repeat pinned checks and require `gate` at that SHA. Stop on missing approvals or unresolved issues after two pre-publication repairs.

## 3. Implement with restraint

Apply the [shared and role instructions](references/roles.md) for your assignment. When coordinating native sessions, forward Fleet’s complete brief and collect its ID before binding a worker or accepting an independent review. Refresh the brief on resume or handoff.

## 4. Verify with evidence

- Discover trusted verification commands from repository instructions and existing CI. Run applicable checks; do not invent a new build stack or install dependencies without need and authorization.
- Follow [verification](references/verification.md) for deterministic checks, trust boundaries, and high-risk changes.
- For normal/high-risk Git changes, run the bundled read-only checker when Node.js, Git, and a trusted base are available; for low-risk changes use it when useful. Otherwise record why it was not run. Select an explicit trusted ancestor (usually the merge base with the target branch):

  `fleet verify --base <base-commit> --worktree`

  For committed changes use `--head HEAD` instead. Read any repository policy from that base, not the candidate. Treat protected paths or abnormal index flags as review-required; review advisory paths (tests, lockfiles) for weakened coverage or unnecessary changes. A pass is only for the built-in checks, not overall delivery.
- Preserve every failure and distinguish pass, fail, and not run. Do not treat a new passing test as proof of a fix without a meaningful assertion or baseline. Report the reason for skipped/unavailable checks and pre-existing failures. Use the evidence format in [verification](references/verification.md). Never manufacture passing evidence or claim tests passed from inspection alone.

## 5. Review and deliver

- Review the actual diff, including new files, deletions, and changed tests. Verify scope, correctness, failure modes, compatibility, and risk.
- Use [review checklist](references/review-checklist.md) before delivery. Request a separate reviewer when required and available; label self-review accurately.
- Fleet finishes at a passing local `gate` for the exact SHA. No remote, CI, or hosting CLI is required. For authorized GitHub.com publication use fleet pr create. Without startup `--publish`, leaders need a one-time `fleet pr allow` grant. Never bypass a denial with native tools. Confirm its repository, base and head. Monitor configured checks and approvals. Distinguish no CI from pending or unknown results. Follow the [feedback workflow](references/fleet.md#5-publish-only-when-requested) to repair the same branch.
- Create a branch, commit, push, or PR only within the user's authorization and repository policy. Never bypass required checks, approve your own protected changes, or merge without authority.
- Conclude with changes, verification results, remaining risks, and any required human decision. If approval, required checks, or independent review are unavailable, do not describe the work as ready for a protected merge. Do not disguise partial completion.

For Fleet delivery, summarize `status` with actual workers, retries, handoffs, tests, and review. Report PR and CI separately when applicable. Report pending or stale evidence explicitly. Summarize reported worker token usage by vendor, flag missing data and avoid cross-vendor totals.
