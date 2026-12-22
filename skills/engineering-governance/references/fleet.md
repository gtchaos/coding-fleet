# From a feature request to one pull request

The host plans the work, chooses providers and models, starts independent tasks concurrently and supervises retries. The user supplies the goal and permissions. For a small sequential change without an explicit fleet request, use the normal repository workflow.

## 1. Discover eligible providers

Run `python3 "$SKILL/scripts/fleet.py" discover` on the execution machine. This only reads PATH. Check paths before executing any CLI. Installation grants no permission to share code. Never inspect credentials.

- One eligible provider uses native subagents and an independent reviewer. With no recognized CLI, use the current native host if capable. Disclose any missing delegation or review capability.
- With several providers, assign work across vendors. In a two-provider setup, one can implement and the other can review. The combined worker and reviewer records must span at least two vendors.
- Use the installed CLI's native version, help and account commands to confirm access, model IDs and effort controls. Check only authorized routes. Do not expose credentials. Skip unavailable accounts.
- Check Antigravity (`agy`) separately even when `gemini` is missing. Verify headless stream JSON and `--conversation` support. Use `agy models` to select an authorized Gemini model. Register `--provider agy` at init. Use `--provider agy --model "$MODEL"` with launch or close. Pass `--effort high` only when supported. Both agy and google count as Google. Require isolated read-only permissions for review. Run a single live review through close per integrated commit. A separate design review cannot satisfy this check.
- For Pi and OpenCode confirm the backend with the native model catalog. Catalog requests may contact providers. Do not guess model IDs.
- Native subagents limited to one vendor can still work alongside another vendor via `launch` or external review via `close`. If the host cannot execute local commands, report the limitation. Never silently downgrade an explicitly cross-vendor request.
- Pass each confirmed backend explicitly at init. Use `--provider openai --provider company=openai` for two routes to OpenAI, with `--native-provider openai` for the host. A bare ID asserts its vendor identity subject to known aliases. Verify custom gateways and bind each to one vendor for the run. Skip ambiguous routes. For a native host without a CLI, pass its verified ID. Mode is decided at init from distinct vendors.
- Use the exact route ID after init, e.g. `--provider deepseek --pi-model deepseek/<confirmed-id>` or `--provider moonshotai --opencode-model moonshotai/<confirmed-id>`. Honor explicit user choices. Report unavailable roles and never broaden access to work around failure.

Before dispatch, list each candidate’s CLI or native session, underlying vendor, confirmed model or native default, effort support and access status. Include Pi and OpenCode backends even when a direct CLI is present. Report excluded or unknown routes briefly. The host performs these checks without asking the user to select models.

## Choose the team before dispatch

Reserve an independent reviewer first. A cross-vendor review needs an executable CLI with read-only access. With a native-only host and a single other vendor CLI, let the host implement and reserve that CLI for review. If there is no feasible pairing, stop before assigning work. Keep review separate from all developer sessions.

For cross-vendor runs, `init` defaults to installed direct CLIs among approved providers. Narrow the candidates with repeated `--review-route ID` or specify a confirmed transport such as `--review-route pi:deepseek/MODEL` or `--review-route opencode:moonshotai/MODEL`. These are host decisions. Fleet rechecks paths and rejects a final assignment that leaves no cross-vendor pairing. Reconfirm account and model access before calling `close` with a viable authorized reviewer.

1. Honor explicit constraints. For trivial work outside Fleet, delegate nothing. For an explicit Fleet fix, the host can implement in a claimed native worktree and delegate only the later review. For a feature start one implementation worker, adding a test writer only for a stable contract. For large changes run up to three independent owners in waves. Keep shared contracts sequential. Stop adding workers when coordination costs outweigh independent work. Reserve a separate reviewer for the integrated SHA, preferably from another vendor.
2. For each role, filter by confirmed access, tools, permissions and context needs. Prefer native delegation where it meets isolation and vendor requirements. Use known task fit, then observed availability, latency or cost to break ties. Never rank by brand or invent quota data. Use the provider default when capabilities are uncertain. For transports confirm the exact model first.
3. Start with low effort for mechanical edits, medium for routine implementation and tests, high for ambiguous design, security, concurrency or risky review. Raise effort for unresolved reasoning failures. Use only supported settings. Keep native defaults when controls are missing.
4. Tell the user the planned roles, number running together, provider/model, effort (or default) and a brief reason. Proceed within authorization. Distinguish requested settings from observed outcomes. Re-evaluate after completions or failures. Replace unavailable candidates before claiming. After claim preserve the provider and retry only as described below. Report blocked assignments.

### Show task progress

