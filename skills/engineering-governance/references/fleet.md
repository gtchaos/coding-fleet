# Native and cross-provider fleets

The host plans, picks models, schedules workers, handles retries and obtains independent review. Use this optional workflow for isolated task contracts and reproducible acceptance. Ordinary native delegation can use the repository's normal verification process.

## 1. Discover and define scope

Run `python3 "$SKILL/scripts/fleet.py" discover` on the user's execution machine. This reads PATH only. Verify executable locations, configured backends, actual access and the user's authorization before transmitting code. Check repository hooks and MCP settings. Use a least-privilege environment. Never bypass a CLI approval or sandbox.

- One authorized provider uses native subagents, including a distinct reviewer. With no recognized CLI, use the current host if it supports delegation. Otherwise disclose the limitation.
- Multiple authorized providers use cross-provider mode. The host picks roles and effort. Start independent workers concurrently using host tools. Use the current host's native delegation for its own provider and the external launch command below for others. With only one development task, use another provider for review.
- OpenCode can serve different providers. Inspect its configured provider names without exposing secrets. For an authorized DeepSeek connection, confirm a model with `opencode models deepseek` before using `--opencode-model deepseek/<model>`. Catalog lookup may contact the provider. A standalone `deepseek` executable is a discovery hint only. Check its own interface before invoking it directly.
- The host repeats `--provider` at init for the verified set when it differs from detection, including authorization limits, custom providers or backend aliases. Use one canonical vendor ID per backend. If a required vendor is unavailable, report it. Never silently downgrade an active cross-provider fleet.

Write a plan outside the checkout. Use literal repository-relative paths. Give tasks sharing paths, contracts or resources an explicit dependency order. The checker rejects conflicts and cycles. Resource labels coordinate only the declared tasks in this fleet.

```json
{
  "version": 1,
  "fleet": "pagination",
  "tasks": [
    {"id":"api","goal":"Fix cursor handling with a regression test",
     "paths":["internal/api"],"contracts":["resource:db"],"checks":["api-tests"]},
    {"id":"docs","goal":"Document the agreed cursor semantics","paths":["docs"]}
  ],
  "integration_checks":["unit"]
}
```

If documentation depends on the implementation, add `"depends_on":["api"]` to the docs task. Keep model choices and executable commands out of plans.

## 2. Claim and hand off

Use a fresh fleet ID, a trusted base SHA and a dedicated integration branch. Pin at least one real command from trusted instructions or CI, including every required check. This example assumes authorized Codex, Claude Code and Gemini CLIs. In this Go example, set `SKILL`, `BASE` and `PLAN` first.

```sh
F="$SKILL/scripts/fleet.py"
git branch integration/pagination "$BASE"
python3 "$F" --fleet pagination init --plan "$PLAN" --base "$BASE" --integration-ref integration/pagination --check 'unit=go test ./...'
python3 "$F" --fleet pagination status
python3 "$F" --fleet pagination claim --task api --worker dev-api --provider openai
python3 "$F" --fleet pagination claim --task docs --worker dev-docs --provider anthropic
```

The host chooses each ready task. A claim reserves its branch and worktree without launching a worker. Use stable, distinct worker IDs made of lowercase letters, digits and hyphens. Delegate the returned scope, branch and worktree to that worker. Require local commits and check evidence. Keep the assigned worker identity stable across retries. Resume from `status` and the host's session records. Inspect existing paths and branches after interruption. Never overwrite them.

### Start workers

In native mode omit `--provider` at claim and delegate directly. In cross-provider mode, for example from Gemini, start these two commands in parallel using the host's process tools. Wait for both. Use absolute trusted CLI paths on PATH.

```sh
python3 "$F" --fleet pagination launch --task api --provider openai
python3 "$F" --fleet pagination launch --task docs --provider anthropic
```

Each launch replaces its process with the local CLI, passes the task as one prompt and inherits the configured account. There is no shell expansion or automatic retry. The host supervises the process group, enforces a deadline and checks its exit status and output. Inspect partial work after failure. Do not relaunch over edits. Review and commit any uncommitted worker output locally before finish. Keep the same provider and worker IDs throughout the claim.

## 3. Accept task commits

Inspect diffs. For declared checks, supply task assertions such as `{"api-tests":"go test ./internal/api passed at <sha>"}` in the evidence file.

```sh
python3 "$F" --fleet pagination finish --task api --evidence "$EVIDENCE"
python3 "$F" --fleet pagination finish --task docs
```

Finish checks the branch, base ancestry, worktree cleanliness, index visibility, scope and diff. Hold protected changes for external owner review. Only after approval, record it with `approve --task ID --commit SHA --record REVIEW_URL`. Never self-approve. This receipt allows downstream claims after integration and leaves the final protected-change gate in place.

The host integrates accepted commits using authorized Git operations that preserve ancestry. Resolve conflicts deliberately. Check `status` for remaining blockers.

## 4. Review and verify the same commit

Ask a separate reviewer to compare the integration SHA against the trusted base, check task goals, risks and test coverage, and report every open finding. Save their actual response outside the checkout. Example schema follows.

```json
{
  "commit":"<full integration SHA>",
  "reviewer":"peer-1",
  "provider":"google",
  "verdict":"pass",
  "findings":[],
  "coverage":"The cursor regression covers an empty page and the final page."
}
```

Use native review if the peer is available in the host. Otherwise invoke its verified CLI in a read-only environment at the integrated SHA, for example `gemini -p "$REVIEW_PROMPT"`. Include the base, full SHA, acceptance criteria and response schema. Capture the actual response and verify the exit status. In cross-provider mode the combined worker and reviewer records must span at least two authorized providers. Local labels cannot authenticate the remote model.

Use `fail` for a negative verdict and list findings as strings. Never invent a reviewer. Missing review, a developer's own ID, a different commit or open findings cannot produce a pass.

```sh
python3 "$F" --fleet pagination close --review "$REVIEW" --check 'unit=go test ./...'
python3 "$F" --fleet pagination gate
```

Closure repeats the pinned argument lists without shell expansion. It measures exits in a detached worktree, retains local logs and checks the integration ref again. Per-check timeout defaults to 900 seconds. The gate rejects stale audits, missing task ancestry, scope violations and empty changes. Protected changes and fully reverted task paths require owner review. Tests must cover semantic reversals within a file. Exit 1 blocks delivery, 2 signals an operation error and 3 requires review.

After a failed audit, use `repair --plan FILE` with fresh task IDs inside the original scopes. After at most two repairs, escalate unresolved findings. Repeat review and checks for every new commit. After delivery, use `cleanup --all` for finished clean worktrees. Branches are retained.

Local state lives under the Git common directory in `engineering-governance/fleets/<fleet>/`. Keep secrets out of records and logs. Worker identities and reviews are local assertions. Worktrees share metadata and credentials. Run candidate code in an isolated environment. Command fingerprints cover arguments only. Trusted CI and repository approvals remain authoritative.
