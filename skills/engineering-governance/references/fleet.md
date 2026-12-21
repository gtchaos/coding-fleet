# From a feature request to one pull request

The host plans the work, chooses providers and models, starts independent tasks concurrently and supervises retries. The user supplies the goal and permissions. For a small sequential change without an explicit fleet request, use the normal repository workflow.

## 1. Discover eligible providers

Run `python3 "$SKILL/scripts/fleet.py" discover` on the execution machine. This only reads PATH. Inspect resolved paths before running `discover --probe`, which runs supported CLIs with `--version` and a five-second timeout. An available binary still has unknown account status. Check actual access using the host's authorized capabilities. Never read credentials or infer permission from installation.

- One eligible provider uses native subagents and an independent reviewer. With no recognized CLI, use the current native host if capable. Disclose any missing delegation or review capability.
- With several providers, assign work across vendors. In a two-provider setup, one can implement and the other can review. The combined worker and reviewer records must span at least two vendors.
- After verifying executable paths, check authorized accounts with `discover --account openai --account anthropic` or equivalent native status commands. These probes report status only. Check CLI help for the installed version, exact model and effort support. Exclude known unavailable routes and recent authentication or quota failures for this run. Inspect only the result needed for access. Skip unavailable accounts. Account access alone never grants permission to share code.
- For authorized catalogs use `discover --catalog pi:deepseek --catalog opencode:moonshotai` with the actual backend IDs. Pi checks auth without refresh and filters its full native listing locally. OpenCode lists the requested backend. These commands may contact providers. Unknown account status or an unconfirmed listing requires native verification before dispatch. Never guess IDs or read secrets.
- Pass each confirmed backend explicitly at init. Use `--provider openai --provider company=openai` for two routes to OpenAI, with `--native-provider openai` for the host. A bare ID asserts its vendor identity subject to known aliases. Verify custom gateways and bind each to one vendor for the run. Skip ambiguous routes. For a native host without a CLI, pass its verified ID. Mode is decided at init from distinct vendors.
- Use the exact route ID after init, e.g. `--provider deepseek --pi-model deepseek/<confirmed-id>` or `--provider moonshotai --opencode-model moonshotai/<confirmed-id>`. Honor explicit user choices. Report unavailable roles and never broaden access to work around failure.

## Choose the team before dispatch

1. Honor explicit constraints. For trivial work outside Fleet, delegate nothing. For an explicit Fleet fix, the host can implement in a claimed native worktree and delegate only the later review. For a feature start one implementation worker, adding a test writer only for a stable contract. For large changes run up to three independent owners in waves. Keep shared contracts sequential. Stop adding workers when coordination costs outweigh independent work. Reserve a separate reviewer for the integrated SHA, preferably from another vendor.
2. For each role, filter by confirmed access, tools, permissions and context needs. Prefer native delegation where it meets isolation and vendor requirements. Use known task fit, then observed availability, latency or cost to break ties. Never rank by brand or invent quota data. Use the provider default when capabilities are uncertain. For transports confirm the exact model first.
3. Start with low effort for mechanical edits, medium for routine implementation and tests, high for ambiguous design, security, concurrency or risky review. Raise effort for unresolved reasoning failures. Use only supported settings. Keep native defaults when controls are missing.
4. Tell the user the planned roles, number running together, provider/model, effort (or default) and a brief reason. Proceed within authorization. Distinguish requested settings from observed outcomes. Re-evaluate after completions or failures. Replace unavailable candidates before claiming. After claim preserve the provider and retry only as described below. Report blocked assignments.

## 2. Pin the contract

Write the plan outside the checkout. Use literal paths and explicit `depends_on` ordering for shared paths, contracts or resources. Resource names coordinate only declared tasks in this fleet. The example assumes an agreed cursor contract and independently writable implementation and regression tests.

```json
{
  "version": 1,
  "fleet": "pagination",
  "tasks": [
    {"id":"api","goal":"Add exclusive cursor pagination to orders","paths":["internal/orders"]},
    {"id":"tests","goal":"Cover empty, boundary and final pages","paths":["integration/orders"]}
  ],
  "integration_checks":["unit"]
}
```

Start a fresh fleet ID. Set absolute paths for SKILL and PLAN. Select a trusted BASE SHA and at least one real check from trusted instructions or CI. Here the host is Codex with authorized Claude and Gemini CLIs.

```sh
F="$SKILL/scripts/fleet.py"
git branch integration/pagination "$BASE"
python3 "$F" --fleet pagination init --plan "$PLAN" --base "$BASE" --integration-ref integration/pagination \
  --provider openai --provider anthropic --provider google --native-provider openai --check 'unit=go test ./...'
python3 "$F" --fleet pagination status
python3 "$F" --fleet pagination claim --task api --worker dev-api --provider anthropic
python3 "$F" --fleet pagination claim --task tests --worker dev-tests --provider openai
```

