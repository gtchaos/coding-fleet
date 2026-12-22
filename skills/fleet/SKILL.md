---
name: fleet
description: Start a governed coding fleet for implementation, testing, independent review and optional PR delivery.
---

# Fleet

Use the engineering-governance skill installed alongside this skill. Read ../engineering-governance/SKILL.md and follow its fleet workflow. The host plans the work and selects models. Discover local CLIs, confirm authorized vendors and reserve a viable independent reviewer before dispatch. With multiple eligible vendors, use at least two across development and independent review. Even if native subagents only support one vendor, run the other vendor through the workflow's external CLI adapter. If execution is unavailable, explain the blocker before changing scope. Never report a native-only run as cross-vendor.

Immediately after each dispatch batch, show the user a short task roster in their language. Check `agy` even if Gemini CLI is absent. Bind native references with known host model and effort at startup. Repeat the full roster at every progress update and in the final summary, retaining completed tasks. Keep separate Task, Vendor, Model, Effort, Session ID / host reference, Tokens and State columns for every role. Use reported per-task counts only. Mark partial coverage and unknowns. Show private session IDs when available. For targeted resume, continue only that assignment once and stop if the original session is unavailable. Map every actual session label to its concrete assignment, repository, vendor icon and name, model, effort and last confirmed state. Include your own work and reserved review separately. Show the user the actual `fleet -f NAME` command for each repository. Follow the fleet workflow's progress rules even when the host prints Started. Answer status requests without launching more work.

Stop at a passing local gate unless publication is requested. The host owns PRs, repository approvals and CI where configured.
