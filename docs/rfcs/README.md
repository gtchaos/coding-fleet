# Fleet RFCs

For current behavior, see the [Runtime guide](../design.md), [phone access](../remote.md) and [glossary](../glossary.md). An accepted decision guides implementation. Each stage has its own [release criteria](0001-fleet-bots.md#delivery-plan-and-exit-criteria).

## Reading order

| Document | Status | What it decides |
| --- | --- | --- |
| [0001 · Fleet Bots](0001-fleet-bots.md) | Product roadmap | How chat, governed work, Automation, Bots, Home and Rooms fit together. The core can ship independently of Bots. |
| [0002 · Conversations, Runs and coordinator ownership](0002-conversations.md) | Accepted architecture | A Conversation holds the exchange. Each governed objective gets a Run and a fresh leader. The chat agent routes requests. |
| [0003 · Conversation storage and recovery](0003-chat-schema.md) | B1 accepted | One SQLite database holds durable state. The live host keeps the reply in progress and the private attempt log keeps a bounded preview. |
| [0004 · Fleet Server](0004-fleet-server.md) | Accepted · [Implementation status](0004-fleet-server.md#implementation-status) | Direct access to paired Hosts, remote Conversations, Agent autonomy and independent PTY sessions. |
| [0005 · Fleet Mobile](0005-fleet-mobile.md) | Proposed · [Offline prototype](0005-mobile.html) | iPhone-first delivery, [offline walkthrough](0005-fleet-mobile.md#m0-walkthrough), app pairing, workspace switching and Device Bots. |

### Drafts for separate decisions

| Document | Scope |
| --- | --- |
| [0006 · Projects, workspaces and agent sessions](0006-workspaces.md) | Workspace roots, multi-repository Runs, fresh profile ownership and Device grant continuity through P4. |
| [0007 · Temporary checkout cleanup](0007-workspace-cleanup.md) | C0–C2 cover preview, single-checkout removal and optional scheduling. No automatic deletion follows from accepting RFC 0006. |

## Implementation status

Fleet Server and Web are on `main`. The single-Host phone check passed. [Web pairs with its own origin](../remote.md#use-more-than-one-host). The future native app will manage multiple Hosts, credentials and connections.

The [TUI composer](../../src/tui/dashboard/composer.ts) sends ordinary messages through the [Conversation client](../../src/runtime/rpc/conversation.ts). Use `/resume` to open saved Conversations and Runs, and `/new GOAL` for a separate Run. The [store](../../src/store/db/conversations.ts) and [host](../../src/runtime/conversations/conversation.ts) support multiple linked Runs, directed follow-ups, questions, results and recovery.

Use [`/work`](../guide.md) to start and follow linked Runs. In a blank chat, `/mode` selects Self or, for the Claude CLI in a committed Git repository, Workers. See [client coverage and limits](0002-conversations.md#client-cutover) and the [B1 workload](0003-chat-schema.md#schema-v7-workload).

[Manual](../guide.md#manual-automation) and [scheduled automation](../guide.md#scheduled-automation) queue a read-only turn or [start a Run](../guide.md#automate-work) in the current Workers chat or in a fresh chat per request. Owners can send a passive result card to another approved Workers chat. [Web](../remote.md) supports Device-specific Bot profiles and a Home created on first send. Shared Bot identities and Rooms remain planned.

## Supporting studies

[Bot storage](0001-storage.md), [mobile interaction](0001-mobile.md) and [automatic memory](0001-memory.md) explore later stages. The [Orca storage map](0001-orca-storage.md) describes Orca's files. Use RFC 0003 for Fleet's Conversation storage.
