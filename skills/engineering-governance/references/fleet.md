# Fleet development

Use the optional `scripts/fleet.py` coordinator for multi-agent tasks. It uses Git and Python's standard library only; sequential changes do not need fleet state.

## Plan and approve

The host agent inspects the repository and decomposes the requested change into a small DAG. Use concrete acceptance criteria, literal paths (file or directory prefix without a trailing slash; no globs), shared contract identifiers, dependency IDs, check names and select execution profile, host, model and reasoning effort autonomously. Users need not configure per-task profiles or model mappings. Minimize tasks and serialize overlapping changes. A plan cannot contain executable commands.

Example plan:

```json
{
  "version": 1,
  "fleet": "feature",
  "tasks": [
    {"id": "backend", "goal": "Implement API; add regression coverage",
     "paths": ["backend"], "contracts": ["api-v1"], "checks": ["backend-tests"],
     "profile": "deep", "agent": "codex"},
    {"id": "docs", "goal": "Document supported behavior",
     "paths": ["docs"], "checks": ["docs-check"], "profile": "fast"},
    {"id": "frontend", "goal": "Implement the agreed API integration",
     "paths": ["frontend"], "contracts": ["api-v1"], "depends_on": ["backend"],
     "checks": ["frontend-tests"], "profile": "balanced"}
  ],
  "integration_checks": ["integration-tests"]
}
```

Default: the host agent authors the plan, automatically choosing profiles and model/effort from known available and authorized host capabilities. Prefer host-native delegation when it supports isolated worktrees and the desired selection. Alternatively invoke the approved planner CLI in Auto mode:

```sh
python3 /path/to/skill/scripts/fleet.py --fleet feature plan --goal "Implement the feature" --output /tmp/feature-plan.json --host codex
```

Use a clean checkout and the host's read-only sandbox/permissions for planning. With a single supported installed CLI, omit `--host`. If several hosts are installed, the coordinator selects its current authorized host explicitly. Planner stdout must be JSON only. An advanced explicit argv planner is still possible. The command checks the resulting DAG and refuses detectable checkout changes; it is not a security sandbox. Review the plan before initialization or dispatch, and never overwrite an existing output file. No model API or SDK is built in.

## Schedule and execute

Create or select a **dedicated local integration branch** from the trusted base using ordinary Git. Initialize the fleet:

```sh
git branch integration/feature <base>
python3 /path/to/skill/scripts/fleet.py --fleet feature init --plan /tmp/feature-plan.json --base <base> --integration-ref integration/feature
python3 /path/to/skill/scripts/fleet.py --fleet feature schedule --limit 3
python3 /path/to/skill/scripts/fleet.py --fleet feature status
```

The coordinator validates cycles, unknown dependencies, parallel path overlaps (conservative case-insensitive comparison), and shared contract conflicts. Ordered overlaps are permitted. It allocates a branch and sibling worktree per ready task, never reusing an existing path/branch. A dependent task waits until its prerequisites are finished **and their recorded commits are ancestors of the integration branch**. This ensures the task starts with prerequisite code. The integration ref must continue descending from the original base.

Use the returned worktree with a native agent, or invoke the default Auto CLI on an already authorized host:

```sh
python3 /path/to/skill/scripts/fleet.py --fleet feature run --task backend --host codex
```

## Model, reasoning and speed profiles

Choose a profile per task during planning, based on its complexity and risk:

| Profile | Suitable work | Typical configuration |
| --- | --- | --- |
| fast | Mechanical edits, straightforward docs, small low-risk changes | Fast/low-cost model, low reasoning |
| balanced | Ordinary feature and bug-fix implementation | General-purpose model, medium reasoning |
| deep | Architecture, security, concurrency, migrations, difficult debugging and high-risk review | Strong reasoning model, high effort |

These are routing intents, not measured latency or provider guarantees. Profiles never change repository verification or review requirements.

### Auto routing (default)

No agent map, provider account setup, or model matrix is required. During task decomposition the coordinator sets `profile` and, if the host makes its available model choices known, optional `agent`, `model`, and `effort`. The host must already be installed, authenticated and authorized to process repository content. For example, a coordinator could choose:

```json
{"id":"review-fix","goal":"Fix an authorization boundary","paths":["src/auth"],
 "profile":"deep","agent":"codex","model":"<known-available-model-id>","effort":"high"}
```

The coordinator replaces the example model ID with an actually available one; the user need not choose it. If no alternate model is confirmed, Codex and Claude use the existing host model deliberately and derive effort (low/medium/high) from profile. No profile means balanced. Explicit effort cannot be below the balanced/deep profile's minimum. OpenCode requires a known exact `model#variant` to control reasoning; never invent a variant, or silently substitute a default when the requested setting is unavailable.

```sh
python3 /path/to/skill/scripts/fleet.py --fleet feature dispatch
```

Auto resolves the one supported installed CLI and constructs its standard noninteractive argv. If several are installed, the coordinator selects the already authorized host (the human does not choose per task):

```sh
python3 /path/to/skill/scripts/fleet.py --fleet feature dispatch --host codex
```

For an explicitly authorized cross-host fleet, repeat `--host codex --host claude --host opencode`; the first is the default for tasks without an explicit host, and no unlisted host may be called. Installed does not imply authenticated or permitted—ensure host/provider access and budget are authorized before invoking. Model IDs and effort are requests to the host, not guarantees; host unavailability or rejection fails the task without silent fallback. Model catalog discovery and actual provider behavior remain the host's responsibility, not a new SDK or gateway.

