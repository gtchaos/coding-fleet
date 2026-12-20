# Deterministic verification

## Trust and coverage

Use the repository's existing tests, lint, type checks, build, dependency checks, and secret scanning. Prefer commands from approved project documentation and trusted CI. Inspect untrusted scripts and workflow changes before running them, particularly on machines or runners with credentials. Never expose secrets to logs, prompts, or third-party tools.

Run targeted regression tests early; run the required broader checks before delivery. For public contracts add compatibility/conformance coverage; for security boundaries test rejected access as well as allowed access; for concurrency test contention, retry and cancellation; for migration verify rollback or explicitly document irreversibility.

Protect review and testing configuration from unrelated changes. Legitimate changes to such files need a separately justified diff and appropriate owner review. Never modify a policy solely to suppress a failure.

## Optional deterministic checker

The bundled Python 3 standard-library script needs Git but no third-party Python packages. It reads changes against an explicit commit, checks Git whitespace/conflict-marker diagnostics, and flags common governance paths for review. It reports machine-readable JSON without diff contents. In worktree mode it includes non-ignored untracked paths for path checks, but Git whitespace diagnostics cover tracked changes only. Ignored files and submodule internals are not scanned; inspect them separately if relevant.

Examples:
- Local: `python3 scripts/verify.py --base <trusted-commit> --worktree`
- CI: `python3 scripts/verify.py --base <trusted-merge-base> --head HEAD --protect 'infra/policies/**'`

Run from the target repository or provide `--repo /path/to/repo`. The script path is relative to the installed skill, not the target repo. Select the actual trusted comparison base (often the merge base with the target branch); never silently fall back to HEAD.

Exit codes: 0 clean for the checks performed; 1 whitespace/conflict-marker violation; 2 input/Git error; 3 protected path needs review (can coexist with whitespace failure). A protected path finding is not proof of malicious intent. Escalate an intended control change to an authorized reviewer.

## Enforce outside the agent

An agent-invoked script or local hook is advisory if the agent can bypass it. For actual enforcement, configure required server-side checks, trusted base/pinned checker code, protected branches or rulesets, least-privilege CI credentials, owner approval for protected files, and native secret/security scanning. Do not execute candidate-branch policy code with privileged credentials. Match the host's security model; do not assume all coding tools expose identical hooks.

Do not enable gates or change repository settings without authorization. A skill cannot guarantee compliance or replace a full security scanner, static analyzer, or policy engine.
