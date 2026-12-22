# Review checklist

Review only relevant items. Escalate substantive issues; do not turn stylistic preferences into blockers.

- Acceptance: actual behavior matches user intent and scope; no silent fallback or omitted edge case.
- Correctness: expected and unexpected paths, state, concurrency, cancellation, error handling.
- Minimalism: reuse exists where appropriate; no unused code, speculative abstractions, unnecessary dependency, or unrelated churn.
- Security: authorization, validation, sensitive data, injection, privilege, and output safety remain intact.
- Compatibility: API, configuration, migrations, cross-version callers, and UI accessibility remain supported, or migration is explicit.
- Testing: changed behavior has relevant evidence; failures are not concealed; no weakened checks.
- Delivery: isolated changes, correct branch, reviewed new/deleted files; appropriate approvals and integration checks.
- Report: what changed, what passed/failed/not run, residual risk, and the exact next decision if blocked.
