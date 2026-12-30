# Fleet RFCs

For current behavior, see the [Runtime guide](../design.md), [phone access](../remote.md) and [glossary](../glossary.md). An accepted decision guides implementation. Each stage has its own [release criteria](0001-fleet-bots.md#delivery-plan-and-exit-criteria).

## Reading order

| Document | Status | What it decides |
| --- | --- | --- |
| [0001 · Fleet Bots](0001-fleet-bots.md) | Product roadmap | How chat, governed work, Automation, Bots, Home and Rooms fit together. The core can ship independently of Bots. |
| [0002 · Conversations, Runs and coordinator ownership](0002-conversations.md) | Accepted architecture | A Conversation holds the exchange. Each governed objective gets a Run and a fresh leader. The chat agent routes requests. |
| [0003 · Conversation storage and recovery](0003-chat-schema.md) | B1 accepted | One SQLite database holds durable state. The live host keeps the reply in progress and the private attempt log keeps a bounded preview. |

## Implementation status

The [TUI composer](../../src/tui/dashboard/composer.ts) sends ordinary messages through the [Conversation client](../../src/runtime/rpc/conversation.ts). Use `/resume` to open saved Conversations and Runs, and `/new GOAL` for a separate Run. The [store](../../src/store/db/conversations.ts) and [host](../../src/orchestration/conversation.ts) support multiple linked Runs, directed follow-ups, questions, results and recovery.

[Coordination across two Runs](0002-conversations.md#who-coordinates) has store and orchestration coverage. Delegating from an open Conversation, full [workload qualification](0003-chat-schema.md#proof-before-enabling-writes), Self and Workers preferences, Automation, Bots, Home and Rooms remain planned.

## Supporting studies

[Bot storage](0001-storage.md), [mobile interaction](0001-mobile.md) and [automatic memory](0001-memory.md) explore later stages. The [Orca storage map](0001-orca-storage.md) describes Orca's files. Use RFC 0003 for Fleet's Conversation storage.