Read `status` before each batch. Pick up to `available_slots` pending tasks marked `ready` (dependencies satisfied). Claim only work you can start now. Run one worker per claim without nested delegation. Each claim holds a slot until successful `finish` or `release`, including during failures and retries. The default is three slots per fleet. Lower it with `init --max-workers N` for local constraints, or raise it only on explicit user request. Refill free slots as work finishes. The coordinator and subsequent audit are outside this count.

Use stable distinct worker IDs with lowercase letters, digits and hyphens. A claim reserves one worktree and branch. In single-provider mode all workers are native. In cross-provider mode only the host's own provider may be designated native. Omit `--native-provider` for all-external workers.

## 3. Execute and integrate

In this example delegate tests to a native subagent in its claimed worktree. In parallel start the external implementation worker.

```sh
python3 "$F" --fleet pagination launch --task api --worker dev-api --provider anthropic
```

The host picks the lowest sufficient model and effort based on confirmed CLI support. Omit overrides for vendor defaults. Both launch and external review accept `--model ID` for Codex, Claude and Gemini, or `--effort low|medium|high` for Codex, Claude and Pi (mapped to `--thinking` on Pi). Leave effort unset for Gemini and OpenCode. Pi and OpenCode use their respective provider/model flags. Pi reviews restrict built-in tools and disable MCP. OpenCode review requires a separately configured read-only policy and isolation. Keep credentials out of plans and arguments. Use isolated, least-privilege environments, especially for hooks, MCP servers and candidate tests. Never bypass provider permissions.

Compare `requested` with `effective` on the execution or reviewer source. Pi JSON events confirm the final assistant model. Missing or mismatched Pi model evidence blocks acceptance. Null means unknown, including effort when a CLI can clamp it. Set native options inside the host and report only observed values.

Inspect actual exit codes, logs and diffs before accepting work. For external workers, launch records the exit commit and Git tree using a temporary index. No net change returns `no_output` even on exit 0. If the worker committed everything, finish that exact commit. Otherwise commit the reviewed output as one direct child of the exit commit, preserving its recorded tree. Treat further edits as new work. For tasks with declared checks add `--evidence FILE` containing assertions such as `{"api-tests":"go test ./internal/orders passed at <sha>"}`. These cannot replace integration tests.

```sh
python3 "$F" --fleet pagination finish --task api --worker dev-api
python3 "$F" --fleet pagination finish --task tests --worker dev-tests
```

### Resume first

Use the same task and worker ID for `launch`, `recover`, `release` and `finish`. Keep the session reference from the native host for native assignments. Confirm the process has stopped. For an abandoned running receipt use `recover --task api --worker dev-api` after the lease is free. Use plain `recover` for an abandoned audit. Never delete locks. Inspect the status, diff, untracked files and trusted logs. A failed attempt cannot finish.

1. **Resume.** For a transient network failure retry once. For interruption or timeout inspect progress first. Repeat the original launch with identical options. A recorded ID requests a resume. Report `confirmed` only for matching observed IDs, `unverified` when the CLI supplies no evidence, and `fresh` for new sessions. Stop on `mismatch` and inspect before further work. Without an ID the worker starts a new session in the same worktree. For native tasks resume through the host. Default timeout is 900 seconds (1–3600).
2. **New session, same worktree.** If resume fails or settings must change, pass `--fresh "completed work, remaining steps, checks and decisions"` to launch. Rediscover an unavailable model before retrying. For reasoning errors consider higher supported effort.
3. **Handoff.** On quota or login failure skip retries on that route. Select another approved backend. Confirm that sharing the partial work and local artifacts with it is authorized. For native workers confirm they have stopped and add `--native-stopped`. Pass a short sanitized summary, never credentials or transcripts. Inspect the actual diff including untracked files for sensitive information before release. The same vendor reuses the checked worktree. A different vendor receives a new worktree on the task base with the pinned snapshot staged, leaving the old directory, ignored files and intermediate commits behind. Recheck authorization for the whole checkout. Git history and metadata remain shared. Use a new worker ID and recheck reviewer independence.
4. **New worktree.** If no progress exists, release without flags and reclaim. If work is unsafe to reuse, `release --quarantine` leaves the old checkout untouched and the next claim starts from the integration branch. Inspect quarantined work manually. Never reset or discard partial work.

```sh
python3 "$F" --fleet pagination release --task api --worker dev-api --handoff "Cursor parsed. Finish boundary checks and run unit tests."
python3 "$F" --fleet pagination claim --task api --worker backup-api --provider google
python3 "$F" --fleet pagination launch --task api --worker backup-api --provider google
```

