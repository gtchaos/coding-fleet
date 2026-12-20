# Fleet development

Use the optional `scripts/fleet.py` coordinator for multi-agent tasks. It uses Git and Python's standard library only; sequential changes do not need fleet state.

## Plan and approve

The host agent inspects the repository and decomposes the requested change into a small DAG. Use concrete acceptance criteria, literal paths (file or directory prefix without a trailing slash; no globs), shared contract identifiers, dependency IDs, check names and optionally the assigned agent. Minimize tasks and serialize overlapping changes. A plan cannot contain executable commands.

Example plan:

```json
{
  "version": 1,
  "fleet": "feature",
  "tasks": [
    {"id": "backend", "goal": "Implement API; add regression coverage",
     "paths": ["backend"], "contracts": ["api-v1"], "checks": ["backend-tests"],
     "agent": "codex"},
    {"id": "docs", "goal": "Document supported behavior",
     "paths": ["docs"], "checks": ["docs-check"], "agent": "claude"},
    {"id": "frontend", "goal": "Implement the agreed API integration",
     "paths": ["frontend"], "contracts": ["api-v1"], "depends_on": ["backend"],
     "checks": ["frontend-tests"], "agent": "opencode"}
  ],
  "integration_checks": ["integration-tests"]
}
```

Either author this plan in the host agent or optionally invoke an approved read-only planner CLI to generate it:

```sh
python3 /path/to/skill/scripts/fleet.py --fleet feature plan --goal "Implement the feature" --output /tmp/feature-plan.json -- codex exec --sandbox read-only "{task_prompt}"
```

Use a clean checkout and the host's read-only sandbox/permissions for planning. Planner stdout must be JSON only. The command checks the resulting DAG and refuses detectable checkout changes; it is not a security sandbox. Review the plan before initialization or dispatch, and never overwrite an existing output file. No model API or SDK is built in.

## Schedule and execute

Create or select a **dedicated local integration branch** from the trusted base using ordinary Git. Initialize the fleet:

```sh
git branch integration/feature <base>
python3 /path/to/skill/scripts/fleet.py --fleet feature init --plan /tmp/feature-plan.json --base <base> --integration-ref integration/feature
python3 /path/to/skill/scripts/fleet.py --fleet feature schedule --limit 3
python3 /path/to/skill/scripts/fleet.py --fleet feature status
```

The coordinator validates cycles, unknown dependencies, parallel path overlaps (conservative case-insensitive comparison), and shared contract conflicts. Ordered overlaps are permitted. It allocates a branch and sibling worktree per ready task, never reusing an existing path/branch. A dependent task waits until its prerequisites are finished **and their recorded commits are ancestors of the integration branch**. This ensures the task starts with prerequisite code. The integration ref must continue descending from the original base.

Use the returned worktree with a native agent, or invoke an explicitly authorized local CLI:

```sh
python3 /path/to/skill/scripts/fleet.py --fleet feature run --task backend -- codex exec --sandbox workspace-write "{task_prompt}"
```

For concurrent cross-model execution in one wave, keep an operator-controlled agent map outside the target checkout. Example with host defaults:

```json
{
  "codex": ["codex", "exec", "--sandbox", "workspace-write", "{task_prompt}"],
  "claude": ["claude", "-p", "{task_prompt}"],
  "opencode": ["opencode", "run", "{task_prompt}"]
}
```

```sh
python3 /path/to/skill/scripts/fleet.py --fleet feature dispatch --agents /path/to/approved-agents.json --limit 3
```

The map is explicit input, not executable content from the plan. Each command runs with the task worktree as cwd, without a shell; exact `{task_prompt}` argv tokens become the contract prompt, and `EG_TASK_CONTRACT` carries the JSON contract. Choose model flags per the installed CLI, e.g. OpenCode's `--model provider/model`. Commands inherit the invoking process environment; run with least-privilege credentials and avoid unrelated secrets in that environment. You must install/login/configure each host (including authorized access to linked-worktree Git metadata if it needs to commit) and authorize provider access to repo context, costs and noninteractive permissions. Never disable safety controls just to make dispatch work. No tokens, API keys, provider SDKs, subscriptions or background daemon are managed by the coordinator. Mock CLI integration tests cover the command interface, not actual provider calls.

Dispatch starts a ready wave (bounded by the number of active tasks), waits for subprocess exits, and records their results. It does not automatically accept their changes. Use separate shell sessions or the host's native tools for async execution; this local CLI has no server or persistent background execution.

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
