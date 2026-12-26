# Using Coding Fleet

[Overview](../README.md) · [How Fleet works](design.md) · [Developer setup](development.md)

## Start a conversation

[Install Fleet](../README.md#install) and a native coding agent. Open a trusted Git repository with at least one commit.

```sh
fleet doctor
fleet --permissions ask
```

`fleet doctor` checks local tools and repository access. Use `fleet discover` to list agents and `fleet --agent claude --permissions ask` to choose Claude. Update a release installation with `fleet update`.

### Set up an agent

| At the Fleet prompt | Action |
| --- | --- |
| `/agents` | Switch chats or pick an installed agent. |
| `/login`, `/logout` | Choose Codex, Claude, agy or Pi. You can also type `/login claude`. For Pi, choose the provider too. |
| `/model` | Choose Auto or select the leader, model and supported reasoning effort for a new chat. Existing runs keep their settings. |
| `/usage`, `/doctor` | See reported tokens for this run or check local tools, credentials and workspace access. |

Already signed in outside Fleet? Use `/agents` to check. `/login agy` reuses a confirmed login. Enter credentials only in the native CLI. Fleet never asks for a key. Other agents and older Pi versions use their own login screens. Model suggestions do not guarantee access. An unknown status means Fleet could not verify it.

If a task needs sign-in, use `/login` and check the account in the native CLI. Resume only the matching task. Fleet checks the saved attempt and session. If no safe match is available, leave it paused and [inspect recovery options](../skills/fleet/references/fleet.md#recover-and-resume).

### Permissions

**Bare `fleet` defaults to automatic permissions.** Agents can edit files, run commands and spend quota. With this setting, managed Codex has full access and headless Claude bypasses permission prompts. Use `--permissions ask` for more control. Each CLI still has its own rules.

### Give the leader a goal

Try asking a question first.

> Why can clicking Pay twice create two orders? Explain only.

Your main agent is the **leader**. Give it a task when you’re ready.

> Fix duplicate orders. Split the API and UI work, test concurrent retries and get an independent review. Keep the changes local.

Fleet saves the conversation and its tasks as a **Run**. Type `/new` for a blank chat. Your first message creates a new Run. The leader and each newly dispatched worker start separate sessions, even if you reuse a name like `@backend`. Use `/resume` to continue earlier work.

## Work with agents

Type `@` to see teammates and installed tools. Use **↑↓** to choose and **Enter** to open.

| At the Fleet prompt | Action |
| --- | --- |
| `@backend Test retries after a timeout` | Send a message to an existing worker. A busy worker reads it at its next checkpoint. |
| `@backend` or `@leader` | Switch conversations. |
| `@claude` | Open Claude Code in a native terminal. Press **Ctrl+X** then **F** to return to Fleet. |
| `@claude Investigate checkout` | Give Claude a managed task. This can start a new Run. |

An existing teammate takes priority over a tool with the same name.

### Return to a native terminal

A standalone CLI like `@claude` keeps running when you quit Fleet. Reopen Fleet in the same checkout on the same machine, then type `@claude` again or select it with **←** or `/ps`. Only one Fleet window can control it at a time.

Use `fleet attach backend --run ID` in a terminal, or select the worker and press **a** in Fleet’s team list. Fleet reconnects to its existing terminal, shows progress for a running task, or resumes a confirmed idle session. In chat, use `/attach` for the current agent.

Press **Ctrl+X J** in a worker chat to enter a supported native CLI session or switch back. The worker stays reserved for its original Run until the CLI exits. Use `fleet --resume ID` and `/ps` to return. Avoid opening the same session in a second CLI. Use `/new` for a fresh conversation.

To explore an alternative with the saved conversation, use `/fork` or `/fork backend` (from a shell, `fleet fork backend --run ID`). Codex, Claude and Pi open an independent terminal at the source checkout’s committed HEAD. Uncommitted edits stay behind. Press **Ctrl+X F** to return and use `/ps` in the same Run to reconnect.

Exit the CLI or use `/stop` to close a terminal. Fleet checks the worker’s files on release and flags changes for inspection. Find retained fork checkouts with `git worktree list`.

## Find your way around

| Shortcut or command | Action |
| --- | --- |
| **←** at an empty prompt, or **Ctrl+X** then **A** | Focus the agent list. **Enter** opens a conversation. **Esc** returns to your draft. |
| **Ctrl+G** in the list | Group tasks by status or agent. |
| **F2** when shown | See who needs an answer or who's working. Use `/decide` to reopen a question. |
| **Tab** while busy | Queue a follow-up once autocomplete closes. |
| **Ctrl+O** | Expand or collapse tool details. |
| **Ctrl+R** | Search previous prompts and shell commands. |
| **Ctrl+V** | Paste a screenshot. **Backspace** after `[Image #1]` removes it. |
| `!git status` | Run a local command. Its output stays out of the model's context. |
| **Esc** when prompted | Interrupt the leader. Workers keep running. |
| `/ps` and `/stop` | List or stop local commands and native panes. |
| `/team` | Select a task, then press **l** for logs or **d** for changes. |
| **?** at an empty prompt | See more shortcuts. |

Image paste uses the clipboard on the machine running Fleet. Sent images stay in the Run directory. Live Codex and Claude leaders receive images directly, as do other agents that support image input over ACP. Other routes receive local file paths.

## Leave and return

Use `/rename Parser cleanup` to name the current thread, or `/rename` to edit its title. Press Enter to save or Esc to cancel. Search by title, original goal or Run ID in `/resume`. Renaming leaves the Run ID and agent sessions unchanged.

Use `/quit` to leave managed work running. A new `fleet` opens a blank chat. Type `/resume` to pick a saved Run, or use `fleet list` and `fleet --resume ID` from the shell. Use `/notify` to choose how to hear about decisions and completed work.

**Reopening a Run doesn't restart a stopped agent.** If a worker looks stuck, inspect it first. Replace `backend` with its task name. Add `--run ID` to select a specific Run.

```sh
fleet status backend
fleet logs backend
fleet diff backend
```

If the process died but still appears active, run `fleet recover backend` to reconcile local records. This uses no model tokens. After inspecting the changes, use `fleet resume backend` to continue a confirmed session. This can use quota. See [recovery and handoff](../skills/fleet/references/fleet.md#recover-and-resume) if the session is unavailable.

## Open a pull request

Ask the leader to integrate the changes, run the required checks and request independent review. In the repository, run `fleet gate` to see whether the current commit passed. If it fails, resolve the reported issue before publishing.

With an authenticated GitHub CLI and a dedicated branch on the target repository's `origin`, run `fleet pr create --draft` to push the verified commit and open a draft PR. Use `fleet pr checks` to follow CI. You decide when to merge.

For unattended follow-up, start a managed Run with `fleet run "Fix login" --publish merge`. Fleet checks its ready PR every minute for up to 24 hours. Failed CI or new findings trigger up to three repairs. Each fix needs fresh checks and independent approval on the latest commit. Open discussions block squash merge. Fleet mentions the assignees (or author) on merge or exhaustion.

Use `fleet pr pause` to stop follow-up, `fleet pr follow --retry` to resume after a pause or error, and `fleet status` to see progress.

For automation, start with `fleet --help` or the [host workflow](../skills/fleet/references/fleet.md).