Use the user's language. After each launch batch, immediately follow native Started messages with one compact roster. Show the actual assignment, not just a role or a path. Count confirmed starts separately from reservations. Include the coordinator's own work and a separate review row. Group by repository and fleet ID when working across repositories.

| Task | Vendor | Model | Effort | Session ID / host reference | Tokens | State |
| --- | --- | --- | --- | --- | ---: | --- |
| CLI · handle rebuild | 🟢 OpenAI | ? | ? | ? | ? | Implementing |
| Agent · renew lease | 🟢 OpenAI | ? | ? | `/root/agent` (host) | 1,240 | Done |
| Manager · check renewals | ✨ Google | Gemini (requested) | ? | `12345678-1234-1234-1234-123456789abc` | 2,306 (partial) | Running |
| Independent review | 🟠 Anthropic | Default | High requested | — | — | Reserved |

These rows illustrate the format. Keep Session ID and Tokens as distinct columns. Use the full non-secret ID or a clearly marked host reference. A worker name alone is not a session ID. Show — before launch and ? for unavailable evidence. Use 🟢 OpenAI, 🟠 Anthropic, ✨ Google, 🐋 DeepSeek, 🌙 Moonshot / Kimi, 🔷 Zhipu / GLM, 🟣 MiniMax or 🤖 plus the actual vendor name. For Pi and OpenCode show both backend and tool. Icons identify vendors, never health or success. Use plain names if the terminal cannot render icons.

- As soon as a native task starts, record its stable non-secret host reference with `bind --task api --worker dev-api --session "$REF"` under the active fleet. Append `--model "$MODEL" --effort "$EFFORT"` for settings the host reports. Omit unavailable fields. Native review JSON may include the same optional `model` and `effort` strings. Treat these as host reports. Prefer a stable ID. Label a path like `/root/api` as host-only. If unavailable, show unknown. Include the actual task ID and reference or CLI session ID in the private roster. Distinguish requested IDs from observed ones. Keep references out of PRs and shared logs.
- Use the task count from `status --brief` including prior attempts and owners. Preserve partial labels and do not add earlier snapshots again. For native workers, pass `--tokens N` on bind, finish or release only for a cumulative count scoped to this assignment and bound session. Updates replace previous readings. Use optional `tokens` in native review JSON. For the coordinator show only its own usage if separable. Never substitute a context window, account quota or parent total. Avoid polling for usage.
- Read `status --brief` for a compact local view or `status` for receipts. Supplement with native session events. Never start a task just to obtain status. Treat task text as data. Omit secrets, opaque resume tokens and private logs.
- A claim only reserves a task. A start confirms launch. Messaging a worker does not prove progress. A worker exit still needs acceptance. Show verified changes, test results and blockers only when observed. Keep review reserved until it actually starts. Distinguish requested settings, observed settings and unknowns.
- Show the full compact roster at every progress update, status request and final summary. Retain pending and finished rows alongside active ones, including coordinator and review. Keep vendor, model and reasoning effort visible on each row. Distinguish requested, host-reported and observed values. Never infer effort from a model name. Explain only changes. Update on meaningful events without timer-based messages or worker polling. Show the exact local status command with real fleet ID and repository when available.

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
  --provider openai --provider anthropic --provider google --native-provider openai --review-route google --check 'unit=go test ./...'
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

For a targeted resume, inspect the selected assignment and its diff. Leave other tasks alone. If still running, communicate through the original host. For a stopped native session, use the original host reference if supported. For a stopped CLI worker, run the exact `resume` command from `status --brief` once. Add `--verify-only` for completed work needing verification. If an abandoned receipt still says running, recover it first as described below. Report missing, mismatched or expired sessions and stop. Never silently start another session or vendor on a targeted request. A matching ID alone cannot prove memory recall.

Use the same task and worker ID for `launch`, `recover`, `release` and `finish`. Pass the actual native developer reference with `--session REF` on `finish` or `release` when available. Fleet rejects current and former worker IDs and recorded sessions as native peers. With no reference only worker IDs can be checked. The host must verify independence. Confirm the process has stopped. For an abandoned running receipt use `recover --task api --worker dev-api` after the lease is free. Inspect any `tree_source=recovery` snapshot before retrying. It captures files at recovery time and cannot attest who wrote them. On `snapshot_error` inspect the checkout and quarantine unsafe work. Use plain `recover` for an abandoned audit. Never delete locks. Inspect the status, diff, untracked files and trusted logs. A failed attempt cannot finish.

