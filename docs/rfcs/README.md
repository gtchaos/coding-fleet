# Fleet RFCs

For current behavior, see the [Runtime guide](../design.md), [phone access](../remote.md) and [glossary](../glossary.md). An accepted decision guides implementation. Each stage has its own [release criteria](0001-fleet-bots.md#delivery-plan-and-exit-criteria).

## Reading order

| Document | Status | What it decides |
| --- | --- | --- |
| [0001 · Fleet Bots](0001-fleet-bots.md) | Product roadmap | How chat, governed work, Automation, Bots, Home and Rooms fit together. The core can ship independently of Bots. |
| [0002 · Conversations, Runs and coordinator ownership](0002-conversations.md) | Accepted architecture | A Conversation holds the exchange. Each governed objective gets a Run and a fresh leader. The chat agent routes requests. |
| [0003 · Conversation storage and recovery](0003-chat-schema.md) | B1 accepted | Start with one SQLite database and private attempt logs. Consider a separate stream journal (B2) only if measurements identify a bottleneck it can fix. |

## Implementation status at f871d0a

The [chat host](../../src/orchestration/chat.ts) and [store](../../src/store/db/conversations.ts) already support text turns without a Run, multiple linked Runs, directed follow-ups, questions, results and recovery. The [dashboard](../../src/runtime/rpc/methods/runs/conversation.ts) still creates a Run for a new chat.

Before switching the default composer, verify [coordination across two Runs](0002-conversations.md#who-coordinates) and [storage under concurrent streams and restart](0003-chat-schema.md#proof-before-enabling-writes). The Runtime and TUI switch, Self and Workers, Automation, Bots, Home and Rooms remain planned.

## Supporting studies

[Bot storage](0001-storage.md), [mobile interaction](0001-mobile.md) and [automatic memory](0001-memory.md) explore later stages. The [Orca storage map](0001-orca-storage.md) describes Orca's files. Use RFC 0003 for Fleet's Conversation storage.
