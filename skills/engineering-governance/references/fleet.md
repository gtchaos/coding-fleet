# Fleet development

Use the optional `scripts/fleet.py` coordinator for multi-agent tasks. It uses Git and Python's standard library only; sequential changes do not need fleet state.

## Start from any host

Tell your current Agent: "Use engineering-governance, launch a fleet for this feature with my Codex, Gemini and DeepSeek subscriptions; choose roles/models yourself." The current host is the coordinator, not a separate orchestrator service. Use the commands below internally; users do not need to author a plan or model matrix.

```sh
python3 /path/to/skill/scripts/fleet.py discover
# Only after DeepSeek is authorized:
python3 /path/to/skill/scripts/fleet.py discover --host deepseek
```

Discovery checks PATH for Codex (`codex`), Claude Code (`claude`), Gemini (`gemini`) and OpenCode (`opencode`). A DeepSeek route is a potential OpenCode route, not proof that DeepSeek is configured. Explicit DeepSeek discovery queries `opencode models deepseek` for configured catalog IDs, without sending repository source or reading credentials. It may contact the provider catalog and does not establish account eligibility or remaining quota. The host authorizes the intersection of installed and user-approved providers once, then uses that set for dispatch and closure; never invoke unapproved CLIs merely because discovered.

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

For a shared database, port or Compose project, add matching `resource:db`, `resource:port-3000` or `resource:compose-demo` entries to task contracts. The planner adds serial dependencies in topological order within the fleet. Use consistent identifiers. This does not lock unrelated fleets or external applications.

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

The coordinator replaces the example model ID with an actually available one; the user need not choose it. If no alternate model is confirmed, Codex and Claude use the existing host model deliberately and derive effort (low/medium/high) from profile. No profile means balanced. Explicit effort cannot be below the balanced/deep profile's minimum. Gemini maps profiles to official flash/auto/pro aliases unless the coordinator selects a known model; it does not claim to set an independent effort flag. DeepSeek via OpenCode selects a catalog model matching the speed/reasoning intent (flash/chat versus pro/reasoner/R1), or an exact discovered model/variant. Actual effort is model-managed unless a verified variant provides it; an explicit effort request needs a known variant. Generic OpenCode requires a known exact `model#variant` to control reasoning. Never invent a variant or silently substitute a default on failure.

```sh
python3 /path/to/skill/scripts/fleet.py --fleet feature dispatch
```

Auto resolves the one supported installed CLI and constructs its standard noninteractive argv. If several are installed, the coordinator selects the already authorized host (the human does not choose per task):

```sh
python3 /path/to/skill/scripts/fleet.py --fleet feature dispatch --host codex
```

For an explicitly authorized cross-host fleet, repeat `--host codex --host gemini --host deepseek`. Explicit task routes take precedence; unassigned tasks filter unsupported effort controls and prefer direct reasoning controls for deep work or speed aliases for fast work, then balance load. Discovery reports executable presence and control support. Availability stays unknown without a verified account signal. The planner should choose explicit hosts for capability-specific tasks (exact model IDs require an explicit host in a multi-host fleet). No unlisted host may be called. Installed does not imply authenticated or permitted—ensure host/provider access and budget are authorized before invoking. Model IDs and effort are requests to the host, not guarantees; host unavailability or rejection fails the task without silent fallback. Apart from the authorized OpenCode DeepSeek catalog lookup, exact model discovery and actual provider behavior remain the host’s responsibility, not a new SDK or gateway.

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

Review, then integrate the recorded task branches through normal authorized Git operations into the dedicated integration branch. Keep their commit ancestry (fast-forward or merge; squash/rebase changes commit identities and is intentionally not accepted by this gate). Resolve shared-contract conflicts deliberately. Repeat `schedule` or `dispatch` for the next ready wave. The scripts never merge, push, approve changes or change branch protection.

