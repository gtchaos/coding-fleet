# RFC 0007 — Temporary checkout cleanup

**Draft for separate review** · [RFC index](README.md) · [Terms](../glossary.md#proposed-term-in-rfc-0007)

This proposal covers reclaiming temporary Git worktrees after an assignment. [RFC 0006](0006-workspaces.md) can ship independently. Accepting workspace ownership enables no cleanup, scheduled scan or deletion. Preserve the existing explicit task command and its user-only discard behavior.

## Preview

Open **Cleanup** in `/workspace` to see what Fleet can reclaim and why it keeps other checkouts.

```text
Storefront / Checkout                   Preview only        Last scan 10:00
  Workspace     checkout                Keep                User checkout
  Worker        fix-login / attempt 2   Ready               Integrated · idle 2h
  Bot           update-deps             Keep                Shell still running
```

**Preview** is read-only. Show the exact path, owner, last activity, applicable rule and all blockers in details. **Remove selected** takes a fresh decision on each selected target. Report removed, kept and unresolved outcomes separately. Never turn a preview into a saved list of paths to delete.

## Ownership and defaults

A temporary checkout is a linked Git worktree Fleet allocated for one assignment. Record its ID, creator kind (worker, automation or Bot), owning assignment and attempt, source workspace root, physical checkout evidence, base and creation time at allocation. Record the final expected tip at completion. Saving a checkout as a workspace permanently excludes it from cleanup. Reuse the Run's assignment records where they already own these facts. An automation or Bot working in an existing directory gains no cleanup rights over it.

| Target | Default treatment |
| --- | --- |
| User workspace, imported directory, main checkout or plain folder | Keep. Offer **Hide** for navigation. Never remove its files through this feature. |
| Completed worker or automation checkout | Eligible after integration and one quiet hour, subject to every check below. |
| Bot checkout | Apply the same checks after integration. Surface seven days of inactivity for review even if integration is unknown. |
| Retained attempt, fork, integration checkout, shared checkout or incomplete ownership record | Keep. Explain the owner or missing evidence. |

Start with **Preview only**. The local owner can enable **Automatic cleanup** per profile and choose eligible creator kinds. Projects may inherit, disable or narrow the profile rule. Pinning a workspace protects every assignment checkout it owns. User-created multi-repository worktrees and shared folders always stay. Record the effective policy revision and the workspace and source grouping revisions at allocation. A change to either invalidates automatic removal for those existing checkouts. This prevents a move from a protected Project to **No project** from enabling deletion. The owner can still remove ready checkouts manually. Manual selection bypasses only scheduling and automatic opt-in.

Measure quiet time from the latest of allocation, completed integration and meaningful use, including the last session release. Record lifecycle events, never output bytes, polling or previews. Unknown timing or a clock reversal defers removal. An optional **Inactive for 30 days** view helps find work to revisit. Age alone never authorizes deletion.

## One decision for preview and execution

Follow the pattern of Orca's [shared evaluator](https://github.com/stablyai/orca/blob/143a9b28/src/shared/workspace-cleanup/workspace-cleanup-evaluation.ts#L182-L232) and [final rechecks](https://github.com/stablyai/orca/blob/143a9b28/src/main/workspaces/cleanup/workspace-cleanup-checked-deletion.ts#L180-L229) as references. Put evidence collection, a pure decision function and single-target removal in `src/runtime/workspaces/cleanup`. Share the integration and cleanliness checks with [task cleanup](../../src/runtime/orchestration/workers.ts). Extract the single-checkout operation before reuse. Calling the whole task command can also remove retained worktrees.

1. Verify the exact checkout, Git identities, assignment and tip. Require a finished assignment. Check that the recorded tip is reachable from the accepted integration ref for that source. For squash or rebase require delivery evidence linking that exact tip to a landed commit reachable there. A branch name, closed PR or agent report is insufficient.
2. Keep dirty, untracked or ignored files, including `.env`. Keep locked worktrees and targets with commits outside the integration proof, nested workspaces, pending reviews, unsaved edits or required removal hooks. Never skip a required hook or run repository scripts unattended. Missing or contradictory evidence means **Keep**.
3. Check outstanding claims, launches, queued work, active Jobs, automation targets, pending decisions and Daemon inventory for that physical target. Orca can classify an [idle shell at a prompt](https://github.com/stablyai/orca/blob/143a9b28/src/main/workspaces/cleanup/workspace-cleanup-terminal-activity.ts#L47-L62) as inactive. Fleet keeps **every live PTY**, even after detach, revocation or screen eviction. An unreachable owner blocks removal. Cleanup never stops a child to make a target eligible.

## Execution and recovery

Acquire exclusive admission for the exact target across Runtime instances. First saves, task cleanup, assignment launches and terminal creation must participate, including pending Daemon launches on the database-free shell path. Use a Host-local lock keyed by physical identity for that path. If any caller cannot participate, keep the checkout. Serialize restore, policy changes and regrouping with removal. Recheck identity, policy, catalog generation and all blockers under exclusion immediately before removal. A preview expires when the target or its evidence changes. Keep Git and Daemon calls outside SQLite write transactions.

Record a unique action ID, target evidence and pending outcome before the external effect. A pending receipt blocks competing actions until reconciliation. Use only non-forced `git worktree remove` on that verified checkout. Never pass `--retained`, recursively delete a directory or delete a branch.

Fleet admission cannot exclude outside editors. Limit automatic cleanup to private Fleet-managed locations. Recheck ignored files explicitly because Git can remove them even without force. Defer removal on evidence of outside use or weak path identity. Document the remaining race with uncoordinated writes in the local opt-in. Preserve the originating workspace, history, audit and delivery evidence. Record the result and mark just that checkout removed.

After interruption, reconcile the pending receipt against Git registration and physical identity. A reused path or uncertain outcome needs local inspection. Never replay a removal by path. Restore invalidates pending actions and automatic cleanup authority. Require a fresh local opt-in and new evidence. Keep restored checkout records available for inspection only.

## Scheduling

Use the existing [Jobs scheduler](../../src/runtime/jobs/scheduler.ts) for [paced scans](https://github.com/stablyai/orca/blob/143a9b28/src/main/workspaces/cleanup/workspace-cleanup-run-schedule.ts#L6-L34). While enabled, delay the first scheduled scan after startup, scan at most hourly in bounded batches and continue from a saved cursor. **Run now** uses the same policy and single active scan. Show last result and next scheduled scan. Never start a separate service, keep a Host awake or replay missed intervals. Store policy, checkout evidence and receipts in relational tables under [RFC 0006 §7](0006-workspaces.md#7-store-and-recovery). Keep reports free of terminal content and secrets.

## Delivery and acceptance

Deliver each step separately. Use a numbered Store upgrade for new tables. Do not enable deletion until single-target admission covers all writers and terminal launches.

| Step | Deliverable | Exit criteria |
| --- | --- | --- |
| P0 | Cleanup preview | Use real worktrees and a controlled clock. Cover every target class, pins, ignored secrets, squash with and without proof, idle thresholds and unavailable owners. Prove preview makes no changes. |
| P1 | Single-checkout removal | Race preview with an edit, path reuse, new claim, restore and shell launch before first save. Reattach a detached idle shell from another Device. Interrupt removal on both sides of the Git call. Verify sibling checkouts, branches, history and evidence survive. |
| P2 | Scheduled cleanup | Verify opt-in, project restrictions, regrouping, disable during a scan, concurrent Jobs, bounded restart, manual run and restored snapshots. Show a clean eligible checkout is actually reclaimed. Prove stale or missing authority cannot remove anything. |