### Adaptive escalation

If verification or debugging reveals that a task needs stronger reasoning, the coordinator can explicitly rerun it with a higher profile and, if it knows an available stronger model, pass `--model MODEL`. It must remain within authorized budget/retry limits and must not retry indefinitely or downgrade an already selected effort.

```sh
python3 /path/to/skill/scripts/fleet.py --fleet feature run --task backend --host codex --profile deep
```

The improved selection is kept for subsequent Auto retries on the same host. OpenCode escalation requires a newly selected known model variant. A rejected command never automatically switches model, host or account.

### Advanced manual routing (optional)

An operator may still supply an explicit local agent map, outside the target checkout, via `dispatch --agents /path/to/approved-agents.json` instead of Auto. For a task with only `profile`, the key is the profile; for `agent` and `profile`, it is `agent:profile`. Example:

```json
{
  "fast": ["claude", "-p", "--model", "<fast-model>", "--effort", "low", "{task_prompt}"],
  "balanced": ["opencode", "run", "--model", "<provider/model#variant>", "{task_prompt}"],
  "codex:deep": ["codex", "exec", "--sandbox", "workspace-write",
                 "--model", "<reasoning-model>", "-c", "model_reasoning_effort=high", "{task_prompt}"]
}
```

This map overrides Auto for the wave, including model/effort; missing routes fail before allocation. Use the native host's supported flags. See [Codex configuration](https://developers.openai.com/codex/config-reference), [Claude Code settings](https://code.claude.com/docs/en/settings), and [OpenCode models](https://opencode.ai/docs/models).

All commands run with the task worktree as cwd, without a shell. Exact `{task_prompt}` tokens become the contract prompt, and `EG_TASK_CONTRACT` carries the JSON contract. Commands inherit the invoking environment; use least-privilege credentials and avoid unrelated secrets. Configure the host's authorized access to linked-worktree Git metadata if it needs to commit. Never disable safety controls to make dispatch work. No tokens, API keys, subscriptions, provider SDKs or background daemon are managed. Tests use mock CLI commands, not real model calls.

Dispatch starts a ready wave (bounded by active tasks), waits for subprocess exits, and records their exit results, chosen route and requested model/effort (not provider-confirmed telemetry). It does not automatically accept changes. Use native tools for async execution; this local CLI has no persistent server.

## Collect and integrate

An agent must commit only its authorized path scope, run the declared checks and report actual evidence. Finish a task after reviewing its diff and confirming evidence:

```sh
# /tmp/backend-evidence.json: {"backend-tests": "command, exit code 0, run link if available"}
python3 /path/to/skill/scripts/fleet.py --fleet feature finish --task backend --evidence /tmp/backend-evidence.json
```

The checker rejects dirty worktrees, hidden index flags, outside-scope changes and failed tracked-diff checks. Protected changes become `review_required`. Evidence strings are recorded as operator assertions, not verified test results. A successful process exit alone is not task completion. Use `fail --task ID --reason TEXT` and `retry --task ID` to pause and resume an unsuccessful task without deleting its worktree. A CLI failure must be corrected/rerun before finishing.

Review, then integrate the recorded task branches through normal authorized Git operations into the dedicated integration branch. Keep their commit ancestry (fast-forward or merge; squash/rebase changes commit identities and is intentionally not accepted by this gate). Resolve shared-contract conflicts deliberately. Repeat `schedule` or `dispatch` for the next ready wave. The coordinator never merges, pushes, approves changes, or changes branch protection.

When all tasks are integrated, run the repository's integrated tests and record evidence for the declared integration checks and the trusted base repository policy's required checks, then run:

```sh
python3 /path/to/skill/scripts/fleet.py --fleet feature gate --evidence /tmp/integration-evidence.json
```

The gate verifies recorded task commit ancestry, aggregate path scope, built-in diff checks and supplied evidence. It still requires normal independent review and trusted CI for correctness or approval. Exit 3 means protected changes need review; 1 indicates failed gate/agent or blocked bulk cleanup; 2 indicates invalid input or operation error. The gate reads a committed integration ref, not uncommitted local changes.

## Clean up safely

```sh
python3 /path/to/skill/scripts/fleet.py --fleet feature cleanup --task backend
python3 /path/to/skill/scripts/fleet.py --fleet feature cleanup --all
```

Only finished worktrees at their recorded commit are removed; dirty, untracked, ignored or hidden-index files prevent cleanup. Bulk cleanup reports blocked tasks rather than forcing removal. Branches are always retained, even when worktrees are removed before integration.

State is a small JSON file in the shared Git common directory under `engineering-governance/fleets/<fleet>/`, protected by an exclusive lock and atomic replacement. It is visible from linked worktrees on the same machine. `status` shows readiness/blocking dependencies, task states, worktrees, recorded commits and CLI exit status. Do not put secrets in plans or evidence. This local state is not a tamper-proof audit log or cross-machine coordination service. If a process is killed during a state mutation, creation or execution, inspect Git worktrees and running processes before manual recovery; never break a lock while a coordinator may still be active. There is no automatic retry after a crash.

Worktrees isolate files, not Git metadata, credentials, external services or execution security. Scope checks are post-execution checks, not filesystem access controls. Use host sandbox and permission policies for actual security isolation.