Once integrated, run `close` below. Then call `gate` before delivery. It requires the current integration SHA, nonempty effective changes, complete ancestry, scoped changes, successful measured checks and passing verdicts. An evidence string cannot override missing, failed or stale audits. A task whose changed files all disappear from the final diff requires owner review. Same-file semantic reversals still need targeted tests. Exit 1 blocks delivery, 2 indicates an operational error and 3 requires owner review.

## Handoff and recovery

Use `next` to get the next action and affected task IDs without launching a worker. Read `status` for the underlying evidence. A moved integration head marks an audit stale. Rerun closure for the new commit. Review must use an authorized non-developer host if available. Separate sessions on a single host or unknown developer identity limit independence. Host identity does not attest to an underlying model or account.

On macOS/Linux, kernel locks are released when the last holder exits. Worker and audit processes inherit their lease. Never unlink lock files. After interruption use `recover` to mark abandoned executions failed or an abandoned audit interrupted. Live leases block recovery. Inspect preserved worktrees before retry. If creation left a branch or directory, inspect it manually. Recovery never deletes files or starts a new process on its own.

## Close the loop: independent test and review

The host discovers actual repository test commands from trusted base instructions and CI, not from candidate agent output, then supplies named argv strings to the close operation. This is internal to the skill workflow, not human configuration. Use one name per declared integration or base-policy check. Example for a Go repository:

```sh
python3 /path/to/skill/scripts/fleet.py --fleet feature close \
  --host codex --host gemini --host deepseek --check 'integration-tests=go test ./...'
```

Close checks the complete integrated task ancestry and scope, rejects missing required check commands, and holds protected changes for human review. It creates two independent detached worktrees at the exact integration commit. It prefers providers other than recorded developers and distinct reviewer/tester providers where possible; the coordinator can choose `--reviewer`, `--tester`, `--review-model` or `--test-model` based on capabilities. Review uses deep routing; testing uses balanced routing. Both are read-only agent sessions: the tester evaluates coverage, while the script executes the trusted checks in the test worktree and records actual exit codes and local log paths. Model output must be a structured verdict; findings, invalid/missing output, failing commands, detectable changes to tracked/untracked files or a moved integration ref fail closure. No raw check logs are sent to the reviewer. A start/exit is not a test pass. Scripts do not run commands from model verdicts.

For a fixable failed audit, write a small repair plan using the original schema with **new task IDs** and paths within the original scopes, then:

```sh
python3 /path/to/skill/scripts/fleet.py --fleet feature repair --plan /tmp/repair.json
```

The repair appends tasks depending on all previous tasks; the original base, task state and audit history remain. Dispatch, finish, and integrate the repair, then close again. At most two repair waves are allowed; stop for a human decision beyond that. Do not auto-merge the target branch. Clean unchanged audit worktrees automatically; retain dirty/ignored artifacts. Status includes routes, commit, results and log paths. A clean local close is not equivalent to trusted CI or approval; the host still follows the repository PR workflow.

## Clean up safely

```sh
python3 /path/to/skill/scripts/fleet.py --fleet feature cleanup --task backend
python3 /path/to/skill/scripts/fleet.py --fleet feature cleanup --all
```

Only finished worktrees at their recorded commit are removed; dirty, untracked, ignored or hidden-index files prevent cleanup. Bulk cleanup reports blocked tasks rather than forcing removal. Branches are always retained, even when worktrees are removed before integration.

State is a small JSON file in the shared Git common directory under `engineering-governance/fleets/<fleet>/`, protected by an exclusive lock and atomic replacement. It is visible from linked worktrees on the same machine. `status` shows readiness/blocking dependencies, task states, worktrees, recorded commits and CLI exit status. Do not put secrets in plans or evidence. This local state is not a tamper-proof audit log or cross-machine coordination service. If a process is killed during a state mutation, creation or execution, inspect Git worktrees and running processes before manual recovery; never break a lock while a coordinator may still be active. There is no automatic retry after a crash.

Worktrees isolate files, not Git metadata, credentials, external services or execution security. Scope checks are post-execution checks, not filesystem access controls. Use host sandbox and permission policies for actual security isolation.
