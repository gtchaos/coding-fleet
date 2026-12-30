# RFC 0001 · Fleet Bot storage study

[Design overview](0001-fleet-bots.md) · [Conversation storage and recovery](0003-chat-schema.md) · [Orca source map](0001-orca-storage.md) · [Automatic memory](0001-memory.md) · Bot storage is planned. The current Conversation store is described in RFC 0003.

## Decisions

1. **Write knowledge as local Markdown.** A person can read, edit, diff and move a Bot's instructions and notes with ordinary tools. Keep them outside every checkout. Verify the real knowledge and history roots before activation and writes. Refuse overlap with a project or Git checkout, including a versioned home directory. Leave ordinary conversations available. Opening a document starts no model.
2. **One owner per fact.** A file owns its words. The Runtime records which bytes are active, who can use them and whether the owner or a scoped policy authorized them. Reuse SQLite transactions for competing writers, permissions, routing and receipts. Keep all [execution state](0003-chat-schema.md#source-and-scope) in orchestration. Display storage is not an execution dependency. Never mirror preferences or knowledge into startup JSON.
3. **Keep knowledge independent of a live process.** A profile owns the Bot ID. A workspace binding grants work in one verified location. The knowledge directory, Home, room, Run and native session each have their own lifetime. A copied document cannot restore a process, grant permission or confer review authority.
4. **Make movement explicit.** A new client can connect to an existing host. A new host can import selected knowledge offline. Restoring old work requires a consistent backup and fresh checks on the target.

## Storage map

`P` is `~/.coding-fleet` under the execution account. The [current store](../design.md#what-survives-when-you-leave) remains host-local. The proposed `bots/` directory is separate from the Run tree even for a plain folder.

| Layer | Location and format | Owner and lifetime |
| --- | --- | --- |
| Host startup · existing | `P/settings.json` | Host operator sets listener defaults. No per-Bot settings here. |
| Knowledge · proposed | `P/bots/<bot-id>/` · UTF-8 Markdown | Owner edits curated files in place. The Runtime alone publishes automatic revisions. Survives rename, restart and Run deletion. |
| Revision history · proposed | `P/bot-history/<bot-id>/<revision-id>/` · reviewed Markdown and `manifest.json` | Runtime keeps immutable snapshots outside the editable tree. Revision IDs, scope and approval live in the profile. No second editable copy. |
| Registry and coordination | [`P/orchestration.db`](../../src/store/db/orchestration-connection.ts) · SQLite WAL | Current: preferences, Conversations, Runs, chat inputs, claims, agent mail, tasks, attempts, gates and receipts. Planned: participant queues across all routes, Bot and room bindings and their grants. |
| Presentation · [prototype B](0003-chat-schema.md#prototype-b) | B1: orchestration plus private chat previews under `P/chat-logs/`. B2 only if needed: `P/journal.db` | Text of replies in progress and its stream revisions. Final replies, read positions, the input queue, claims and receipts stay in orchestration in both arms. |
| Run files · existing | `<git-common-dir>/fleet-node/<run-name>/` or `P/workspaces/<root-hash>/<run-name>/` | [Workspace](../../src/store/workspace.ts) and [Run home](../../src/store/db/runs/home.ts) own attachments, logs and process files. Keep the project checkout as the working directory. |
| Access · existing | [`P/remote/`](../../src/remote/devices.ts) · paired device records, [`P/credentials/`](../../src/store/notification-credentials.ts) · notification key, native CLI credential stores | Keep existing owners. No keys, bearer tokens, account files or pairing records in a Bot folder or portable package. |
| Recovery · existing with proposed extension | [`P/backups/<id>/`](../../src/store/db/backups.ts) · SQLite snapshot and JSON manifest | Include referenced files and identify optional display backups separately. |

## Binding and recovery invariants

Use the [identity model](0001-fleet-bots.md#identity-and-scope) with the [participant queue](0003-chat-schema.md#one-queue-per-participant) and [binding invariants](0001-fleet-bots.md#persistence-and-recovery). Keep the Bot ID independent of any checkout. The Runtime resolves workspace evidence before taking a short write transaction and compares the expected generations again inside it.

| Change | Commit together in `orchestration.db` | Preserve |
| --- | --- | --- |
| First chat message | Check the workspace, membership, expected generations and absence of the Conversation. Commit any binding, Conversation, input, queue entry, revision, wake and receipt. | Start no Run for discussion. Replay returns the original authorized target. |
| [Start work](0001-fleet-bots.md#a-second-delivery-in-the-same-conversation) | Commit the Conversation if absent, objective, base, Run, link and caller receipt before launch. | Other Runs and the existing chat session keep their identity and queues. |
| Follow up on a Run | Check explicit target mode, selected Run, active binding and participant. Commit input, queue entry, wake and receipt for the selected participant. | Keep other objectives and chat turns separate. |
| [Automation](0002-conversations.md#automation-routing) | Bind a unique occurrence to its exact target, input or delegation and receipt. | On completion commit the outcome and pending result together. Retry delivery by occurrence, result version and target without repeating execution. |
| Home reset or member replacement | Fence the old generation even before first use. Quiesce chat and linked Run writers, settle outstanding effects and hold queued occurrences. Allocate a fresh Conversation on next send. | Keep authorized history, other members, Bot ID and approved knowledge. Never migrate mail to the replacement. |
| Workspace rebind | After quiescence retire the old workspace generation and invalidate its pending jobs. Allocate a new generation with no inherited grants, memory policy or active triggers. | Keep the profile identity, inactive documents, historical bindings, receipts and suppression records under their original scopes. |
| Delete a Run | After quiescence retire the link and affected request keys with Run removal. | No cascading deletion of a Bot, room, independent member, knowledge revision or another Run. |

Advance the workspace generation on rebind and the conversation generation on reset or member replacement. Editing a display name or default route only changes the definition revision. A room's membership revision guards the roster and pagination. Every write compares the values it depends on, including a pending claim after restart. A stale writer may settle its own verified attempt but cannot advance a new generation.

## Files inside one Bot

```text
bots/<bot-id>/
  SOUL.md
  MEMORY.md
  memory/
    auto/<revision-id>/index.md
    auto/<revision-id>/topics/<slug>.md
    auto/<revision-id>/manifest.json
    architecture.md
    preferences.md
    journal/2026-12.md
  skills/
    review/SKILL.md
```

Use the opaque profile Bot ID for the directory. Resolve the handle through the current workspace binding. A rename or rebind never moves this folder. The files are editable sources. Activation depends on a verified snapshot and a scoped approval. After rebind, review selected files afresh and never auto-load earlier notes by path. Reject arbitrary paths from clients. Topic and skill names above are examples.

| Document | Write rule | Model input |
| --- | --- | --- |
| `SOUL.md` · phase 1 | One short purpose, working style and constraints. Seed only when absent at creation. Show the owner that the role applies to approved contexts in this workspace. | Approved role for a fresh session of this Bot, including a room. No secrets or grants. |
| `MEMORY.md` · phase 2 | One dated fact per bullet. Link details with a relative Markdown link to `memory/<topic>.md`. | Approved index for this Bot's Home chat only by default. |
| `memory/<topic>.md` · phase 2 | Reviewed details organized by topic. Keep temporary tasks and raw transcripts out. | Home only, on explicit selection. A link never reads another file automatically. |
| `memory/auto/<revision-id>/` · phase 2B | [Automatic memory](0001-memory.md) owns a separate Markdown index, topic files and the same manifest format. One learned head per authorized workspace generation. | Eligible Home turns only. Curated notes win conflicts. |
| `skills/<skill>/SKILL.md` · phase 2 | Optional local instructions. Review the exact document on adoption. No scripts, hooks, tool settings or automatic installation. | Only on explicit selection for this Bot and allowed context. Keep provider-native skills under their current owners. |
| `memory/journal/YYYY-MM.md` · optional | Generated view of closed work from authorized Run events, one entry per close ID, UTC month. Rebuild on request. | Exclude from prompts, approvals and ordinary exports. Never infer durable facts from task status. |

A typical Home index entry could read

```md
- 2026-12-29 Prefer a short test report with the PR. [Examples](memory/preferences.md)
```

Version 1 uses UTF-8, LF and a final newline. Validate bytes without silently rewriting a user's file. Use lowercase ASCII slugs matching `[a-z][a-z0-9-]{0,47}` for topics and skills. Reserve `journal` and `auto`. Exclude all generated subtrees from manual discovery. Apply the aggregate limits to the active selection across both heads. Reject duplicate or case-colliding paths, links on disk, unsafe ownership, non-regular files, path traversal and malformed input. Use private directories (`0700`) and files (`0600`) on supported Unix hosts. JSON manifests use UTF-8 with unique keys. For version 1 require `version` equal to `1` and a `files` array ordered by relative path. Each entry has `path`, `bytes` and `sha256` as a lowercase hex digest of the exact bytes. Use forward slashes. Reject absolute names and unknown fields. Only portable manifests allow an optional `displayName`. Proposed limits are 8 KiB each for the role and index, 32 KiB per topic or skill and 1 MiB total for at most 128 source files. Show a local error on overflow. Never truncate silently.

Require a verified private stdin or native protocol channel for Bot context. The [background leader](../../src/orchestration/leader.ts#L1104-L1120) appends input to an internal argument list. The [executor](../../src/agents/agents.ts#L445-L480) removes it before spawning ACP and sends it through the protocol. Plain CLI execution exposes it in process arguments. Verify diagnostics and log output separately even for ACP. Keep injected text out of arguments, environment variables, ordinary mail, diagnostics and logs. Check the adapter input budget including the user message. If the channel or budget is insufficient, block the send and explain how to change the route or reduce the selection. Do not write `AGENTS.md`, `CLAUDE.md` or tool policy into a user's repository. A project instruction stays project-scoped. A Bot document cannot authorize a command, override a gate or select a different recipient. Orca [generates adapter files](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/src/main/bots/workspaces/bot-home.ts#L217-L284) inside its Bot home. Fleet works in the selected project, so the Runtime passes approved text directly and needs no persistent generated prompt files.

## From a curated edit to a turn

These steps cover direct edits and imports. [Automatic memory](0001-memory.md) replaces per-change review with a scoped policy, a separate revision head and a checked delta at the next eligible turn. Both paths use immutable Markdown snapshots, version checks and the same revocation barriers.

1. **Edit locally.** The owner can edit Markdown in any editor. An agent may suggest a diff. Neither a suggestion nor a filesystem change means approval. A file watcher may flag a change. Correctness never depends on its events.
2. **Review curated changes.** Show the local owner the diff against the approved revision, affected contexts and provider destination. A phase 1 create can approve the role in the same action. Collect a bounded, consistent set of private files with safe opens under the verified root. Recheck the preview digest and base revision at commit. Conflicts require a fresh diff. Never overwrite an external edit.
3. **Publish a revision.** Stage the reviewed bytes in a private temporary directory under `P/bot-history/<bot-id>/`. Write a versioned manifest of sorted relative paths, byte lengths and SHA-256 digests. Sync the files and directory, rename to a fresh immutable revision and sync the parent before the SQLite transaction. Compare the expected head, Bot ID, workspace generation, owner, audience, route and lifecycle inside that transaction. Record the manifest digest, parent, author, optional source reference, approval and new head. No Markdown body in the revision row. Reconcile abandoned directories only after excluding active writers, committed references and backup readers. A crash cannot select a partial revision.
4. **Select the context.** Read only the required approved snapshot bytes, verify the manifest against SQLite and hold the checked bytes in memory. If an applicable source differs or is missing, pause the affected new injection for review. Corruption blocks use. Never adopt a newer file or silently fall back. Bind the exact revision, document selection and approved route to the new session. Recheck them and the applicable generations at admission and before dispatch. A queued send must never pick up an edit made after acceptance. A changed or revoked authorization pauses pending work. Replaying a receipt never reinjects text.
5. **Keep sessions separate.** A room member has a separate chat session. Each delegated Run starts a fresh leader session, and fresh sessions for any workers it delegates to. Merely adding or selecting it starts nothing. The shared timeline, peer messages, attachments, Home notes, journal and other workspaces stay out of its prompt. Explicit Forward can carry a selected excerpt. A new independent chat starts with just the role. Preview the actual selection before authorizing a new provider or a wider audience. No provider call during preview. Automatic PR diagnosis receives no Home notes.
6. **Retire old context.** A live session keeps its curated document version. Learned corrections may apply through the checked per-turn path. Apply curated updates by starting a fresh session explicitly. Undo creates a new reviewed revision. Forget removes the fact from the index and relevant topics, revokes affected revisions and blocks future invocation of sessions that saw them until replaced. Inspect outstanding and in-flight work separately. Prior prompts, replies, local history and offline backups can retain copies. Forget does not promise erasure. Reapplying old text requires explicit review.

A Remote observer gets no knowledge file API, history paths or raw injected context. Model output can repeat its input. Before exposing a Home chat with notes to Remote, require separate local acknowledgment of that audience. Until then keep it out of Remote sends and reads, including direct Run access. If that isolation is unavailable, keep memory off for Remote-visible sessions and do not reuse a session that has seen private notes. Same-user local tools can still read accessible files. Fleet's routing rules provide no OS sandbox.

## Move a client, a Bot or a host

| Goal | Required data | Result |
| --- | --- | --- |
| Change phones or laptops | Pair the new client to the original online host with scoped grants. | Existing projects, sessions and knowledge stay on that host. Revoke the old pairing separately. |
| Move one Bot's knowledge | Import an offline folder of selected Markdown. The proposed export adds `manifest.json` with format version, optional display name, paths, lengths and digests. Include memory only by explicit selection. | Local review creates a new ID, target workspace binding and fresh native session on first send. Choose a local route. No original database required. |
| Recover the original host | Restore a verified, consistent profile backup and referenced data with all writers stopped. | Preserve history. Revalidate workspace identities and access before new work. Never transplant a live process or replay an uncertain effect. |

**Export.** Show a final file list and a local preview of the explicitly selected, currently approved snapshot. Recheck the selected revision at export. Exclude unapproved edits, revoked versions, history and journal entries. Only include topics selected by the owner. To export learned notes, select active facts explicitly and render those facts as plain manual drafts outside the reserved subtree. Never import learned history or the old policy. Flag any references to omitted topics.

**Portable import.** A plain folder without a manifest works through the same bounded review. Treat all imported text as untrusted. Verify a supplied manifest, reject unsupported versions, missing or extra files, and show unresolved topic links. A digest checks integrity only. Review the actual text. Do not import grants, agent logins, absolute paths, sessions, claims, automation, chat history, attachments or approval evidence. A handle collision requires a choice. Never merge into a live Bot by name. Moving one Bot leaves the original instance untouched.

**Planned Bot recovery.** The [profile backup and restore path](../../src/store/db/backups.ts) already covers Conversations and Runs. Extend it before storing Bot knowledge outside the database. Quiesce execution writers and check outstanding attempts. Pin referenced revisions against pruning. Back up orchestration including committed WAL changes. Record profile identity, schema version and file digests in the manifest. Enumerate revisions from that snapshot. Include immutable curated and learned revisions, separately labeled unapproved edits and a manifest of captured conversation attachments, pending results, Run data and external dependencies. Recheck for concurrent file changes. Verify by restoring to staging. Mark incomplete snapshots as history only. Never offer a database-only snapshot as complete Bot recovery.

**Execution recovery.** Verify orchestration integrity and foreign keys in staging. Preserve newer tombstones and revoked request keys. Never reconstruct permissions, runnable work or receipt outcomes from the display. In B1 a missing log may lose a preview. In B2 snapshot display history separately, tagged with profile, version and source revision. Quarantine a mismatched or corrupt display snapshot, rebuild authorized cards and mark missing text unavailable. Execution, including dispatch and settlement, continues without a journal. Never roll back orchestration to match a display backup.

On every restore, including same-host rollback, quarantine restored Bot sessions, prompts, Remote visibility and automation before any writer starts. Invalidate restored leases and pending wake tokens. Keep workspace and conversation generations closed until revalidated. Merge newer revocations and preserve unapproved drafts as drafts. Where freshness cannot be established, require local review of the exact text and audience, start a clean session and leave old approvals inactive. A backup predating Forget cannot silently reactivate a note.

Keep credentials and device trust outside the portable bundle. Protect host backups as private data. Stop the original writer before cutover. On a replacement host start with Remote and automations disabled, reauthenticate tools, rebind projects, reconcile outstanding receipts and pair devices again. Preserve original Run identities as history where the filesystem or native session cannot be verified. Never infer a valid checkout from its path. Missing files block affected Bot operations while ordinary chats stay usable. Do not sync a live profile via a shared drive.

## Verification before shipping

- **Phase 0** Rehearse the [queue and recovery failure cases](0003-chat-schema.md#proof-before-enabling-writes) without a Bot registry. Restore both chats and Runs before switching the composer.
- **1A** Create, rename, archive and restore without spawning a model. Edit the role externally. Check two linked worktrees with shared Git storage. Rebind and verify that no prior grant, snapshot or job becomes active. Race two approvals and interrupt each step of file publication. Reject replaced directories, links, invalid bytes, oversized inputs and unsupported manifests. Recover the previous complete revision. Rehearse stale-writer rejection, backup restoration and explicit reactivation.
- **1B** Replay a Home message after two delegations. Verify the original receipt, ordered events, unchanged generation and separate chat and leader sessions.
- **1C–1D** Inspect captured adapter input, process arguments, diagnostics, logs and every Remote projection for distinct sentinel strings in two rooms, two Bots on the same CLI and two independent repositories. Retry a committed request after an edit. Delete the first member Run and replay a receipt. Verify the room survives and a stale draft cannot select new context.
- **2** Run the [automatic memory checks](0001-memory.md) and exercise topic selection, stale approval, undo, forget, a queued send, provider change and Remote visibility across retries and restarts. Import one Bot on a clean second host without the old database. Confirm no implicit memory transfer, credentials, grants or session reuse. Restore a pre-Forget snapshot on the same host and verify that withdrawn notes stay inactive.
- **3** Recover a host with pending PR events. Verify a single active writer, paused triggers, deduplication and explicit reactivation. A restored backup cannot silently restart unattended work.
