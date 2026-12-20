# Governance for native fleets

The host plans, picks models, schedules workers, handles retries and obtains independent review. Use this optional workflow for isolated task contracts and reproducible acceptance. Ordinary native delegation can use the repository's normal verification process.

## 1. Define scope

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

Use a fresh fleet ID, a trusted base SHA and a dedicated integration branch. Pin at least one real command from trusted instructions or CI, including every required check. In this Go example, set `SKILL`, `BASE` and `PLAN` first.

```sh
F="$SKILL/scripts/fleet.py"
git branch integration/pagination "$BASE"
python3 "$F" --fleet pagination init --plan "$PLAN" --base "$BASE" --integration-ref integration/pagination --check 'unit=go test ./...'
python3 "$F" --fleet pagination status
python3 "$F" --fleet pagination claim --task api --worker dev-api
python3 "$F" --fleet pagination claim --task docs --worker dev-docs
```

The host chooses each ready task. A claim reserves its branch and worktree without launching a worker. Use stable, distinct worker IDs made of lowercase letters, digits and hyphens. Delegate the returned scope, branch and worktree to that worker. Require local commits and check evidence. Keep the assigned worker identity stable across retries. Resume from `status` and the host's session records. Inspect existing paths and branches after interruption. Never overwrite them.

## 3. Accept task commits

Inspect diffs. For declared checks, supply task assertions such as `{"api-tests":"go test ./internal/api passed at <sha>"}` in the evidence file.

```sh
python3 "$F" --fleet pagination finish --task api --evidence "$EVIDENCE"
python3 "$F" --fleet pagination finish --task docs
```

Finish checks the branch, base ancestry, worktree cleanliness, index visibility, scope and diff. Hold protected changes for external owner review. Only after approval, record it with `approve --task ID --commit SHA --record REVIEW_URL`. Never self-approve. This receipt allows downstream claims after integration and leaves the final protected-change gate in place.

The host integrates accepted commits using authorized Git operations that preserve ancestry. Resolve conflicts deliberately. Check `status` for remaining blockers.

## 4. Review and verify the same commit

Ask a separate native reviewer to compare the integration SHA against the trusted base, check task goals, risks and test coverage, and report every open finding. Save their actual response outside the checkout. Example schema follows.

```json
{
  "commit":"<full integration SHA>",
  "reviewer":"peer-1",
  "verdict":"pass",
  "findings":[],
  "coverage":"The cursor regression covers an empty page and the final page."
}
```

Use `fail` for a negative verdict and list findings as strings. Never invent a reviewer. Missing review, a developer's own ID, a different commit or open findings cannot produce a pass.

```sh
python3 "$F" --fleet pagination close --review "$REVIEW" --check 'unit=go test ./...'
python3 "$F" --fleet pagination gate
```

Closure repeats the pinned argument lists without shell expansion. It measures exits in a detached worktree, retains local logs and checks the integration ref again. Per-check timeout defaults to 900 seconds. The gate rejects stale audits, missing task ancestry, scope violations and empty changes. Protected changes and fully reverted task paths require owner review. Tests must cover semantic reversals within a file. Exit 1 blocks delivery, 2 signals an operation error and 3 requires review.

After a failed audit, use `repair --plan FILE` with fresh task IDs inside the original scopes. After at most two repairs, escalate unresolved findings. Repeat review and checks for every new commit. After delivery, use `cleanup --all` for finished clean worktrees. Branches are retained.

Local state lives under the Git common directory in `engineering-governance/fleets/<fleet>/`. Keep secrets out of records and logs. Worker identities and reviews are local assertions. Worktrees share metadata and credentials. Run candidate code in an isolated environment. Command fingerprints cover arguments only. Trusted CI and repository approvals remain authoritative.
