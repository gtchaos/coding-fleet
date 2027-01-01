# Using Coding Fleet

[Overview](../README.md) · [Chat commands](#chat-commands) · [Usage](#usage) · [Agents](#work-with-agents) · [Shortcuts](#shortcuts) · [Notifications](#notifications) · [Recovery](#leave-and-return) · [Fleet Remote](remote.md) · [Pull requests](#open-a-pull-request) · [CLI reference](#cli-reference)

## Start a conversation

[Install Fleet](../README.md#install) and open any trusted folder. You can check your setup and open native agents without Git. Sign in to a coding agent to chat.

```sh
fleet
```

Fleet checks for installed agents and access to its local storage at startup. Use `/doctor` for deeper checks, including sign-in and terminal support.

Try a question first.

> Why can clicking Pay twice create two orders? Explain only.

A plain message starts a **Conversation** with the selected agent. Return to the same directory and use `/resume` to continue it, even after `git init`. The Conversation keeps its agent, permission policy and turn timeout.

To delegate from an existing Conversation, use `/work GOAL`. Review the checkout, commit and exact goal. **Cancel** is selected first. The new Run receives just that goal and starts its own leader with permission prompts. It has no publication grant. Keep chatting or start another objective. Type `/work` to open a linked Run for decisions and return with `/resume`. Ordinary replies stay in the Conversation.

In a blank chat, `/mode self` lets the native agent work under its own permissions. This is the default. With the Claude CLI selected in a committed Git repository, `/mode workers` limits the chat agent to inspection and structured proposals. Review the latest proposal with `/work`. Only a confirmed objective starts a Run. Other adapters and plain folders require an explicit switch to Self. Fleet saves the mode across projects and pins it on the first send. Changing it leaves existing sessions alone. Native terminals remain independent.

### Manual automation

In a Workers chat, enter `/automation Summarize the project structure`. Choose where each invocation will run, review the instruction and choose **Save rule**. Saving starts no turn.

- **This chat** queues a turn behind the current reply. Claude can use the full session. The answer appears here.
- **New chat each time** opens a fresh Claude session for each confirmed request. It receives the instruction without the source chat's history or linked Runs. The reply stays in that new chat. Use `/resume` and match the eight characters shown after **Automation** to open it.

Choose **New chat and send result** or **This chat and send result** to share the full answer with a specific Workers chat in the same project and native account scope. Review the destination ID before saving. The original answer stays in the execution chat. The extra card is read-only. It never enters an agent prompt or starts another turn. To deliver pending cards after a failure, open `/automation` and choose **Retry results**. Each confirmation retries up to 50 results without running the rule again. Revocation prevents further sharing.

Both choices allow project file reads. The Workers turn cannot start a Run, edit files or publish changes. To run it, enter `/automation` in the original chat, choose the rule and review **Run once**. The default is **Cancel**. A retry of the same request returns its original destination.

The picker shows the latest status. Choose **Revoke rule** to cancel waiting turns. A submitted turn can finish. To interrupt it, open the chat where it is running and press Esc there. Restoring a snapshot disables all saved rules. Save a new rule to use it again.

### Automate work

In a Workers chat, enter `/automation Fix the parser and test malformed inputs` and choose **Start work**. Review the objective and Git commit once. Save the rule, then use **Run once** or set a timer. Each occurrence starts an independent Run with a fresh leader. The leader receives the objective without chat history. In **Auto**, the agent can run commands, edit files and delegate as your OS user without asking about each tool. Use trusted objectives and repositories. The ordinary review, audit and gate still apply. Automatic publication is off by default.

**Start work** tracks the Run here. **Start work in a new chat** gives each Run a separate Workers chat and returns a passive gate result to the original chat. Use `/work` in the execution chat to inspect progress and handle decisions. The card contains the objective, checked commit and check count. It cannot start a turn. A changed Git HEAD blocks new work until you save a rule for the new commit. Revoking a rule prevents new starts, further result deliveries and new uses of its automatic publication grant. A Run that already started has its own stop controls. An external action already accepted may still finish.

To grant publication when you save the rule, include `--publish` before the goal. For example, enter `/automation --publish ready Fix the parser and test malformed inputs`. The review shows the GitHub repository and publication mode. The fetch and push URLs must identify the same repository. Fleet targets its default branch.

| Mode | What Fleet may do after the gate passes |
| --- | --- |
| No flag | Keep the work local unless you separately authorize publication. |
| `draft` | Publish a draft PR. |
| `ready` | Publish a PR for review. |
| `merge` | Publish a ready PR and monitor it for an automatic squash merge. |

Automatic merge requires a confirmed PR creation receipt, independent approval of the current head and successful checks. If the receipt is missing, inspect GitHub before acting. Fleet will not take over a matching PR. For a rule-created Run, failed checks or requested changes pause the monitor for review. External feedback cannot start a new coding task. A result card reports the gate outcome. Check the PR for publication and merge status.

### Scheduled automation

Save a read-only or work rule in a Workers chat first. Enter `/schedule 60`, pick the rule and review **Enable timer** to run it hourly. The interval can be 1–10,080 minutes. The first occurrence is due one interval after confirmation. **Cancel** is selected first. Each scheduled occurrence can incur model charges.

The local Runtime stays available after you close Fleet. In the original chat, open `/automation` to see the next due time, latest outcome and last admission. **Pause timer** prevents further scheduled turns while leaving manual runs and already queued turns available. **Revoke rule** also cancels waiting turns. To change an interval or check, revoke the rule and save a replacement.

If the Runtime exits or the machine restarts, the timer shows **Offline here**. Another Fleet installation may still be running the timer. **Pause timer** stops further scheduling across installations. Choose **Resume timer** to reconnect using the current environment. Reopening the source or execution chat recovers an admitted Run that never received its first wake. Resuming a timer recovers committed work, records missed intervals as skipped and resumes on the original cadence. It never runs a backlog of missed checks.

An optional check can prevent an unnecessary model call. For example, to run only when the tracked working tree has no unstaged changes, enter

```text
/schedule 60 {"clean":["git","diff","--quiet"]}
```

Review the exact command and Git commit. Use one named array of arguments. Fleet runs the command directly in the project as your OS user, without a Fleet identity, with a 30-second timeout. **The command can modify files and access your environment.** Choose a trusted program and keep credentials out of the arguments and output. Only exit code 0 admits the scheduled action. A failure or timeout records a skip. A changed commit blocks the checked turn. The check pins HEAD, while files in the working tree can still change. **Run once** skips this check.

The prompt never includes command output. Fleet retains the latest private stdout and stderr previews per rule under `~/.coding-fleet/automation-logs/`, up to 64 KiB each. Wait for running checks to finish before restoring a snapshot.

### Team tasks

For a team task, open a repository with Git 2.38+ and at least one commit. If you just made the first commit, start a fresh Run with `/new GOAL`. Earlier chats remain available as conversations.

> /new Fix duplicate orders. Split the API and UI work, test concurrent retries and get an independent review. Keep the changes local.

A **Run** gives one objective to a **leader** who can assign and review tasks. Use `/new GOAL` to start one, or `/new` alone to open a blank chat. From a blank chat, an addressed instruction such as `@leader Fix checkout` or `@claude Fix checkout` also starts a Run. Selecting a multi-repo project or requesting publication routes the first message to a Run. Each new Run starts fresh agent sessions, even if you reuse a name like `@backend`.

### Permissions

Before sending your first message in a new chat, Fleet asks you to choose how to handle agent permission requests. Use **↑↓** and **Enter** to save and send. **Esc** returns to your draft before anything is sent. Agents can edit files, run commands and spend quota.

- **Ask me** is selected first. Review permission requests in chat. For a Run, leader requests also appear in `fleet gates`. Choose **Allow once** or **Reject**. The turn timer pauses while you decide. Live Codex, Claude Code and ACP support this flow. Fleet handles the leader’s own plain Fleet commands automatically. Codex wraps commands in a shell, so it asks about each one. A background turn that cannot ask refuses the request.
- **Auto** allows agents to act without waiting for your approval. Managed Codex has full access and headless Claude bypasses permission prompts. Use this only with trusted agents and code. [Trust boundaries](design.md#what-does-fleet-trust)

Fleet remembers your choice in `~/.coding-fleet/orchestration.db` for new chats across projects. To change the saved choice, use `/permissions` in a blank chat and confirm the new setting on your next message. Start with `fleet --permissions ask` or `fleet --permissions auto` to override the choice for that launch. Existing Conversations and Runs keep their own policy. Standalone terminals use the native CLI’s settings. The `fleet run` and `fleet init` subcommands still default to `auto`.

When a live Codex thread starts or resumes, Fleet checks the working directory, sandbox mode and approval policy reported by Codex. If Codex refuses the thread or cannot confirm those settings, Fleet keeps the message pending. Check the workspace and native configuration before retrying.

### Agent support

Every adapter passes the offline suite against a stand-in CLI. Its tier says how far a real CLI has exercised it. `/agents` shows support tiers. `fleet doctor` and `/doctor` also show the CLI version each adapter was checked on.

| Tier | What was checked with the real CLI | Agents today |
| --- | --- | --- |
| **Supported** | A session recalled an earlier turn, per turn and in a live session where the agent has one. | None yet |
| **Preview** | The CLI answered Fleet's opening exchange. No model was called. | Codex, Claude Code |
| **Experimental** | Nothing. Only stand-in tests ran. | Gemini CLI, Antigravity, Pi, OpenCode, Kimi, Qwen, Cursor |

Try a small task first whenever doctor suggests it: on an Experimental agent, or when your CLI is a different version from the one checked. An agent moves up a tier when the [live smoke test](development.md#optional-live-smoke-test) passes against its real CLI and the result is recorded in its adapter.

Over ACP, Gemini CLI needs release 0.68.0 or newer. Fleet refuses an older one when the session opens and names the release it found. If Gemini asks you to sign in, run `gemini` in a terminal first, then send the message again.

## Multi-repo projects

For one change spanning a front end and a back end, open `fleet` in their shared **non-Git parent folder**. For example, open `~/shop` with Git clones at `~/shop/web` and `~/shop/api`. Each repository needs a commit.

1. In a blank chat, enter `/project`. Toggle the repositories and choose **Apply**, or enter `/project web,api` directly. Use `/project -` to clear the selection.
2. Send one request, for example “Add pagination to the orders API and update the table to use it.” Fleet creates a task folder under `~/fleet-worktrees` with a separate Git worktree for each selected repository. Each starts at its own local HEAD on the same new `fleet/…` branch name. Uncommitted changes stay in the original directories.
3. The same native agent works from the task folder. Use `!git -C web status`, `/diff api` or `/diff` to choose a repository. Each diff includes changes since the starting commit and lists untracked files. Use `/project` to see the task path and branch. Reopen the Run with `/resume` from the parent. If a checkout moves or changes branch, Fleet pauses new turns and task shell commands. You can still inspect intact repositories with `/diff`. Restore the original checkouts before resuming.

For automation, run `fleet run "Add pagination" --members web,api --permissions ask` in the parent. Inspect the task directory with `fleet status -f RUN --json`. If you use a launch key, retry with the same members in the same order.

**What gets included.** Fleet lists direct child directories with a real `.git` directory. Select up to 16 repositories with simple names containing letters, digits, dots, underscores and hyphens, starting with a letter or digit. Symlinks, nested scans, other linked worktrees and loose parent files are excluded. Without a selection, the usual folder chat runs directly in the parent. A working directory alone does not sandbox a native agent. Only use trusted repositories. In Ask mode, Fleet can automatically approve message files for its own commands only inside the verified task folder.

**Review and delivery.** Each repository keeps its own commits and PR. A project chat has no shared audit or publication grant. For Fleet-governed delivery start a separate Git Run in each repository and review its exact commit. Keep task paths and branches intact while the conversation is in use. After finishing, save all changes in every repository before removing any worktree with Git. Fleet keeps task files when a dashboard closes.

The shared folder and per-repository review follow [Orca’s task folders](https://github.com/stablyai/orca/blob/d2cd5e3a10c133e381974976598e84d557c89ee4/docs/site/content/docs/model/multi-repo-projects.mdx).

## Chat commands

Type `/` to browse available actions. Pending decisions appear first. Use `/help` for the full list. Use **↑↓** to choose and **Enter** to confirm. In a shell, use the [CLI reference](#cli-reference).

| Conversation | What it does |
| --- | --- |
| `/new` or `/new Fix checkout retries` | Open a blank chat or start a Run with the given goal. `/clear` also starts fresh and keeps previous work available in `/resume`. |
| `/project web,api` | Choose repositories for a [multi-repo task](#multi-repo-projects). Omit the names to open the picker or inspect an active task. |
| `/rename Checkout retries` | Rename this thread. Use `/rename` alone to edit the title. The Run ID stays the same. |
| `/mode` | In a blank chat, choose Self or Workers for future Conversations. |
| `/schedule minutes [check JSON]` | Set a recurring timer for a saved Workers rule. |
| `/automation [--publish MODE] [instruction]` | Save a read-only rule or start work in an independent Run. Review, run once or revoke a rule. |
| `/work [goal]` | Review and start a linked Run, or choose a Run or proposal when no goal is supplied. |
| `/follow MESSAGE` | Choose the linked Run and confirm a message to its leader. |
| `/answer MESSAGE` | Select an open leader question and reply to that question. Tool approvals stay in the Run. |
| `/fix` | Choose a linked PR and request repair after Fleet checks its head, review, CI and remaining repair budget. |
| `/workspace` | Switch to a saved workspace. Press Tab for sessions grouped by tool. Ctrl+X W opens the same picker while you are writing. |
| `/resume` | Search saved Conversations and Runs. Tab cycles through **This workspace**, **This project** when available and **All** in your local profile. |
| `/activity` | Open recent work across the local profile, with pending decisions first. |
| `/agents` | Switch conversations or choose an installed agent. In a blank chat, **Auto** lets Fleet choose. Agents that require a model ask for it here. |
| `/login claude` | Check sign-in status and start native sign-in if needed. Omit the agent to see installed tools and their status. |
| `/model` | Before the first message, set the selected agent’s model and reasoning effort where supported. Existing Runs keep their settings. Use `/new` to start fresh. |
| `/permissions` | Choose permissions again on your next message in a blank chat. |
| `/usage` | Compare agent limits, project and global token history. Esc returns to chat. |
| `/doctor` | Check sign-in, embedded terminal support, workspace access and Git readiness. |
| `/help` | Show commands and keyboard shortcuts. |
| `/quit` | Leave Fleet. Managed work can continue. Aliases include `/exit` and `/q`. |

| Team and terminals | What it does |
| --- | --- |
| `/diff` | Inspect a worker’s worktree or choose a project repository. Use `/diff web` to open one directly. Esc returns to that conversation. |
| `/decide` | Reopen a pending question. Use ↑↓ or a number to select an option, then Enter to submit. Esc defers it. |
| `/storage` | Manage [backups, archived conversations and disk space](#storage-and-recovery). |
| `/notify` | Set up [Run alerts](#notifications) and [PR requests](#existing-pr-requests), manage contacts and check notification history. |
| `/attach` | Reconnect to the selected agent, observe a busy turn or resume an idle session. |
| `/fork backend` | Branch a supported session in a separate worktree. Omit the name for the current agent. |
| `/ps` | Select a background terminal or local command. Press **Enter** to view it or **s** to request a stop. Check the target, select **Stop** and press **Enter**. |

### Usage

Switch `/usage` tabs with **←/→**, **Tab**, **Shift+Tab** or **1–2**. Press **?** for shortcuts. **Esc** closes help, leaves chart focus or returns to chat.

- **Overview** shows what each agent reported on its latest attempt. Token details cover the last call, turn or session as labeled. Bars show context and account usage. Agents can share limits. Account windows use the latest native Codex or Claude report for that attempt. Remaining percentage comes from reported utilization, never token totals. Reset times come from the native timestamp, shown in local time with a countdown at page opening. A past reset needs a new report before showing a balance. **?** means unavailable.
- **Statistics** charts native agent and Fleet token usage. Press **r** to cycle through 7, 30 and 365 days, **g** to group by agent, model, role, Run, provider or (in Global) project, and `[` or `]` to inspect the previous or next day. The four largest groups have distinct marks. Smaller groups share a mark and remain separate in the list. Press **Enter** or **z** to focus the chart and use **←/→** to select a day. **h/l** mirror the arrows and **j/k** scroll down/up. Press **m** to cycle through models and back to all models. Scroll down for activity, streaks and model shares. Narrow terminals show the latest weeks of the heatmap. Totals cover the full range. **~** marks a configured model when the agent did not report the actual model.

On **Statistics**, press **s** to switch between **Project** (the current workspace) and **Global** (local projects, including sessions outside Fleet). Global statistics start with a project ranking. Each scope remembers its own grouping while the panel is open. The calendar totals show today, this week starting Monday, this month and this year. The chart range is independent. You can open `/usage` in an empty folder without creating a Run.

History counts reported tokens, not money or context occupancy. For completed call reports, a native total takes precedence over its breakdown. Codex input already includes cache reads. Claude and Pi report cache separately. Live Codex follows the CLI’s input and output counter increases, ignoring repeated snapshots and synthetic context-window totals. On resume without a baseline it takes the first reported call, never the previous session balance. Host-supplied native counts are only as accurate as the host's report.

Fleet reads the default local histories under `~/.codex/sessions`, `~/.codex/archived_sessions`, `~/.claude/projects` and `~/.pi/agent/sessions`, plus OpenCode’s `~/.local/share/opencode/opencode.db` in read-only mode. Custom locations and other tools’ external sessions are outside this scan. Global Statistics shows the latest native quota report when available. Check its timestamp before relying on it, especially after account changes.

Each response counts on its local date. For matching sessions, native records take precedence over Fleet attempt totals. Unmatched Fleet attempts use their recorded tokens and local start date. External sessions appear as **External** under role. Use **g** to inspect them. Missing data can make totals incomplete. Records without a matching session ID cannot always be reconciled.

Press **Shift+R** in Statistics to refresh history and clear the model filter. Reopen `/usage` to refresh Overview. The private, rebuildable cache at `~/.coding-fleet/usage-v1.json` stores file checkpoints, usage metadata (including local directories and session IDs) and reported limits. It excludes conversation text and credentials. No provider requests are made.

### Sign-in

Sign-in support depends on the installed CLI. Fleet can start native authentication for Codex, Claude, agy and Pi. For Pi, choose the provider too. **Ready** means the provider can be used. It does not identify the active account. If the status is **Unknown**, check it in the native CLI. Use the native CLI directly to sign out, switch accounts or sign in with an unsupported version.

Signing in leaves paused tasks untouched. To resume, check the account in the native CLI, select the task in Command Center and press **r**. Fleet checks the saved attempt and session. If they don’t match, [inspect recovery options](../skills/fleet/references/fleet.md#recover-and-resume).

## Work with agents

Whoever's conversation is open gets what you type. At an empty prompt press **←** to browse the team in Command Center. **↑↓** previews each conversation, **Enter** opens the highlighted one with the cursor in its prompt, and **→** or **Esc** returns to the one you left. Use **Tab** or **Shift+Tab** to switch between **All** and **Needs you**. Each conversation keeps its own draft and reading position, and an unread mark stays until you open the conversation.

Use **Ctrl+X W** to leave a draft in this window and switch workspaces. Search by name or path, then press **Enter** to open or **Esc** to cancel. The picker remembers the last open thread in each root. Browsing leaves read markers alone. If the destination changed or cannot connect, Fleet keeps the current thread. Managed work continues while you are away. Use `/ps` to reconnect to a terminal after returning. Wait for an inline `!` command to finish or stop it in `/ps` before switching. Launch permission overrides remain in effect. A draft started with `--publish` still starts a Run when you return, with automatic publication disabled.

With a draft or a native terminal open, use **Ctrl+X A** to focus Command Center. Press **?** to see available actions for the highlighted row.

| In Command Center | Action |
| --- | --- |
| **t**, **l**, **d**, **i** | Inspect task details, logs, worktree changes or the Run inbox. **Esc** returns to the list. |
| **g** | Answer a pending decision with text or an option number. |
| **a** | Reconnect, observe or resume the highlighted session. |
| **s**, **r** | Stop or resume a managed attempt. Confirm with **y** or cancel with **n**. |
| **p**, **u** | Open or refresh the Run’s pull request. |
| **b** | Pin or unpin the list on wide terminals. |

The prompt names the recipient, such as `Message @backend…`. The line under it says what a message does: it starts a ready task, waits for a working agent's next checkpoint, or waits for a stopped agent to resume. Your message is marked **waiting** until the agent reads it. An agent that ends its turn without reading it does not pass, and resuming it delivers the message. A finished or reviewing task is read only.

You can also type `@` to see teammates and installed tools. Use **↑↓** to choose and **Enter** to open.

| At the Fleet prompt | Action |
| --- | --- |
| `@backend Test retries after a timeout` | Send a message to an existing worker. A busy worker reads it at its next checkpoint. |
| `@backend` or `@leader` | Switch conversations. |
| `@claude` | Open Claude Code in a native terminal. Press **Ctrl+X** then **F** to return to Fleet. |
| `@claude Investigate checkout` | Give Claude a managed task. This can start a new Run. |

An existing teammate takes priority over a tool with the same name.

### Return to a native terminal

Open Fleet in the same workspace and type `/ps` to find a shell started in Fleet Web. Select **Shell** by PID and press **Enter** to attach. If a phone lost its connection, wait up to 15 seconds for its writer lease to expire. Press **Ctrl+X F** to detach. To end the shell, select it in `/ps`, press **s** and confirm. Other Devices with terminal access can reconnect to the same shell.

A standalone CLI like `@claude` keeps running when you quit Fleet. Reopen Fleet in the same checkout on the same machine, then type `@claude` again or select it with **←** or `/ps`. Only one Fleet window can control it at a time.

Use `fleet attach backend --run NAME` in a terminal, or select the worker and press **a** in Command Center. Fleet reconnects to its existing terminal, shows progress for a running task, or resumes a confirmed idle session. In chat, use `/attach` for the current agent.

Press **Ctrl+X J** in a worker chat to enter a supported native CLI session or switch back. The worker stays reserved for its original Run until the CLI exits. Use `fleet --resume ID` and `/ps` to return. Avoid opening the same session in a second CLI. Use `/new` for a fresh conversation.

To explore an alternative with the saved conversation, use `/fork` or `/fork backend` (from a shell, `fleet fork backend --run NAME`). Codex, Claude and Pi open an independent terminal at the source checkout’s committed HEAD. Uncommitted edits stay behind. Press **Ctrl+X F** to return and use `/ps` in the same Run to reconnect.

Exit the CLI or use `/ps` and press **s** to close a terminal. To stop a managed task, select it in Command Center and press **s**. Fleet checks the worker’s files on release and flags changes for inspection. Find retained fork checkouts with `git worktree list`.

## Shortcuts

| Shortcut or command | Action |
| --- | --- |
| **←** at an empty prompt, or **Ctrl+X** then **A** | Focus the agent list. **Enter** opens a conversation. **→** or **Esc** returns to your draft. |
| **Ctrl+G** in the list | Group tasks by status or agent. |
| **F2** when shown | See who needs an answer or who's working. Use `/decide` to reopen a question. |
| **Tab** while busy | While the agent is working, type a follow-up. Press **Tab** when **Tab to queue message** appears. The message waits for the next turn. |
| **Ctrl+O** | Expand or collapse tool details. |
| **Ctrl+R** | Search previous prompts and shell commands. |
| **Ctrl+V** | Paste a screenshot. **Backspace** after `[Image #1]` removes it. |
| `!git status` | Run a local command. Its output stays out of the model's context. |
| **Esc** when prompted | Interrupt the current reply. In a Conversation the next queued message starts automatically. Run workers keep running. |
| **Ctrl+T** | Open the transcript. Use **F3** to search. |
| **?** at an empty prompt | See more shortcuts. |

Image paste uses the clipboard on the machine running Fleet. Sent images stay in the Run directory. Live Codex and Claude leaders receive images directly, as do other agents that support image input over ACP. Other routes receive local file paths.

## Notifications

Fleet defaults to desktop alerts for all five events. **Automatic alerts are quiet while any Fleet dashboard has that Run open.** Checking a Run from a paired phone leaves alerts active. A test sends immediately, even with the dashboard open.

Open `/notify` → **Channels** and choose a service. Settings apply across repositories. Each service has one saved destination, a contact list when supported and its own switch for automatic alerts.

**Upgrading from separate alert and PR settings?** Set up your destinations and contacts again. The new channel list starts with desktop alerts enabled.

- **Webhook URL** saves a bot address. Telegram uses **Bot URL** and local scripts use **Command**. Saving a new address leaves automatic alerts off. Replacing an address preserves its current on/off setting. Fleet hides pasted URLs and excludes `/notify` from prompt history.
- **Send test** sends one message to the selected saved destination, even when paused. It does not mention contacts or change which channels are enabled.
- **Enable** adds the channel to automatic alerts. **Disable** pauses those alerts and keeps the address and contacts. Desktop alerts can stay on alongside other channels.
- **Contacts** maps names to IDs for [PR requests](#existing-pr-requests) on supported bot URLs. These requests still require explicit confirmation, even if automatic alerts are enabled.
- **Remove** deletes the saved destination and contacts after confirmation.

Back in `/notify`, **Events** applies to every enabled channel. Press **Enter** to toggle events, then **Save events** to apply or **Esc** to discard changes.

- **History** shows up to 100 recent attempts across projects, including tests. It shows local time, channel, purpose and outcome. A PR entry includes the number and request type. `submitted` means a local process was launched. `sent` means a successful exit or service acknowledgement. `failed` indicates rejection or a local error. `unconfirmed` means the result is unknown. Check the destination before sending again.

The shell command `fleet notify` uses the same settings. For example, to hear about decisions, blockers and PR outcomes in Slack, set `SLACK_WEBHOOK_URL` in your shell and run these commands.

```sh
fleet notify --channel=slack "$SLACK_WEBHOOK_URL"
fleet notify test slack
fleet notify enable slack
fleet notify events decision,blocked,delivery
fleet notify
```

Saving a destination never sends a test. Run `fleet notify test slack` to test Slack, `fleet notify disable slack` to pause it or `fleet notify off` to pause all automatic alerts. Your saved destinations and contacts stay available.

### Channels

Both commands accept `--channel=NAME` or the channel name as the first argument. In the shell examples, set the variable to the full URL from your bot settings. Inside Fleet, use **Channels** to keep the URL hidden while you paste it. Direct arguments to `/notify` are visible as you type.

| Destination | Shell example |
| --- | --- |
| Desktop on macOS or Linux (requires `notify-send` on Linux) | `fleet notify enable desktop` |
| Feishu / Lark (飞书) bot webhook | `fleet notify --channel=feishu "$FEISHU_WEBHOOK_URL"` |
| DingTalk (钉钉) robot webhook | `fleet notify --channel=dingtalk "$DINGTALK_WEBHOOK_URL"` |
| WeCom (企业微信) group robot webhook | `fleet notify --channel=wecom "$WECOM_WEBHOOK_URL"` |
| Slack incoming webhook | `fleet notify --channel=slack "$SLACK_WEBHOOK_URL"` |
| Telegram Bot API | `fleet notify --channel=telegram "https://api.telegram.org/bot${BOT_TOKEN}/sendMessage?chat_id=${CHAT_ID}"` |
| Custom integration | `fleet notify --channel=command '/absolute/path/to/notify.sh'` |
| Disable alerts | `fleet notify off` |

The four webhook channels POST the service’s text JSON format. If your bot requires a keyword, use `Fleet`. Telegram uses `sendMessage` and requires `chat_id`. For a signed request or a different payload, use a trusted script. Fleet runs it with `sh -c` and supplies `FLEET_NOTIFY_TITLE`, `FLEET_NOTIFY_BODY`, `FLEET_NOTIFY_RUN` and `FLEET_NOTIFY_REPO`.

**Treat webhook URLs as secrets.** Fleet encrypts saved URLs and custom commands in a dedicated SQLite table. The local key is `~/.coding-fleet/credentials/notify.key` (0600). Protect it separately from database backups. Anyone with both files, including processes running as your user, can recover destinations. If the key is missing, restore it or remove all encrypted destinations and configure them again. Old plaintext settings are ignored. Remove old copies and rotate exposed credentials. Alerts can contain questions, replies and worker reports. Choose a destination allowed to see that content.

### Events

| Event | When Fleet alerts you |
| --- | --- |
| `decision` | Someone requests a human decision. |
| `blocked` | The leader becomes blocked, excluding a manual stop. |
| `done` | A worker reports success or failure. |
| `waiting` | A reply arrives for you and the Run is quiet. |
| `delivery` | PR follow-up merges, closes, fails or exhausts repairs. |

`events` replaces the list. Each state change sends at most one alert, using the first matching enabled event above. Use this command in Fleet to restore all events.

```text
/notify events decision,blocked,done,waiting,delivery
```

For a temporary override, launch `FLEET_NOTIFY=off fleet` or `FLEET_NOTIFY="slack:$SLACK_WEBHOOK_URL" fleet`. The environment overrides automatic alerts for this session and keeps the event filter. Tests from the menu and shell always target the selected saved address. Check `fleet notify` for the active source. Use `unset FLEET_NOTIFY` before launching to return to saved settings.

## Storage and recovery

Open `/storage` to check usage, make a backup, browse archived or imported conversations and preview cleanup. In the shell, use `fleet storage status` or `fleet storage --help`. These controls are local to the host.

### Back up and restore this profile

The Runtime checks for a due backup while it is running. It saves a verified SQLite snapshot under `~/.coding-fleet/backups/` about once a day and keeps seven automatic generations. If Fleet was closed, it checks again when started. Manual and safety snapshots remain until you remove their folders. Store a private copy off the machine for disaster recovery.

```sh
fleet storage backup
fleet storage backups
fleet storage restore BACKUP-ID --confirm
```

Replace `BACKUP-ID` with an ID from the list. **Restore replaces the shared database for every project in this OS profile.** Close dashboards, finish active work and resolve pending decisions first. Fleet validates the local backup, saves a safety snapshot and restores within one transaction. A snapshot marked `historyOnly` contains unsettled work. Use it for reading history. Fleet tries to capture another automatic snapshot when work settles.

If the database is missing, stop Fleet and preserve any remaining WAL and SHM files separately before restoring. Recheck your notification destinations and agent permissions after a rollback.

Keep the original project and Run directories. The snapshot covers SQLite, including settings, message contents, audit records and encrypted notification destinations. Preserve the notification key separately. Git checkouts, attachments, logs, native agent sessions and Remote pairings are stored outside SQLite. Keep backups private even after deleting a conversation.

### Read history on another machine

Run `fleet storage backup` on the source host. Transfer the resulting `orchestration.db` privately. Choose the destination workspace before importing. The import collects user-facing chat messages from **all projects** in that snapshot into the selected workspace.

```sh
fleet storage import /path/to/orchestration.db
fleet storage imported
fleet storage read SAVED-ID
```

Imported conversations are read-only. Repeating the import skips existing messages. Imports cannot start agents, resume native sessions, authorize tools or publish changes. Use Fleet Remote to continue working on the original host.

### Archive and clean up

Use `/storage archive NAME` from a different chat or a blank dashboard. Find the exact name with `fleet list`. Archiving hides the conversation from the standard list, resume picker and Remote. Choose it in **Archived conversations** to show it again.

```sh
fleet storage archive NAME
fleet storage archived
fleet storage unarchive NAME
fleet storage archive NAME
fleet storage delete NAME --confirm
fleet storage clean
fleet storage clean --confirm
fleet storage compact
```

Delete requires an archived name or an imported `SAVED-ID`. Let work settle across the profile so the safety snapshot can be restored. It takes a safety backup and removes the selected database history, including associated task and audit records. It leaves files and native sessions on disk. Cleanup previews completed notification records older than 30 days. Only `--confirm` removes them. Fleet never expires chats based on age. Run `compact` during quiet periods with free space for SQLite to rebuild the database.

## Leave and return

Name the thread with `/rename Parser cleanup` before leaving. Use `/quit` to leave managed work running. A new `fleet` opens a blank chat. Type `/resume` to pick a saved Conversation or Run. For Runs you can also use `fleet list` and `fleet --resume ID` from the shell.

Windows using the same installation and profile [share a Runtime](design.md#how-windows-share-a-runtime). Each window keeps its own drafts and selection. If you lose the connection after sending a message, check the saved conversation before sending it again. The Runtime may already have accepted it.

**Reopening a Run doesn't restart a stopped agent.** If a worker looks stuck, inspect it first. Replace `backend` with its task name. Add `--run NAME` to select a specific Run.

```sh
fleet status backend
fleet logs backend
fleet diff backend
```

If the process died but still appears active, run `fleet recover backend` to reconcile local records. This uses no model tokens. After inspecting the changes, use `fleet resume backend` to continue a confirmed session. This can use quota. See [recovery and handoff](../skills/fleet/references/fleet.md#recover-and-resume) if the session is unavailable.

## Open a pull request

Each developer tests its own change in its own worktree. Delivery does not rely on that report. Ask the leader to integrate the changes, run the required checks and request independent review. In the repository, run `fleet gate` to see whether the current commit passed. If it fails, resolve the reported issue before publishing.

With an authenticated GitHub CLI and a dedicated branch on the target repository's `origin`, run `fleet pr create --draft` to push the verified commit and open a draft PR. Use `fleet pr checks` to inspect CI. You decide when to merge.

### Delivery report

`fleet report` says what the branch commit rests on. Open the **review** conversation in Fleet to read the same report there.

```text
| Commit | `e47288415c01…` on `fix/paytwice` |
| Status | Ready · gate passed for this commit |
| Checks | tests passed |
| Review | pass by codex (openai) |
| Developers | api: claude (anthropic) `04cf6378`, button: claude (anthropic) `ddffa046` |
| Independence | Reviewer is from another vendor than the developers |
| Publication | Not authorized · fleet pr allow |
```

**Status** is the one thing still in the way, or where the commit has got to once nothing is. The evidence belongs to the commit that was audited. After another commit the report reads **Evidence is stale** and names both commits. `fleet pr create` opens the PR with this report unless you pass `--body`, and records on whose authority it was published. The report reads what the audit and the gate saved. Only `fleet gate` decides whether a commit may be published.

### Existing PR requests

`fleet pr create` only publishes. Ask the leader “提 PR 后，用飞书请老王帮忙 Review” or “Ask Ada in Slack to merge #42 if ready”. Fleet shows the channel, recipients, request and verified link. Select **Send** within 90 seconds. Cancellation, timeout or a changed PR head stops the send.

In a Run, explicit shell commands **send immediately**. Omit the PR for the Run’s linked PR, or supply a number or URL from the same repository. The default request is review. Merge requests require a non-draft PR.

```sh
fleet pr notify --channel=feishu --mention=老王 --request=merge
fleet pr notify 42 --channel=slack --mention=Ada,Lin
```

Use the same bot URL for PR requests and [Run alerts](#notifications). You can send a confirmed PR request while automatic alerts are paused.

1. Open `/notify` → **Channels** → **feishu** → **Webhook URL**. Paste the group bot URL in the hidden field. Saving makes no request.
2. Open `/notify` → **Channels** → **feishu** → **Contacts** → **Add contact**. Enter `老王`, then the matching Feishu Open ID. Select an existing name to replace its ID or remove it.
3. To check connectivity, open **Channels** → **feishu** → **Send test**. This contacts the saved group without mentioning anyone. Verify the group before sending PR details.

Replacing a webhook keeps aliases. Removing the channel deletes them. Changing the channel or its contacts invalidates pending requests for that channel.

For automation, you can supply the following environment variables before launching Fleet. Setting either variable overrides the entire saved group for PR requests. Supply both together. A partial override fails closed. Channel tests use saved addresses. Never paste credentials into chat or commit them.

```sh
export FLEET_FEISHU_WEBHOOK="$FEISHU_WEBHOOK_URL"
export FLEET_FEISHU_MEMBERS='{"老王":"ou_example"}'
```

| Channel | Environment variable prefix | Endpoint | Member value |
| --- | --- | --- | --- |
| `feishu` | `FLEET_FEISHU_` | Feishu or Lark group bot | Open ID starting with `ou_` |
| `slack` | `FLEET_SLACK_` | Slack incoming webhook | Member ID such as `U123ABC` |
| `telegram` | `FLEET_TELEGRAM_` | Telegram Bot API `sendMessage?chat_id=ID` | Username without `@` |
| `dingtalk` | `FLEET_DINGTALK_` | Group robot URL with `access_token` | User ID |
| `wecom` | `FLEET_WECOM_` | WeCom group robot URL with `key` | User ID |

Append `WEBHOOK` and `MEMBERS` to the prefix. For group requests, use named aliases only. Unknown names cancel the request. The bot posts to the group. A successful response does not confirm that anyone read the message. Check the `notification` result before sending again. Fleet never retries automatically or changes GitHub review or merge status.

For a local reminder omit `--mention`. Use `--channel=desktop` or `--channel=command` for a trusted script saved through `fleet notify --channel=command COMMAND` and enabled with `fleet notify enable command`.

### Automatic follow-up

For unattended follow-up, start a managed Run with `fleet run "Fix login" --publish merge`. Fleet checks its ready PR every minute for up to seven days. Failed CI or new findings trigger up to three repair rounds. If GitHub or the network is unreachable, Fleet tries again. If the monitor dies, Fleet starts it again within about a minute, or when you next open the Run after a restart.

A merge conflict with the base branch needs you. Merging the base in would bring changes from outside the plan, which the audit refuses. Fleet alerts you and shows the PR under **Needs you**. Once you change the PR branch yourself, its commit is no longer the audited one, so follow-up ends and you finish the PR on GitHub.

Squash merge requires a passing local gate, successful CI, approval from someone other than the author on the latest commit, no outstanding review requests or unresolved threads, and a clean GitHub merge status. Fleet mentions the assignees (or author) on merge or exhaustion. When repairs run out, press **F2** to find the PR under **Needs you**. Review it manually. After closing or merging it on GitHub, refresh the PR in Command Center with **u** to clear the reminder.

Use `fleet pr pause` to stop follow-up, `fleet pr follow --retry` to resume after a pause or error, and `fleet status` to see progress.

## CLI reference

Use these commands in a shell for automation, inspection and recovery. Run `fleet --help` for common commands and a grouped index. Use `fleet COMMAND --help` for arguments and examples, `fleet pr create --help` for action-specific flags and `fleet --version` for the installed version. Examples use `backend` as a task name. Replace uppercase placeholders with actual values.

**Which Run?** Use `fleet list` to find the saved name. Add `--run NAME` to Run operations when more than one exists, for example `fleet status backend --run run-1234abcd --json`. Use `--repo PATH` to target another checkout.

Each linked Git worktree lists and opens the Runs started there. Use the original checkout to resume a Run. Run names and launch keys are unique within a workspace. Two workspaces can use the same name. In the dashboard, use `/resume` and press Tab to search across workspaces.

[Setup and Runs](#setup-and-runs) · [Workers](#workers-and-sessions) · [Messages](#messages-and-decisions) · [GitHub](#checks-and-github) · [Native hosts](#native-host-commands)

### Setup and Runs

| Shell command | Use |
| --- | --- |
| `fleet` or `fleet --agent claude --permissions ask` | Open a blank chat with automatic or explicit agent selection. |
| `fleet --resume 1234abcd` | Reopen a saved chat by Run name, full ID or eight hex digits. |
| `fleet tui` | Open the roster, using the latest available Run when several exist. |
| `fleet doctor` | Show the same diagnostics as `/doctor`, including GitHub access. Add `--agent agy --transport acp` to probe ACP. |
| `fleet discover` | List agents. Use `fleet discover --models --agent pi` for a model catalog. |
| `fleet notify` | Inspect [channels and event filters](#notifications). |
| `fleet update` | Install the latest stable release. |
| `fleet skills remove`, `fleet skills link` | Remove the Fleet skill from installed agents or link it again. The choice holds across updates. |
| `fleet run "Fix checkout retries"` | Start a managed goal. Reuse the same `--key` on retries to avoid duplicate starts. |
| `fleet list` | List this repository’s Runs. |
| `fleet status` | Show team progress. Add a task name for details or `--watch` for a live view. |
| `fleet history` | Inspect private Run state and audit evidence. Keep the output local. |

### Fleet Remote

On a signed-in Tailscale host, run `fleet serve --tailscale` in your project. In a second terminal, run `fleet pair --qr --allow read` and scan the QR. See [Tailscale setup](remote.md#pair-a-phone-with-tailscale) for prerequisites. For manual routing, run `fleet serve --workspace PATH` and issue a code with `fleet pair --allow read`. Manage access even while offline with `fleet pair devices` and `fleet pair revoke DEVICE_ID`. Ctrl+C stops the foreground Server. See [phone setup and optional grants](remote.md) before connecting another device.

### Workers and sessions

| Shell command | Use |
| --- | --- |
| `fleet attach backend` | Reconnect, observe or resume. Omit the task for the leader. |
| `fleet fork backend` | Open a separate native conversation at committed HEAD. |
| `fleet dispatch backend` | Launch a planned worker. Add `--wait` to wait for its result. |
| `fleet logs backend --tail 20` | Read recent output. Use `--follow` to stream it. |
| `fleet diff backend` | Inspect the patch and untracked filenames. |
| `fleet stop backend` | Stop the managed attempt. |
| `fleet recover backend` | Reconcile a dead process locally. Also accepts `leader` or `review`. |
| `fleet resume backend` | Continue a worker or use `fleet resume leader`. This can consume quota. |
| `fleet handoff backend --agent pi --summary "API done. Test retries."` | Transfer work to an authorized replacement when eligible. Inspect changes first. |
| `fleet cleanup backend` | Remove a clean, integrated task checkout. Adding `--retained` can discard uncommitted or ignored files in earlier checkouts. |

### Messages and decisions

| Shell command | Use |
| --- | --- |
| `fleet send backend --message "Test timeouts"` | Send guidance. Add `--require-ack --key retry-1` for a tracked instruction. |
| `fleet send leader --note "Tests running"` | Active worker only. Report progress without waking the leader. |
| `fleet inbox --limit 10` | Read recent history. Use `--pending` to inspect outstanding items. |
| `fleet inbox --id ID --json` | Inspect one message without claiming or acknowledging it. |
| `fleet inbox --take` | Claim eligible messages by priority (urgent, high, normal), oldest first within each priority. |
| `fleet ack ID [ID ...]` | Acknowledge processed events together. Questions need a reply. |
| `fleet inbox --take --ack ID1 --ack ID2` | Confirm processed messages and claim up to 50 more in one transaction. |
| `fleet ask "Retry once?"` | A worker waits for the leader or adds `--human` to ask the user. |
| `fleet ask --owner --key api "Which API?"` | A linked leader can leave a question in the Conversation before planning and end its turn. |
| `fleet gate --audit-id ID --rationale TEXT` | A linked leader can include a short explanation with a passing code audit. The explanation is for display only. |
| `fleet reply ID --message "Retry once"` | Answer a worker’s question. |
| `fleet gates` | List human decisions. |
| `fleet gates create backend --message "Keep compatibility?"` | Request a decision. Repeat `--option LABEL` to offer choices. |
| `fleet gates resolve ID --message "Yes"` | Record a human answer. This does not authorize publication. |
| `fleet wake` | Ask the managed leader to process pending events. |

### Checks and GitHub

| Shell command | Use |
| --- | --- |
| `fleet verify --base main --worktree` | Inspect paths and policy, including local changes. Replace `--worktree` with `--head HEAD` for committed changes only. |
| `fleet audit` | Run required checks and independent review. Use `--design` for a plan review before work starts. |
| `fleet approve --commit SHA --reason "Approval record"` | Record actual human sign-off for a protected commit after a passing audit. |
| `fleet gate` | Check whether the current commit has the required evidence. |
| `fleet report` | Show the [delivery report](#delivery-report) for the branch commit as Markdown. Add `--json` for the fields. |
| `fleet repair --plan fixes.json --commit SHA --reason "Timeout failure"` | Add repair tasks within the original scope and approved routes. |
| `fleet pr` | Inspect the associated PR and its head. |
| `fleet pr allow --draft` | Authorize the managed leader to publish once for this audit, target and draft mode. |
| `fleet pr notify 42 --channel=feishu --mention=Ada` | Request [review or merge](#existing-pr-requests). Add `--request=merge` to ask Ada to merge. |
| `fleet pr create --draft` | Push the verified commit and open or update a draft PR. Omit `--draft` to create a ready PR. |
| `fleet pr open` | Open the PR in your browser. |
| `fleet pr checks` | Show the latest GitHub checks. |
| `fleet pr fix` | Request a local repair for failed checks or requested changes outside automatic follow-up. |
| `fleet pr pause` | Pause automated PR repair and merge. |
| `fleet pr follow --retry` | Restart an authorized follow-up after a pause or error. |

### Native host commands

These are for a host coordinating its own native workers. See the [host workflow](../skills/fleet/references/fleet.md) for the plan format and evidence requirements.

| Shell command | Use |
| --- | --- |
| `fleet init plan.json` | Pin a trusted plan, task scopes and checks. |
| `fleet claim backend` | Reserve the native task’s worktree and obtain its instructions. |
| `fleet brief backend` | Refresh instructions. Use `fleet brief review` for a native reviewer. |
| `fleet bind backend --session REF --brief ID` | Record the session after the worker confirms the brief ID. |
| `fleet finish backend --session REF` | Accept the scoped commit. For a managed external worker use `fleet finish backend`. |
