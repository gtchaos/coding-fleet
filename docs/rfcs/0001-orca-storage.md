# RFC 0001 · Where Orca keeps Bot data

[Back to Fleet Bots](0001-fleet-bots.md) · Source reading of Orca `04c0f11` · These paths describe an Orca installation.

Start on the **execution host**, under the account running Orca. A phone connected to a Linux host does not move that host's profile onto the phone. The [runtime architecture](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/docs/ARCHITECTURE.md#processes) distinguishes the execution host, client, terminal daemon and relay. A relay connection alone says nothing about the location of the underlying Bot directory.

## Resolve the roots before looking for files

| Name used below | How Orca resolves it |
| --- | --- |
| `U` · active user data directory | [Desktop lookup](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/src/cli/runtime/profile/metadata.ts) defaults to `~/Library/Application Support/orca` on macOS, `%APPDATA%/orca` on Windows and `$XDG_CONFIG_HOME/orca` or `~/.config/orca` on Linux. [Explicit launch paths](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/src/cli/runtime/profile/launch-user-data-path.ts) can override defaults. |
| `U` · headless host | The [orcad path resolver](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/src/main/orcad/host-runtime/orcad-app-paths.ts#L17-L24) checks `ORCA_USER_DATA`, then `$XDG_DATA_HOME/Orca`, then `~/.orca`. A launcher can pin the path. Inspect the running host's settings before assuming a default. |
| `B` · Bot root | The [root selector](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/src/main/bots/core/profile-state-root.ts) maps recognized standard locations to `~/.orca/bots` through [botsRootFolder](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/src/main/bots/workspaces/bot-home.ts#L98-L134). Custom isolated data directories normally use `U/bots`. |
| `U` · structured session state directory | The journal takes an explicit [stateDirectory](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/src/main/native-chat/agent-session-journal/database/journal-host-database.ts#L17-L25). The [structured host](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/src/main/runtime/agent-session/installation/runtime-structured-agent-session-bootstrap.ts#L157-L166) passes the [profile user data directory](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/src/main/runtime/session-tabs/chat/agent-model-catalog-deps.ts#L24-L29) as that argument. |

## One Bot's files

```text
B/<bot.folder>/
  SOUL.md
  MEMORY.md
  memory/<topic>.md
  memory/journal/YYYY-MM.md
  skills/<skill>/SKILL.md
  .orca/bot-tools.json
  AGENTS.md
  CLAUDE.md
  bot.json
```

A Bot record reserves a [folder](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/src/shared/bots/core/bot-record-schemas.ts#L178-L186). Do not derive it from the display name. Some paths appear only after the corresponding feature is used.

- [Home initialization](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/src/main/bots/workspaces/bot-home.ts#L217-L284) seeds the owner files `SOUL.md` and `MEMORY.md` only if missing. Use the Bot memory editor or forget operation to remove facts. Deleting a line by hand can cause it to return. [Journal entries](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/src/main/bots/soul-memory/bot-memory-journal.ts#L106-L132) track item activity. They are distinct from full native conversation history.
- The same initializer **regenerates** `AGENTS.md`, `CLAUDE.md` and `bot.json`. Claude's file points at AGENTS. The JSON includes identity data but is insufficient to reconstruct the full profile. [Runtime rules](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/src/main/bots/turns/bot-turn-rules-update.ts#L94-L122) can also reach an active chat in its turn context. Editing a generated prompt does not change authorization.
- Bot-owned [skills](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/src/main/bots/skills/bot-own-skills.ts#L75-L93) and the [tools configuration](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/src/main/bots/tools/bot-tools-path.ts) have their own locations. Installed project skills and credentials can be external. Treat these directories as private.

## Runtime records outside the Bot home

For the later Orca `de5bc7c` domain schema and why Fleet keeps execution independent of display storage, see [Conversation storage and recovery](0003-chat-schema.md#source-and-scope).

| Location | What it holds |
| --- | --- |
| `U/orca-profile-index.json`, `U/profiles/<profileId>/profile-state.db` | [Profile lookup](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/src/main/orca-profiles/profile-storage-paths.ts) and [state file names](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/src/shared/orca-profiles/profile-state-storage-paths.ts). [Bot writes](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/src/main/persistence/loading-store/bot-state/bot-persistence.ts#L22-L31) persist profile domains such as Bot records, order and shares. A legacy `orca-data.json` may exist. Check [active profile resolution](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/src/main/persistence/profile-state/offline-access/profile-state-active-location.ts) and the [SQLite authority](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/src/main/persistence/profile-state/profile-state-sqlite-authority.ts) for the installed version. |
| `U/bot-memory-history/<encodedBotId>.json` | [Memory history](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/src/main/bots/soul-memory/bot-memory-history.ts#L66-L93), outside the Bot's own working folder. |
| `U/orchestration.db` | [Orchestration file](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/src/main/runtime/orchestration/db/orchestration-db-file.ts#L5-L8), including [group messages and pending deliveries](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/src/main/runtime/orchestration/db/bot-groups/bot-group-messages-db.ts#L96-L130). |
| `U/bot-items.sqlite`, `U/bot-work.sqlite` | [Items](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/src/main/bots/items/bot-items-input.ts#L284-L287) and [work tracking](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/src/main/bots/work/bot-work-ops.ts#L29-L31). These databases have a different job from message history. |
| `U/agent-session-journal.db`, `U/agent-session-domain.db` | [Session journal and domain tables](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/src/main/native-chat/agent-session-journal/database/journal-sql-database.ts#L44-L85). Native providers may retain additional state in their own stores. |

A copy of the Bot home omits the profile, history and delivery records. A live copy of one SQLite file can omit pending writes. Use a consistent supported export or offline backup and verify restoration separately. Never put this tree into a project repository or a prompt.

## Moving to another computer

- **New client.** [Remote servers](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/docs/site/content/docs/remote-servers.mdx#L8-L30) keep projects, worktrees, terminals, provider accounts and agent sessions on the execution host. Pair another client to that host. The original host must remain available. A [Bot group](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/docs/site/content/docs/bots/index.mdx#L84-L92) can also reach members on paired computers.
- **Copy selected knowledge.** Orca's [share selection](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/src/main/bots/sharing/bot-package-export.ts#L41-L53) leaves memory out unless selected. The [document format](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/src/main/bots/sharing/bot-package-content.ts#L18-L38) can carry the soul, skill documents and topic files. Applying the [package](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/src/main/bots/sharing/bot-package-apply.ts#L1-L4) creates a new Bot with schedules off. [Import from another app](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/docs/site/content/docs/bots/import.mdx#L9-L38) is a separate guided flow. Neither establishes recovery of old conversations or a running process.
- **Replace the execution host.** Locate both `U` and `B` first. A [profile backup job](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/src/main/persistence/profile-state/backup/profile-state-backup-job.ts#L13-L20) snapshots the selected profile database. Inventory the other databases, files, repositories, worktrees, provider state and logins separately. The [CLI launcher and direct orcad](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/docs/site/content/docs/remote-servers.mdx#L368-L384) use different overrides (`ORCA_USER_DATA_PATH` and `ORCA_USER_DATA`). Orca also [warns about cloned server identities](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/docs/site/content/docs/remote-servers.mdx#L297-L304). Two copies may retain the same pairing keys and grants. Do not operate both as independent hosts with that identity.

## What Fleet adopts

Follow the [Fleet storage proposal](0001-storage.md) for new work. Keep local Markdown for the role, index, topics and instructions. Use one Runtime-owned index of approved revisions in the existing database. Orca [shares memory across separate chats](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/docs/site/content/docs/bots/index.mdx#L84) and supports [nightly maintenance](https://github.com/stablyai/orca/blob/04c0f11e4de6ab8c50bc60949124e082cec59d3d/docs/site/content/docs/bots/index.mdx#L154). Fleet proposes [automatic Home memory](0001-memory.md) under a per-Bot policy. The owner keeps control of manually edited documents. A shared room receives the selected Bot's role and no implicit Home notes.
