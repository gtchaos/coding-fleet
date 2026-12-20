# Execution isolation

Use concurrency only for work that can make independent progress. For an explicitly requested multi-agent fleet, use the optional [fleet workflow](fleet.md) to validate the DAG, allocate worktrees, and track task state. First identify task dependencies, shared APIs, migrations, lockfiles, generated files, and deployment resources.

- Record the approved base commit, task scope, branch, and owned paths for each task. Coordinate overlapping changes sequentially or through explicit contract agreement.
- Inspect `git status --short` and `git worktree list`. When authorized, create a uniquely named branch and a sibling worktree from the approved base, e.g. `git worktree add -b task/example ../repo-example <base>`. Do not reuse an occupied path or branch.
- Never copy private files or credentials between worktrees without authorization. Worktrees still share Git metadata and may share build services, package caches, databases, credentials, ports, and remote infrastructure. Arrange distinct resources or serialize those operations.
- Make coherent commits; use PRs and ordinary integration mechanisms, never auto-resolve conflicting shared contracts blindly. Revalidate the integrated result and required checks; passing isolated tests is not enough.
- Keep pending edits and branches. Remove only finished clean worktrees with authorization using ordinary Git commands, never force-remove another agent's work.
- If independent reviewers or agents are unavailable, continue sequentially and disclose the limitation.