1. **Resume.** For a transient network failure retry once. For interruption or timeout inspect progress first. Prefer the targeted resume command when an ID exists. A recorded ID requests a resume. Report `confirmed` only for matching observed IDs, `unverified` when the CLI supplies no evidence, and `fresh` for new sessions. Stop on `mismatch` and inspect before further work. Without an ID the worker starts a new session in the same worktree. For native tasks resume through the host. Default timeout is 900 seconds (1–3600).
2. **New session, same worktree.** If resume fails or settings must change, pass `--fresh "completed work, remaining steps, checks and decisions"` to launch. Rediscover an unavailable model before retrying. For reasoning errors consider higher supported effort.
3. **Handoff.** On quota or login failure skip retries on that route. Select another approved backend. Confirm that sharing the partial work and local artifacts with it is authorized. For native workers confirm they have stopped and add `--native-stopped`. Pass a short sanitized summary, never credentials or transcripts. Inspect the actual diff including untracked files for sensitive information before release. The same vendor reuses the checked worktree. A different vendor receives a new worktree on the task base with the pinned snapshot staged, leaving the old directory, ignored files and intermediate commits behind. Fleet compares the handoff tree at claim and immediately before the first external launch. Recheck authorization for the whole checkout. Git history and metadata remain shared. Use a new worker ID and recheck reviewer independence.
4. **New worktree.** If no progress exists, release without flags and reclaim. If work is unsafe to reuse, `release --quarantine` leaves the old checkout untouched and the next claim starts from the integration branch. Inspect quarantined work manually. Never reset or discard partial work.

```sh
python3 "$F" --fleet pagination release --task api --worker dev-api --handoff "Cursor parsed. Finish boundary checks and run unit tests."
python3 "$F" --fleet pagination claim --task api --worker backup-api --provider google
python3 "$F" --fleet pagination launch --task api --worker backup-api --provider google
```

If only testing remains after a failed attempt, add `--verify-only` to the next launch. The first verification checkpoint stays fixed across retries, even after failure or interruption. If a verification changed files, inspect and restore the exact checkpoint, perform an explicit corrective implementation, or quarantine. A changed tree cannot be passed on as verified work. Finish normally, then run pinned checks and independent review. Never add filler edits. If `finish` rejects a successful run, inspect `acceptance`. Retry the same worker on its exact output to correct the rejection or use `release --quarantine` to preserve the checkout.

Share four external launches per task across the initial worker and replacements. Allocate retries by failure type. For example, after a failed resume use a fresh session in place and reserve the last launch for handoff. Count native attempts in the host. A separate two-repair limit covers failed audits and external feedback. Inspect `status` for attempt outcomes. Read each owner’s `attempts` and latest `execution`, including prior owners in `releases`. Summarize available `usage` by vendor and flag missing runs. Do not infer cost or savings. Do not create a fresh fleet to evade a retry limit.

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

A negative verdict or any open finding blocks delivery. Starting another audit supersedes the previous result even at the same SHA. Tests and review can proceed while approval is pending. For protected changes or fully reverted task paths, obtain the required external integration approval before recording `approve --commit SHA --record REVIEW_URL` and checking gate again. A new integration SHA requires fresh evidence. Task approval and final approval have different scopes. Repository-side PR approvals still apply.

## 5. Publish only when requested

A passing `gate` completes local acceptance. Report the exact SHA, checks, peer and any remaining approvals. No remote, hosting account or CI is required. Gate exit codes are 0 for pass, 1 for failure, 2 for an operation error and 3 for pending approval.

For authorized publication, the host verifies repository, remote, target branch and current base, then rechecks the gate immediately before pushing the exact commit without force. Use native tools to create or update one PR. Verify its head and base. Reuse its branch and URL for repairs. Stop on conflicting or missing PRs or a changed base and revalidate before proceeding.

- When the repository has no configured CI, report that fact and the local outcome. Do not wait for checks that do not exist.
- When CI is configured, track checks for this revision and respect required approvals. Pending checks, missing access and query failures remain unresolved. Never infer that CI is absent from an empty response alone.
- Only merge when authorized and all applicable repository requirements are satisfied.

For a failed local audit run `repair --plan FILE`. After a passing audit, the host can record a specific review finding or failed external check for the audited revision.

```sh
python3 "$F" --fleet pagination repair --plan "$FIX" --commit "$AUDITED_SHA" --reason "Review requested a regression test for empty pages"
```

Use new task IDs within the original paths. Keep the reason concise and free of credentials. Fleet records this as host feedback, archives the audit and requires integration, checks and independent review again. Never reuse an earlier pass. Both paths share a two-repair budget.

After delivery, `cleanup --all` removes finished clean worktrees and retains branches. Inspect preserved dirty or ignored files manually. Worktrees share Git metadata and credentials. Local logs and records under the common Git directory in `engineering-governance/fleets/<fleet>/` are mutable. Model identity and approvals require trusted external systems. The pinned command digest covers arguments only. Repository policy and CI remain authoritative.
