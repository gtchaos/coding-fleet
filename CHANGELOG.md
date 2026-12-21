# Fleet changelog

## v0.1.0 — Early Preview (2026-12-21)

First public preview of Fleet. Start with a development request and let your coding agent coordinate implementation, tests and independent review. Engineering Governance supplies the rules for accepting the result.

### Included

- Install once across repositories for detected Codex, Claude Code, Gemini CLI, Pi and OpenCode hosts. Start with `$fleet` in Codex or `/fleet` in Claude Code.
- Let the host choose workers, models and reasoning effort within your authorization. Use native subagents with one provider or isolated Git worktrees for cross-provider tasks.
- Resume interrupted work in the original session when possible. If a worker becomes unavailable, hand off scoped changes without forwarding the conversation.
- Tie checks and independent review to the same commit. Recheck repairs on the same pull request. The host tracks CI and outstanding approvals.

### Preview limits

- CLI discovery does not establish account access. Session recovery and model reporting vary by CLI version. A matching session ID alone cannot prove recall.
- Worktrees share the host and Git metadata. Authorize providers before sharing code. Fleet does not merge or deploy.
- Automated tests use simulated CLIs. The [optional live tests](README.md#optional-live-smoke-test) require authorized accounts and may consume quota.

### Install or upgrade

Follow the [installation guide](README.md#install) to pin this version. The one-line installer tracks `main`. Finish any earlier runs before updating and use a new fleet ID for state version 7. Existing branches and worktrees stay on disk.
