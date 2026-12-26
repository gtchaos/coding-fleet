# Coding Fleet contributor guide

Coding Fleet is a terminal workspace for native coding agents. Treat Fleet as a local agent gateway that connects sessions, coordinates work and verifies delivery. Keep the common path simple enough for someone who only knows `fleet`.

## Product and architecture principles

- **TUI First.** Design everyday workflows around conversation, slash commands and discoverable shortcuts in `src/tui`. A simple question should get one direct reply. Keep routine receipts quiet, show progress separately and surface decisions, failures and uncertain delivery. Reuse the existing Run for history and recovery even when no team is needed.
- **CLI Internal.** Treat subcommands primarily as a protocol for agents, automation, diagnostics and recovery. Prefer exposing an existing runtime action in the TUI over adding a parallel user workflow. Preserve existing commands, flags, exit codes and machine-readable output. Any deprecation needs an explicit migration plan.
- **Native Agent First.** Let the selected agent own reasoning, tool selection and execution, context management and model retries. Keep adapters in `src/agents` focused on process and session control, protocol translation, permission requests and usage events.
- **Runtime Independent.** Keep rendering and input in the TUI. Put turn ownership, message delivery, wake-ups, recovery and state transitions in `src/orchestration` and `src/store`. Share lifecycle rules across live and background execution while keeping transport differences explicit. Closing the dashboard must preserve active work. Interrupting it is a separate user action.

## Where a change belongs

| Owner | Responsibility |
| --- | --- |
| TUI (`src/tui`) | Translate keystrokes and slash commands into actions. Render snapshots and events. Keep drafts, selection and scrolling local. |
| CLI (`bin/fleet.ts`, `src/cli`) | Parse flags, validate command syntax and format text, JSON and exit codes for callers. |
| Shared runtime (`src/orchestration`, `src/store`) | Own business validation, state transitions, persistence, retries, wake-up policy and message delivery. |
| Governance (`src/governance`, `src/orchestration/delivery.ts`) | Enforce authorization and evidence requirements regardless of entry point. |

For a new action, find the existing runtime operation first. Put any missing business rule there once. Give each entry point only the input and output it needs. Avoid parsing another interface's display text or adding a second implementation for a shortcut.

For example, `resolveGate` decides whether a committed decision needs a wake-up. The caller supplies how to reach the leader. Likewise, live and background execution share `beginLeaderTurn` and `finishLeaderTurn`. Keep transport-specific session startup and streaming outside those functions. Test the rule once and check each entry point's wiring.

## Engineering safeguards

Keep delivery checks in `src/governance` and `src/orchestration/delivery.ts`. Verify the exact commit, audit evidence and publication authorization on every Fleet publication path. A successful agent response or a UI confirmation alone cannot establish that checks passed.

Prefer deleting duplicate logic and reusing existing modules before adding abstractions or dependencies. Consult [Orca](https://github.com/stablyai/orca) for interaction and runtime design and adapt useful patterns to the terminal.

## Verification

Run `npm run typecheck` and relevant `node --test tests/<name>.test.ts` tests for code changes. For lifecycle changes, cover live and background turns, dashboard disconnect, interruption and recovery. For TUI changes, check keyboard behavior in a pseudo-terminal and report skipped tests. Use the offline fixtures by default. See [Development](README.md#development) for the full suite and optional paid smoke tests.