If only testing remains after a failed attempt, add `--verify-only` to the next launch. The recorded output tree must match exactly, include a net change from base and stay unchanged. Finish normally, then run pinned checks and independent review. Never add filler edits. If `finish` rejects a successful run, inspect `acceptance`. Retry the same worker on its exact output to correct the rejection or use `release --quarantine` to preserve the checkout.

Allow at most two external launches per worker and four per task, including replacements. Reserve the second pair for a new worker. Count native attempts in the host. The separate two-repair limit applies after audit or CI failures. Inspect `report` for attempt outcomes. Do not create a fresh fleet to evade a retry limit.

Hold protected tasks for owner review. Only after external approval, record `approve --task ID --commit SHA --record REVIEW_URL` for that exact task. This unlocks dependents after integration. Integrate accepted commits on the dedicated branch with authorized Git operations preserving ancestry. Resolve conflicts deliberately. Repeat for unblocked work.

## 4. Test and independently review the integrated SHA

Cross-provider closure runs the pinned commands, then invokes a separate CLI reviewer on a fresh detached snapshot. It records the exit status and raw output and rejects user-supplied review files. The reviewer must return strict JSON with commit, verdict, findings and coverage. Identity comes from the invocation.

```sh
python3 "$F" --fleet pagination close --provider google --reviewer peer-1 --check 'unit=go test ./...'
python3 "$F" --fleet pagination gate
```

In native mode obtain a real separate session's result and use `close --review "$REVIEW" --check 'unit=go test ./...'` instead. Save the following shape outside the checkout with the actual full SHA, provider, distinct session reference and findings. This evidence is labelled a native assertion. Never invent a peer or accept self-review.

```json
{"commit":"<full SHA>","reviewer":"peer-1","provider":"openai","session":"<native session reference>",
 "verdict":"pass","findings":[],"coverage":"Reviewed empty, boundary and final pages."}
```

A negative verdict or any open finding blocks delivery. Starting another audit immediately marks the old delivery stale, even at the same SHA. Refresh delivery after the new gate passes. Tests and review can proceed while approval is pending. For protected changes or fully reverted task paths, obtain the required external integration approval before recording `approve --commit SHA --record REVIEW_URL` and checking gate again. A new integration SHA requires fresh evidence. Task approval and final approval have different scopes. Repository-side PR approvals still apply.

## 5. Submit and track one PR

Only publish if the user authorizes it. Verify the repository, remote, target branch and exact passing SHA. Use the host's native GitHub integration when available. Check that the target branch still points to the exact BASE pinned at init. Push the gated SHA without force, reuse the open PR for this head and base or create one, then fetch its base and head SHAs, checks and review decision. Pass a fresh GitHub snapshot to `deliver --github OWNER/REPO --base-branch main --snapshot FILE`. This path performs local validation only. Use `gh pr view --json url,state,baseRefName,headRefName,headRefOid,isCrossRepository,reviewDecision,statusCheckRollup` and include `baseRefOid` from the matching PR API response (base.sha). The first PR URL and target are pinned. Never replace a closed or missing PR silently.

Prefer a live refresh. For host snapshots supply `observedAt` (UTC Unix milliseconds at fetch, at most five minutes old). Include a unique stable `name`, check run `id`, `updatedAt` (UTC Unix milliseconds from GitHub), `runAttempt` when available, and the actual status or conclusion per check. Never substitute fetch time for a missing check timestamp. Missing freshness evidence cannot prove success. Older, conflicting or incomplete histories are rejected. After a live delivery use live checks for that SHA. Snapshots are trusted host assertions, not authenticated GitHub responses.

For a same-repository GitHub.com PR with a matching origin, the optional gh path performs the push, lookup, creation and status check. It compares the remote base before push and the PR base after publication. A missing or changed base blocks delivery. If the target advanced, start a fresh fleet against its new tip and repeat verification. Use absolute file paths and an approved PR description.

```sh
python3 "$F" --fleet pagination deliver --github OWNER/REPO --base-branch main --title "Add cursor pagination" --body-file "$BODY"
```

Use native CI monitoring or `gh pr checks PR_URL --watch --fail-fast` and refresh delivery with the same command. Pending or missing checks cannot prove success. On CI failure or changes requested, inspect findings, use `repair --plan FILE` with fresh IDs within the original scope, and repeat integration, closure and delivery on the same branch. Stop after two repairs. Use `report` to summarize workers, peak claims, reassignments, settings, checks, review, PR, SHA and CI. Include outstanding approvals and blockers. Never merge automatically.

Exit 1 indicates failure, 2 an operation error and 3 pending review or CI. After delivery, `cleanup --all` removes finished clean worktrees and retains branches. Inspect preserved dirty or ignored files manually. Worktrees share Git metadata and credentials. Local logs and records under the common Git directory in `engineering-governance/fleets/<fleet>/` are mutable. Model identity and approvals require trusted external systems. The pinned command digest covers arguments only. Repository policy and CI remain authoritative.
