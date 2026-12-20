# Fleet workflow

Use this workflow when work needs isolated branches, shared handoff state or cross-host verification. For ordinary native delegation, follow SKILL.md and the repository's existing verification process. No fleet setup is required.

## 1. Plan in the current host

The host agent owns planning, model choice and permission decisions. Check installed tools without opening a model session.

```sh
F="$SKILL/scripts/fleet.py"
python3 "$F" discover
# Only when the user authorized this provider
python3 "$F" discover --host deepseek
```

Intersect installed tools with the user's authorized providers. Never send source to a provider merely because a binary exists. Discovery cannot establish authentication, quotas or model entitlement. An authorized DeepSeek lookup asks OpenCode for its catalog and may contact the provider. Use least-privilege credentials. Child processes inherit the environment.

Write a minimal JSON plan outside the checkout. The human need only state the goal and authorized providers. Choose the worker for each cross-host task and the lowest sufficient effort. Use known model IDs only. Example for a Go repository:

```json
{
  "version": 1,
  "fleet": "pagination",
  "tasks": [
    {"id":"api","goal":"Fix cursor handling with a regression test",
     "paths":["internal/api"],"agent":"codex","profile":"balanced",
     "contracts":["resource:db"],"checks":["api-tests"]},
    {"id":"docs","goal":"Document the agreed cursor semantics",
     "paths":["docs"],"agent":"gemini","profile":"fast"}
  ],
  "integration_checks":["unit"]
}
```

Paths are literal files or directory prefixes. Use `depends_on` for task IDs. Unordered overlapping paths and shared API contracts are rejected. Equal `resource:` contracts serialize use of a port, database or Compose project in this fleet. They do not isolate other applications or fleets. Plans cannot specify executable commands.

## 2. Allocate and implement

Use a trusted base commit and dedicated integration branch. Choose checks from trusted base instructions or CI before allocating workers. Pin at least one named command and include all required checks. In these examples `PLAN` and `EVIDENCE` are paths to host-authored JSON files.

```sh
git branch integration/pagination "$BASE"
python3 "$F" --fleet pagination init --plan "$PLAN" --base "$BASE" --integration-ref integration/pagination --check 'unit=go test ./...'
python3 "$F" --fleet pagination next
```

Choose one execution path per wave.

- **Native delegation**. Run `schedule --limit 2` after the fleet name. Pass each returned task, worktree and branch to its native worker. Record the actual developer host with `finish --host`. Omit it if unknown. The host owns native session state, cancellation and retries. Have each worker commit locally and report checks. Keep the worker inside its assigned worktree.
- **Cross-host execution**. Run `dispatch --host codex --host gemini --limit 2` instead of schedule. The coordinator names the authorized hosts and assigns each task's `agent` in the plan. Only the ready wave is preflighted for host selection, paths and branches. Missing assignments in multi-host dispatch fail before allocation. A single eligible host can be inferred. Use `run --task api --host codex` for a previously scheduled worker.

`run` and `dispatch` default to a 900-second worker timeout. Use `--timeout` with 1–3600 seconds. A timeout stops the CLI process group and marks the task failed. Inspect changes before retrying.

The adapters translate the host's choices into local CLI arguments. Fast, balanced and deep express intent, not latency guarantees. Codex and Claude use their configured model or a known ID and profile-derived effort. Gemini uses flash, auto or pro unless a model is specified. DeepSeek uses a matching OpenCode catalog model. Explicit DeepSeek effort requires a matching variant. Generic OpenCode execution requires a known `model#variant`. Report unavailable capabilities and stop on failures. Do not silently switch providers.

## 3. Verify and integrate

Inspect each diff. For declared task checks, supply a map such as `{"api-tests":"go test ./internal/api passed at <sha>"}`. These are task-level assertions only.

```sh
python3 "$F" --fleet pagination finish --task api --host codex --evidence "$EVIDENCE"
python3 "$F" --fleet pagination finish --task docs --host gemini
python3 "$F" --fleet pagination status
```

Finish checks branch, worktree cleanliness, scope, index visibility and diff validity. Hold protected changes for owner review. Only after external approval, record it with `approve --task ID --commit SHA --record REVIEW_URL`. Never self-approve. This local receipt enables dependents after integration. It cannot authenticate reviewers or clear the final protected-change gate. Integrate approved commits into the dedicated branch using authorized Git operations that retain ancestry. Resolve conflicts deliberately. Repeat for unblocked tasks. Scripts never merge, push or grant approval.

## 4. Close and gate

Repeat the exact check names and parsed argument lists pinned at init. To change commands, start a new authorized fleet. The digest does not cover executable contents or environment. No shell expansion is performed. Use an isolated execution environment suitable for running candidate code.

```sh
python3 "$F" --fleet pagination close --host codex --host gemini --host claude --check 'unit=go test ./...'
python3 "$F" --fleet pagination gate
```

Only include Claude in this example if authorized. Closure uses local CLI sessions even for native development. Two detached worktrees pin testing and review to the same integration commit. The script measures real exits and keeps logs locally. The tester assesses coverage. The reviewer inspects the integrated change. Choose a non-developer reviewer when available. A single host or unknown developer identity limits independence. Use `--reviewer`, `--tester`, `--review-model` or `--test-model` for confirmed routes.

Findings, invalid verdicts, failed checks, detectable worktree changes and movement of the integration ref block closure. Gate requires the current passing audit, complete task ancestry, valid scope and a nonempty net diff. A task whose files all disappear from the final diff needs owner review. Tests must still check same-file semantic reversals. Exit 1 blocks delivery, 2 signals an operation error and 3 requires review. Recheck the SHA before preparing the PR. Trusted CI and repository approvals remain authoritative.

## 5. Repair, resume and clean up

- Use `next` after handoff. For allocated work, `handoff` means confirm ownership with the host before starting a worker, `inspect` means examine pending edits or missing output, and `finish` means validate the committed result. Inspect `status` for worktree paths, blockers, exit codes and audit details. Updated integration commits invalidate earlier audits.
- For worker errors, use `fail --task ID --reason TEXT` and `retry --task ID`. Inspect the worktree and rerun as needed. Escalate with `run --task ID --host HOST --profile deep` and a known `--model` only within budget.
- For a failed audit, use `repair --plan FILE` with new task IDs inside existing scopes. Finish and integrate the repair, then close and gate again. Limit repairs to two waves. Preserve the original base.
- After interruption use `recover`. Kernel locks protect live workers. Never unlink lock files. A partially created wave can leave allocated worktrees without workers. Inspect preserved branches, partial worktrees and logs before retry. Native worker sessions remain the host's responsibility.
- Run `cleanup --all` or `cleanup --task ID` after delivery. Dirty, ignored or hidden-index changes prevent removal. Branches are retained.

Local state lives under the Git common directory in `engineering-governance/fleets/<fleet>/`. Keep secrets out of plans, evidence and test logs. Worktrees share Git metadata and credentials. Scope checks are retrospective and local records are mutable.
