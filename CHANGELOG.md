# Coding Fleet changelog

## v1.0.0 — 2027-01-01

- **Breaking upgrade from v0.8.0 and earlier.** Start with a fresh Fleet profile. Schema 20 cannot open earlier databases or restore their snapshots. Keep your previous profile and backups with the matching build. See the [upgrade instructions](README.md#install).

- Switch workspaces with `/workspace` or Ctrl+X W. Keep drafts in this window, browse sessions by tool and find pending decisions in `/activity`. Tab in `/resume` searches the current workspace, its Project when available or the whole local profile.

- After `git init`, a newly paired Git Device can no longer read or continue earlier folder Conversations. Local history stays available. Fleet rejects queued Git Device messages addressed to those earlier chats.

- Run lists, lookups and launch retries now respect the checkout that started the Run. Use `--repo PATH` to select that checkout. Separate workspaces can reuse Run names and launch keys.

- **Device registry format 2.** New Git pairings and the first authenticated request from an existing Git Device pin its checkout’s Git directory. Existing permissions and expiry stay unchanged. Reconnect each Git Device to resume its queued work. Older builds cannot read the converted registry. Pair again on a fresh profile. See the [Server upgrade notes](docs/remote.md).

- Web shows the paired checkout. A Device sees only the Runs and linked chat items available to that root. Saving a workspace keeps the same running shells. Older Daemons without root checks keep local access until they exit.

- Runs store their files under the global Run ID. Keep using `--run NAME` or `-f NAME` to select a Run.

- Plans can omit `branch` for an independent `fleet/<run-id>/integration` branch. An explicit integration branch cannot be claimed by another Run.

- New worker branches use `fleet/<run-id>/tasks/<task-id>` and new multi-repository task branches use `fleet/<run-id>/project`. Fleet also uses the Run ID for new worker checkout parents and independent forks. Existing branches and checkouts stay in place. Use the recorded branch and path in `fleet history --json` instead of constructing them from a Run name.

## v0.8.0 — 2027-01-01

- **Breaking upgrade from v0.6.x or v0.7.0.** Start with a fresh profile. Schema 1 and its snapshots stay with the old build. See the [upgrade instructions](README.md#install) before replacing Fleet. In-place upgrades start at schema 13.

- Ordinary chat now starts a Conversation. Use Self for direct work or Workers to delegate linked Runs. Save [Automations](docs/guide.md#automate-work) to run an objective manually or on a schedule.

- **Workspace upgrade preview.** Open `/doctor` or run `fleet doctor` to inspect saved work before workspace ownership changes. Finish pending decisions and queued work, restore missing mounts and check conflicting Git locations. Close older Fleet processes before the v18 Store upgrade. It preserves the original project folder and ordered task checkouts. Keep a backup with its matching build.
- In the upcoming ownership update, Run names will be local to a workspace. Sibling checkouts will no longer share short names. Devices will keep their existing permissions and target. Git access will require a matching checkout before Fleet records new evidence. A phone cannot verify saved work for you. An incompatible Terminal Daemon may require finishing existing shells first.

- **Terminal access now includes every independent shell in the workspace.** Review existing Device grants before upgrading. Revoke untrusted Devices and stop old shells and native panes using the build that owns them before switching Terminal Daemon protocols. Reconnect to workspace shells through [`/ps`](docs/guide.md#return-to-a-native-terminal) or another authorized Device. Disconnecting or revoking a Device leaves the shell running.

- Native panes now share the Terminal Daemon with independent shells. Reopen a detached pane with `/ps` after a Runtime restart. Before upgrading, finish old panes with the Fleet version that owns them. The v15 Store upgrade waits for unresolved attachments to be released and keeps saved work in place.

- [Fleet Web](docs/remote.md#use-more-than-one-host) now connects only to the site that served it. Remove `--allow-page-origin` and `--page-origin` from launch and pairing commands. For a Host previously accessed through another site, open its own page, pair there and revoke the unused Device on that Host. Stop unused shells separately.

- [Fleet Server](docs/remote.md) replaces `fleet remote` with `fleet serve` and `fleet pair`. Pair each old Fleet Remote device once when switching to Fleet Server. Use `fleet pair --qr --allow read` for the previous Observe access. Bare pairing provides status only.

- **Permission change.** New `fleet pair --allow-all` invitations grant every capability and the workspace Agent policy, including full OS account access. Use `--allow read,chat,create,decision,stop` to keep the previous scope. Existing Fleet Server grants keep their permissions across updates and renewals.

## v0.7.0 — 2026-12-28

- [Storage and recovery](docs/guide.md#storage-and-recovery) adds daily SQLite backups, local restore, portable read-only history, conversation archiving and cleanup. Open `/storage` for usage and backups.

- Install Fleet globally with npm from the GitHub release asset `coding-fleet.tgz`. Run `fleet skills link` to add the skill to installed agents.
- A leader no longer waits in its shell for `fleet audit` or verification checks. They run in the background and wake the leader with the result, so a shell or turn time limit can't cut them off.
- A leader cut off by a provider outage or a time limit, or whose background process died, continues the same session after 10 seconds, then 1 and 5 minutes. After that it waits for you. Sign-in, quota and session problems still stop at once. `fleet stop leader` also works during the pause.
- A leader that ends its turn with a step left that only it can take gets one reminder. Before, the Run stopped without a word.
- Automatic PR follow-up survives GitHub and network errors, restarts its monitor if that dies and lasts seven days instead of one. A merge conflict now alerts you.
- When the process running a worker, its checks or an audit dies, Fleet wakes the leader even with no dashboard open. `fleet status` now shows a dead audit or launcher as stale.
- A finished worker's result is no longer lost when another task's checkout holds the Run for more than 10 seconds or the Runtime dies while taking it.
- Workers get their leader's attention while the dashboard shows a page or a dialog, or is suspended. A question or a dead worker that a leader turn ignores is offered once more. An answer that comes after `fleet ask` timed out still reaches the worker.
- `fleet finish` leaves a merge you are resolving alone. It used to abort it. It can also be repeated after an interruption.
- A checkout that a Git hook refused, or that was never recorded, no longer blocks its task with `Worktree collision`.
- Processes that a worker or a check leaves running end with it, before Fleet records the result.
- A task out of attempts no longer holds a slot or stops independent tasks.
- Archiving and deleting a Run wait for running checks and for events its leader has yet to take.
- When `fleet remote serve` refuses `~/.coding-fleet/settings.json`, it now says whether the owner, the file permissions or the contents are the problem. For permissions it gives the `chmod` command to run.

## v0.6.1 — 2026-12-28

- **Set up alerts again after upgrading.** Fleet ignores old preferences in `~/.coding-fleet/settings.json`. Use that file only for host settings such as the gateway port and origin. Choose permissions again on your next new chat. Use `/notify` to configure Run alerts, which default to desktop. The Runtime saves both preferences in SQLite. Saved destinations are encrypted. Configure PR groups and aliases directly in `/notify`, test explicitly and inspect the latest 100 delivery attempts. Environment overrides remain available.

## v0.6.0 — 2026-12-28

- **Before upgrading from JSON storage**, finish active Runs with the old build. The shared local Runtime uses [SQLite](docs/design.md#what-survives-when-you-leave) across projects and does not import old Runs. Reopen a saved SQLite Run with `/resume`.

- Check a Run from a paired phone with [Fleet Remote](docs/remote.md). Pairing starts read-only. The host can grant chat, new conversations, ordinary decisions, one-time command approvals and stopping a specific attempt. Tailscale and Cloudflare Access can serve the same workspace with separate device grants.

- Switch Coding Fleet to the [MIT License](LICENSE). Release archives include [third-party notices](THIRD_PARTY_NOTICES.md).

- Use `/notify` to search channels, edit events, send a test or turn alerts off. The webhook field hides pasted URLs. Saving in chat leaves testing to you. The shell command `fleet notify` still tests a new channel immediately.

- Use `/agents` to switch conversations or select an agent, including **Auto** in a blank chat. Before the first message, `/model` opens the selected agent’s models and reasoning settings directly. Existing Runs keep their configuration.

- `fleet --help` fits an 80×24 terminal. It lists seven common commands first and groups the rest by purpose. Use `fleet COMMAND --help` for arguments and examples.

- Open [`/usage`](docs/guide.md#usage) for reported context and account limits in Overview. In Statistics, compare local token history over 7, 30 or 365 days. Press **s** to switch between this project and all local projects.

- Removed `/stop` and `/logout`. In `/ps`, highlight a terminal or local command and press **s** to stop it. Use `/login` to check status or sign in. Resume paused tasks with **r** in Command Center. Sign out in the native CLI.

- Removed `/team` and `/sidebar`. Press **←** at an empty prompt or **Ctrl+X A** to focus Command Center. Press **?** for task and PR actions or **b** to pin or unpin the list on wide terminals.

- Check installed agents and local storage when opening a blank chat. Before the first send, choose **Ask me** or **Auto** for new chats across projects. Explicit `--permissions` flags and saved Runs keep their own settings.
- Show relevant commands in the `/` menu and put pending decisions first. Open a worker’s changes with `/diff`, start fresh with `/clear`, and see adapter support tiers in `/agents`.

- Command Center and `fleet status` only suggest authorizing a PR when the repository has a GitHub.com `origin`. Local runs can finish without asking for publication.

- A leader that Fleet launched no longer repeats the task table in every reply. Command Center and `fleet status` already show it, and in a real run the seven-column table wrapped to four characters a cell in the chat pane.

- Tell the leader how to ask before a plan exists, and that an agent you name is authorized for the work you name it for. A real Codex leader had used its own ask-user tool, which reaches nobody in a background turn, and reported a request that no one could answer.

- Add a delivery report for the branch commit: the checks that ran, who reviewed it and with what verdict, who developed each task, whether the reviewer is from another vendor, how publication was authorized and what still blocks it. `fleet report` prints it as Markdown, `fleet status review` and the review conversation show it, and `fleet pr create` opens the PR with it unless you pass `--body`. Evidence recorded for an earlier commit is marked stale.

- Give each agent a support tier from how far a real CLI has exercised its adapter: **Supported**, **Preview** or **Experimental**. `fleet doctor`, `/doctor` and `/agents` show it, and `fleet doctor --json` reports `tier`. Codex and Claude Code are Preview today and every other agent is Experimental.

## v0.5.0 — 2026-12-27

- **Upgrade from v0.4.1** — Publish first, then request review with `fleet pr notify --channel=feishu --mention=Ada`. Remove `--notify-feishu`, `--notify` and `--mention` from `fleet pr create` in scripts.
- After automatic PR repairs run out, **Needs you** flags the leader once. Press **F2** to see which PR needs manual review.
- In the sidebar, press **→** to return to your original conversation and draft. **Tab** and **Shift+Tab** switch between All and Needs you.
- Select the alert destination with `fleet notify --channel=feishu URL` or `/notify --channel=feishu URL`. Existing settings and positional commands still work.
- Ask the leader to request review or merge of an open PR in Feishu, Slack, Telegram, DingTalk or WeCom. Local desktop and saved script reminders are also supported.

## v0.4.1 — 2026-12-27

v0.4.0 was prepared and never published. This release holds its changes too.

- Request a review in a Feishu group for a newly created PR. Only a confirmed new PR sends the message, once, and its outcome is reported apart from the publication (`feishu` in JSON). The webhook and member IDs come from `FLEET_FEISHU_WEBHOOK`, `FLEET_FEISHU_MEMBERS` and `FLEET_FEISHU_DEFAULT_MENTION`.
- Format the code with Biome. `npm run format` applies the style, and `npm run lint` and the release workflow check it. No behaviour changes.
- Refuse a live ACP session that loads as another one than Fleet asked for, as live Codex and Claude sessions already are. The requested ID used to hide the one the agent named.
- Keep a stop the user asked for when Fleet died before recording it. The attempt's stop marker now counts wherever a worker or leader attempt is settled, so no agent starts the task again.
- Take a running CLI for a resume only where its resume word puts the session: a flag's own value, or a subcommand's first argument after its options. A prompt that mentioned `resume` and the session ID used to block the session.
- Refuse a live session that is not the one Fleet asked for. A CLI that resumes another thread gets no message, and a Claude turn that answers under another session ID is not accepted. The leader waits with `Session conflict` and no background turn runs instead. Fleet used to continue in the other session while holding the lock of the first.
- Let only its own thread and turn reach a live Codex or ACP turn. An earlier turn's late completion or a thread the agent opened for itself could end the turn in progress or add to its answer.
- End a live agent when the leader's host is killed. The agent could stay alive with nobody able to reach it, and `fleet stop leader` and recovery were refused until it went.
- Let a host that is told to stop during a turn exit. It used to wait forever for the turn it had just closed, holding the session.
- Find `codex exec resume --json ID` and other outside resumes where options stand between the resume word and the ID.
- Release a session claimed for an attempt whose record could not be saved. The next try used to report `Session already controlled by Fleet`.
- Accept a repeated `fleet stop` for the same attempt. The second one used to fail with `EEXIST`.
- Stop adding a verification task to every standard or complex plan. A developer owns its change and its tests in one worktree. A leader adds a `verify` task when the work needs dedicated testing. Independent review and the pinned checks on the final commit stay required.
- Run pinned checks as the project's own programs, without the Run's agent identity. A project whose tests run Fleet used to see the reviewer's role and fail with `Worker cannot coordinate`.
- Pin `setup` commands in a plan or in `.coding-fleet.json` to prepare a fresh checkout, such as installing dependencies. Fleet runs them before the pinned checks and shows them to each developer with the checks. An older Fleet rejects a policy file that has `setup`.
- Use a verification task's results in the audit when the same checks passed on the same commit, and do not run them twice.
- Remove the audit's checkout when its code is unchanged, including ignored files such as installed dependencies. A checkout with ignored files used to stay on disk.
- Preview each conversation while browsing Command Center with **↑↓**. **Enter** opens the highlighted one and **Esc** returns to the one that was open, with its draft. Unread marks stay until a conversation is opened.
- Show no cursor in the prompt while Command Center has the keyboard, and keep the terminal's cursor on the highlight so an input method's candidates appear there. An unfocused prompt used to show a block cursor.
- Name the recipient in a worker's prompt, such as `Message @backend…`, and say under it what a message will do. A message typed in a worker's conversation now behaves like one addressed with `@`, including starting a ready task and reporting delivery.
- Keep a worker's turn from passing when a message sent to it while it worked was never read. Resuming the worker delivers it. Such a message used to stay waiting forever.
- Show each agent's CLI version in `fleet doctor` and `/doctor`, with how far a real CLI was checked: a session, the protocol's opening exchange or stand-in tests only. Doctor suggests a small task first when the installed CLI differs from the checked one.
- Name the agents the installer linked the Fleet skill for. Install with `FLEET_SKILLS=skip` to decline, or use `fleet skills remove` and `fleet skills link`. The choice holds across updates.
- Cover the live session in the optional smoke test and print the version to record.
- Lint with Biome through `npm run lint`. Release builds run it.
- Say so when a chat command that takes no argument is given one, such as `/team now`. Some of these lines used to reach the agent as a message.
- List `?` in the team view's key help.
- Ask before acting under `--permissions ask` in live sessions. A request from live Codex, Claude Code or an ACP agent becomes a pending decision with **Allow once** and **Reject**, answered in chat or with `fleet gates resolve`. Live Codex used to decline every request and live ACP to cancel it. The turn's time limit stops while you decide.
- End a live turn that runs out of time before the session takes another. Fleet asks the agent to stop and ends its process if it does not confirm within two seconds. A timed-out ACP turn used to keep running beside the next one.
- Answer at once when a session cannot be handed over. Attaching to the leader while a turn starts keeps observing it. It used to wait for that turn and every queued message with the keyboard locked.
- Keep an agent's time limit and `fleet stop` working after its controller is killed. A guard takes both over, so the agent no longer runs on with nothing able to end it.
- Wait for conditions in tests under one shared limit. Short fixed budgets could fail on a busy machine.

- Open Fleet, chat, resume and use native terminals without Git. Both doctor commands report sign-in, PTY support and Git readiness.

- Start with a blank chat. Use `/resume` or `fleet --resume ID` to return, and `/rename` to label a Run.
- Press **←** at an empty prompt to find agents. Send a task with `@name`, switch to a native terminal, reconnect to a running pane or fork a supported session in a separate worktree.
- Browse agents and models, open native sign-in, paste images and search prompt history with **Ctrl+R**. Run local commands with `!` without sending their output to the model.
- Inspect completed turns with **Ctrl+O**. Keep parallel and repeated tool calls, results and usage visible after a turn.
- Follow a PR through up to three repair rounds and receive delivery notifications. Automatic merge requires explicit authorization and passing checks.
- Keep the board responsive during Git polling. Remember each task’s scroll position. Select a pending decision by number and press **Enter** to confirm.
- Prevent noisy live agents from blocking on stderr. Run the offline suite on pushes to main as well as affected tests on pull requests.

## v0.3.1 — 2026-12-25

- Add `fleet notify` and `/notify` to choose how Fleet notifies you. `fleet notify feishu URL` sends to a Feishu or Lark bot webhook, and `dingtalk`, `wecom`, `slack` and `telegram` work the same way. The choice is saved for your user, outside any repository, and is tested as soon as you make it.
- Announce a task that finished or failed. `fleet notify events LIST` chooses which events are announced.
- Run only the tests a pull request can affect. A change to prose runs none, a changed test file runs alone, and any other change runs them all. A release still runs everything.
## v0.3.0 — 2026-12-25

- Use plain words in the dashboard. Your messages read `You · waiting`, `You · being read` and `You ✓`, and the title says what the Run needs in everyday terms. Commands and JSON keep their names.
- Show each working participant's latest step under its name in the chat's side column, when there is room.
- Notify the user when a Run waits for them and no dashboard has it open: a decision is needed, the leader is blocked, or a reply arrived with nothing left running. macOS and Linux desktops are supported. `FLEET_NOTIFY` takes a shell command for any other channel, or `off`.
- Summarize what happened while you were away when you reopen a Run: time away, worker reports, work in progress, the latest review and pending decisions.
- Put each leader reply after the message it answers. A message sent while the leader was busy used to sit above the reply to the one before it. A message still waiting is shown below the reply in progress.
- Show what a Claude tool call does, such as `$ npm test` or `$ Read src/add.js`, in place of the tool's name alone.
- Show `no plan yet` in the dashboard title for a chat without a plan. It used to read `planning required`.
- Keep the leader working after the dashboard closes. Its live session now belongs to a separate process that finishes the turn and any waiting messages before it exits. Closing used to interrupt the turn. `/new` leaves the previous Run working too.
- Make `fleet stop leader` end a live turn. It used to mark the leader stopped while the turn ran on.
- Fix a dashboard that could stay blank after returning from an attached CLI.
- Reopen the live session after a turn that ran elsewhere, so the leader does not answer from an old copy of the conversation.
- Replace the hand-written ANSI dashboard with [pi-tui](https://github.com/earendil-works/pi/tree/main/packages/tui) 1.11.0, the first runtime dependency. Only `src/tui` imports it, and the release archive ships it so installing still never runs npm. The chat composer gains multi-line editing, undo and slash-command completion, agent replies render as Markdown, and only changed rows are redrawn.
- Keep a multi-line paste together. Each line break used to act as Enter, so a pasted requirement was sent as several messages. A paste on the roster no longer triggers shortcuts.
- Keep line breaks in agent reports and in messages typed in the dashboard. `--message` stays one line.
- Fix the type errors that kept CI red since #92, and a dashboard test that had stopped passing meanwhile.
- Add local TUI Chat slash commands (`/quit`, `/exit`, `/q`, `/new [goal]`, `/attach`, `/roster`, `/help`) while passing unknown `/...` inputs (such as file paths or native agent commands) through untouched.
- Position and show the real terminal hardware cursor at the exact CJK/emoji-aware input caret in TUI Chat and inline prompts (replacing the fake `▏` glyph) so macOS/Linux IME candidate windows follow the cursor.
- Let users continue a paused (`userStopped`), interrupted, or `stale` leader directly by typing in TUI Chat instead of trapping them in `Read only` (while keeping autonomous wakes paused and hard blocks like `login_required`, `quota_exhausted`, `budget_exhausted`, and session conflicts strictly enforced). Fix `observe()` ignoring live-leader `{type:'session', sid}` log lines, interrupt active live turns on TUI `s → y`, and show clear stop/block notices instead of `[object Object]`.
- Add persistent warm leader sessions (`src/agents/live.ts`, `src/runtime/orchestration/live-leader.ts`) over `codex app-server`, `claude --input-format stream-json --include-partial-messages`, and ACP for instant, token-by-token streaming directly inside the TUI chat box with zero per-turn cold restarts. Bare `fleet` now opens directly into the live split-chat workspace (including on empty repos) so you can start typing immediately and switch across leader/workers with `Tab` or attach natively with `Ctrl+O`. Skip redundant resumed `fleet status` and user-chat `fleet ack` round-trips.
- Open the split live-chat workspace immediately when `fleet run` is invoked in an interactive terminal (while keeping `--json` and non-TTY invocations synchronous and scriptable).
- Upgrade the interactive workflow: add `fleet attach [TASK]` (and TUI `a`) to hand off directly into a confirmed native CLI session (`codex resume`, `claude --resume`, `agy --conversation`, etc.), keep an Orca-style team sidebar visible beside live chat on wide terminals, stream live running activity into both the split preview and chat with adaptive 400ms refresh, add cursor/paste editing to the chat composer, and eliminate redundant turn-1 leader ceremony (`cat fleet.md`, `fleet doctor`, `fleet discover`) while allowing read-only reviews without `fleet init`.
- Inject `FLEET_ROLE`, `FLEET_TURN` and `FLEET_NAME` into Codex subprocesses via `shell_environment_policy.set` so Codex shell commands retain their Fleet role and `fleet ack` succeeds. Stream live leader progress to stderr on TTY runs and format non-JSON `fleet run` output cleanly.
- Align Codex with `--permissions auto` (use `--sandbox danger-full-access` for non-review runs under `auto`, keep `--sandbox workspace-write` and its leader sandbox probe under `--permissions ask`, and keep reviewers `--sandbox read-only`).
- Run PR CI on `ubuntu-latest` only and move the macOS + Ubuntu matrix check to the `Publish Fleet` release workflow.
- Group and align `fleet doctor` output into Environment and Agents sections with terminal-native status styling, inline Codex leader-sandbox guidance, required flag hints and a single login/quota note.

- Include `--permissions` and `--publish` in `fleet run --key` request matching. Fail an ACP turn that replies while an unwithdrawn permission request is still pending (after cleaning up its gate), never count `usage_update` context occupancy as cumulative turn tokens, exclude `fleet send user` from leader progress, check `base` ancestry before caching integration reachability, and point a quota-blocked leader to `fleet handoff leader`.
- Show in `fleet status --json` why a task needs a person, as `attention`. The dashboard reads the same field. A Run started with `--publish` no longer hints at `fleet pr allow`.
- Split the store into persistence, plan, rules and view modules, and move the command contract from `src/tui` to `src/cli`. No behaviour changes.
- Answer ACP permission requests one at a time without holding back the agent's other output. Honour `$/cancel_request`: a withdrawn request is answered as cancelled and leaves no decision open.
- Make `fleet doctor` and startup name a Git older than 2.38 instead of failing later at `fleet finish`.
- Send a resumed leader the full rules again ten turns after it last had them, in case the agent compacted them away.
- Say that listing models over ACP opened a session in the agent. Report a lost install race as "Installation in progress".
- In the dashboard, answer a decision by typing the number shown beside an option. Move through a long roster with PgUp, PgDn, Home and End, and see the selected row's position.
- Keep the roster still while the selection moves inside it. Give a compact roster's spare width to the task name.
- Measure text by what a terminal draws. A joined or skin-toned emoji is one wide glyph, and a symbol such as ☁ is narrow without its emoji selector.
- Keep read positions in one `read.json` per Run instead of one empty file for every message read.
- Reuse the last parse of a running agent's log while the log has not grown, so a status refresh does not read it again.
- Let `fleet cleanup TASK` also remove the worktrees that earlier handoffs and repairs left behind. One that holds uncommitted or ignored files stays until a user runs `fleet cleanup TASK --retained`.
- Add `--permissions auto|ask` at startup, default `auto`. Under `auto` Fleet answers an agent's ACP permission request with its allow-once option for leaders and workers, and headless Claude runs with `--permission-mode bypassPermissions`. A command that runs Fleet inside a shell, behind `env` or chained with another command still goes to a person. `ask` keeps the earlier behaviour.
- Add `--publish draft|ready` at startup. It authorizes the leader to run `fleet pr create` once the gate passes, without a separate `fleet pr allow`.
- Let `fleet init` create the integration branch at the base when it is missing.
- Skip lines on an ACP agent's stdout that are not protocol frames instead of failing the turn. Classify an ACP error with code 401, or a login or quota message in its data, as `login_required` or `quota_exhausted`.
- Show the command in an ACP permission request when the agent puts only the tool name in the title. Poll for the answer every second in case the file watcher misses it.
- Answer every integration question of one `status` from a single Git listing. Many finished prerequisites cost one Git process per task and per dependency edge, enough to stall the dashboard's two-second refresh.
- Flag a blocked leader under Needs You in the dashboard, and let **s** settle a stale row as `fleet stop` does.
- Apply the three-in-a-row breaker consistently. Failed starts now report `budget_exhausted` and a user can continue with `fleet dispatch TASK --once`. An attempt that ends interrupted, unconfirmed, modified or mismatched counts, unless a user stopped it. `fleet repair` uses the same count.
- Reserve a worktree for `fleet dispatch` only after every check has passed. A refused dispatch no longer leaves a worktree and a used slot.
- Credit a leader turn as progress when one of its own work commands succeeds, such as dispatch, finish, reply, send or gate. Worker activity alone no longer clears the idle count.
- Treat an attempt whose controller died before recording the child PID as exited. It stayed `running` and refused stop, recover and resume until a reboot.
- Reclaim a write lock whose marker predates this boot, whoever holds that PID now. Drop the old PID symlink lock format.
- Show `stale` instead of `input_required` for a permission request whose process has exited, and refuse to record an answer for it.
- Stop automatic approval of `fleet init` and `fleet repair`. A plan names the check commands that audit later runs, so a person must see it.
- Seal an external worker's output with `git commit-tree` instead of `git commit`. A commit hook that rewrote files left the task unable to finish.
- Let `fleet finish` commit what an external worker left and bring the accepted commit into the integration branch, so the leader no longer runs `git commit` or `git merge`. A conflict changes nothing and is reported with `integrated: false`.
- Count only leader turns that change nothing toward the 8-turn limit. A turn that moves the integration head, a task, a review or the PR clears the count. A failed turn counts as idle.
- Let `fleet stop` settle an attempt whose controller and process group have already exited, instead of refusing and pointing to `fleet recover`. The attempt is recorded as a user stop.
- Send a leader the full rules once per session. A resumed session gets a short brief with the CLI prefix, progress and new events, and a pointer to the workflow file.
- Tell the leader to do only what a failed command prints and never to retry it on its own.
- Read `--message`, `--note`, `--summary`, `--reason` and `--body` from a file with `--message-file PATH` and its siblings, up to 64 KiB.
- Group `fleet --help` by run, worker, message, review and setup. No command is renamed.
- Fix automatic approval reading a flag's value as the command. `--message send gates resolve ID` was allowed as `send` while the CLI ran `gates resolve`. Flags are now read as the CLI reads them, and a repeated or valueless flag goes to a person.
- Stop a task after three failures in a row instead of after four attempts in total. Failed starts and failed, timed-out or empty attempts count. A completed attempt clears the count. `--once` from a user still grants one more.
- Stop `status` from briefly reporting `stale` for a worker that has just recorded its result and exited.
- Let `fleet dispatch TASK` reserve the worktree of a ready external task itself. `fleet claim` is now needed only for native tasks.
- Add an opt-in ACP channel for Gemini CLI with `--transport acp`. The CLI path stays the default.
- Allow once, without a human answer, a leader's ACP permission request that runs this Fleet's own CLI with a command from a closed list. Approval, resolution, publication, resume and any shell syntax still need a person.
- Turn a leader's ACP permission request into a human decision on the leader row. Permission answers no longer queue an event for the leader.
- Run agy over ACP by default. Set `--transport cli` or `"transport":"cli"` for its native CLI path. Existing plans that pin agy without a transport now use ACP.
- Treat agy's one-line quota and provider failure notices over ACP as failures instead of a completed turn, and recognize its `Authentication required` reply as a login pause.
- Turn a worker's ACP permission request into a human decision with the agent's own choices. The attempt timeout pauses while it waits.
- Add Kimi, Qwen Code and Cursor as ACP-only agents and let any adapter declare an ACP entry point, executable name and environment. Protocol fixtures only. Not yet verified against the real CLIs.
- Keep vendor, attempts, model and session columns in the wide split dashboard instead of falling back to the compact roster.
- Show a running row whose controller and process group have exited as `stale` with the recover command. Status still never changes state.
- Recover from four dead ends. Stream Claude events so a timed-out or stopped session stays resumable. Keep the leader timeout reason and allow a same-vendor restart when no session was confirmed. Reclaim a write lock whose owner has exited. Treat records from before the current boot as exited even when their PID is in use.
- Consolidate the CLI into 34 commands with shared flag validation and help. Use explicit `fleet run`, scoped PR and decision actions, and `status --watch`.
- Require Codex turn completion and reject Pi route drift across all roles.
- Preserve manual stops and login pauses. Allow a human to extend a depleted task budget by one attempt.
- Recover interrupted installs, reconcile Skill links and preserve orphaned releases.
- Check reviewer independence against implementation tasks and surface refreshed PR outcomes in status.

## v0.2.0 — 2026-12-23

- Distribute portable archives through manually triggered GitHub Releases. Verify SHA-256 before activating the CLI and linked skills. Run `fleet update` to install a newer stable version.

- Use strict TypeScript throughout the CLI, TUI, adapters and tests. Require Node 24+ and keep runtime dependencies at zero.
- Provide a fresh shell install with macOS command registration.

- Register native CLI adapters together and add opt-in ACP v1 for agy, including a handshake probe and targeted resume.
- Separate verification from write authority, support scoped repair after failed checks and verify transferred changes without rewriting them.
- Preserve login pauses and known resume targets across failed retries. Honor explicit Codex turn failures even on exit zero.

- Pause on login expiry for local sign-in and explicit resume. Quota exhaustion still allows a pinned alternative.

- Use `leader` for the coordinating role. Existing session IDs and mailbox history carry forward. Finish legacy tasks named `leader` before upgrading.
- Check task history and independent reviewer identity, require simplicity assessments and expose actionable progress.
- Add verification-only tasks, optional vendor scope, mandatory acknowledgements, bounded wake draining and quota-aware handoffs.

- Require explicit, audit-bound managed publication, inspect full Git history and pin required check commands.
- Record dispatch failures, honor approval vetoes, enforce Resume First and support reviewer handoffs.
- Check optional gh login, refresh PRs with `u`, report actionable checks exit codes and allow one explicit repair retry per head.

- Add optional GitHub CLI delivery, draft PRs, verified links, check summaries and explicit repair requests. Press `p` to open a linked PR for human review.

- Add `fleet doctor`, check managed startup permissions, and allow one user-requested `fleet resume leader` within the original turn budget.
- Require observed worker identity, exact resume confirmation and independent review evidence through the final gate. Validate restricted ephemeral Pi reviews separately.

### Coding Fleet

- Standalone CLI and runtime in `bin/` and `src/`, with one `fleet` skill for host integration.
- Install into `~/.coding-fleet` and use `.coding-fleet.json` for repository policy. Fresh installations only.

### Local event protocol

- Added structured worker outcomes, atomic inbox claims, explicit acknowledgements and keyed retries.
- Added task-scoped human decisions via CLI and TUI with optional choices and timeout-safe blocking.

### Leader and messaging

- Enter objectives from the TUI or CLI, select a local leader automatically or explicitly, and use the existing agent subscription.
- Added private per-fleet messaging, worker questions, replies, asynchronous dispatch and bounded event-driven turns with exact-session checks.
- The original host-driven workflow remains available without a managed leader.

### Node.js terminal edition

- New `fleet` CLI and interactive terminal dashboard with event evidence, task inspection, bounded stop and resume controls and read-only watch mode.
- Node.js 20+ and Git. No npm packages or build step. The installer links the executable and detected hosts.
- New plan format, private state directory and Node test suite. Finish old runs before upgrading. Legacy Python state and commands are not imported.
- Pin checks as argv arrays at init. Run independent review with `fleet audit` before `fleet gate`.

### Earlier Python preview

### Added

- Separate Session ID and Tokens columns in private progress reports. Brief status sums known task usage across retries and handoffs and flags partial coverage.

- Full task rosters through completion, with vendor, model and reasoning effort for workers and reviewers. Native settings are labeled as host reports.

- Antigravity CLI installation, discovery, Gemini workers, exact conversation recovery and independent commit review.
- Private task session references, early native binding and a targeted resume command with assignment and session checks.

- The host maps session labels to tasks, vendor icons, model and effort evidence, and last confirmed state. Use `status --brief` for a read-only local summary. Default JSON output is unchanged.

### Changed

- The host selects workers, checks accounts and model catalogs, publishes the authorized PR and monitors configured CI. Fleet still launches external workers for hosts with same-vendor subagents.
- `discover` only resolves paths. Use `status` in place of `report`. Per-attempt token observations remain available to the host. Peak and aggregate counters are removed.
- Fleet ends at the local `gate`. Removed the GitHub delivery module, PR snapshots, `deliver` and live sandbox publishing. The host handles optional publication and any configured checks.
- External feedback uses `repair --plan FILE --commit SHA --reason TEXT` after a passing audit. Repairs share the original scope and two-round limit. Recheck and review the new revision.
- Finish older runs before upgrading. Start new runs with a fresh fleet ID and state version 9.

### Fixed

- Cross-vendor planning checks reviewer availability before dispatch. The host confirms account access and model catalogs, including Pi and OpenCode routes.
- Verification retries retain the original checkpoint even when a failed verification changes files. External workers recheck the handoff tree before starting.
- A task shares four external launches across all workers. A failed resume leaves room for a fresh session on the same worker when budget remains.
- Recovery captures a separate, scope-checked snapshot for verification after coordinator interruption. The host must inspect recovered work.
- Native review rejects current and former worker IDs and recorded developer sessions, including after handoff.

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
- Automated tests use simulated CLIs. The [optional live tests](docs/development.md#optional-live-smoke-test) require authorized accounts and may consume quota.

### Install or upgrade

Follow the [installation guide](README.md#install) to pin this version. The one-line installer tracks `main`. Finish any earlier runs before updating and use a new fleet ID for state version 7. Existing branches and worktrees stay on disk.
