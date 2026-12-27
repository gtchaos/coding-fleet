## Your agents. One terminal.

Coordinate workers, switch between native agent terminals and pick up where you left off, all from Fleet.

**Upgrading from v0.3.1?** Running `fleet` now opens a fresh chat. Your saved work is still there. Type `/resume` to search by title or goal, or run `fleet list` and `fleet --resume ID` from your shell. Use `/team` in place of `/roster`.

Three more things behave differently:

- **Plans no longer add a testing agent.** Each developer writes and runs the tests for its own change. A leader adds a `verify` task only when the work needs dedicated testing. Independent review and the pinned checks on the final commit are still required.
- **Checks can install their dependencies.** Add a `setup` object to the plan or to `.coding-fleet.json`, such as `{"dependencies": ["npm", "ci"]}`. Fleet runs it in the audit checkout before the pinned checks. Update Fleet everywhere before you commit one, because v0.3.1 rejects a policy file that has `setup`.
- **`--permissions ask` asks.** A request from a live Codex, Claude Code or ACP leader appears as a pending decision with **Allow once** and **Reject**. The turn waits for you and its time limit stops meanwhile.

### Try it in Fleet

- Check installed agents with `/agents`, sign in through a supported CLI with `/login` and choose a model for a new chat with `/model`.
- Press **←** at an empty prompt to see who’s working and who needs you. Browse with **↑↓** to preview each conversation and press **Enter** to open one. Its prompt names who you’re writing to, such as `Message @backend…`, and what you type goes to that agent.
- Type `@backend Test checkout retries` from anywhere to message an existing worker, then `@leader` to return. A message sent while a worker is busy is delivered before its task can finish.
- Type `@claude` to open Claude Code. Press **Ctrl+X** then **F** to return to Fleet. Reopen Fleet in the same checkout and type `@claude` to reconnect while the terminal is running.
- Use `/attach` to observe a busy worker. Use `/fork` with Codex, Claude or Pi to explore another approach in a separate worktree at committed HEAD.
- Run `!git status` locally. Its output stays out of the model’s context. Press **Ctrl+R** to search history or **Ctrl+O** to inspect a turn’s tool calls.

### Optional PR follow-up

Only use `fleet run "Fix checkout retries" --publish merge` if you want Fleet to publish a PR and squash merge it automatically. Fleet can request up to three repair rounds. The latest commit must pass the local gate and CI, earn independent approval and have no unresolved review threads.

To ask for a review in a Feishu group once a new PR exists, tell the leader who to mention, or use `fleet pr create --notify=feishu --mention=Ada,Lin`. [Set up the group bot](https://github.com/gtchaos/coding-fleet#feishu-pr-review-requests) first. The message is sent once and never changes whether the PR was published.

Run `fleet pr pause` to pause follow-up. The new `delivery` notification event reports the outcome while you’re away.

### Install or update

Existing release users can run `fleet update`. For a first install on macOS or Linux, you’ll need Node.js 24+, curl and tar. Sign in to a coding agent for chat. Team worktrees and delivery require Git 2.38+ and a first commit.

```sh
curl -fsSL https://github.com/gtchaos/coding-fleet/releases/latest/download/install.sh | sh
fleet --version
fleet doctor
```

Open a trusted folder and run `fleet --permissions ask` to decide on each request yourself. A background turn that cannot ask refuses instead. Bare `fleet` defaults to automatic permissions.

Run `fleet doctor` to see each agent CLI’s version and how far Fleet was checked against it. The installer links the Fleet skill for the agents it finds and names them. Install with `FLEET_SKILLS=skip` to decline, or run `fleet skills remove` later.

### Fixed

- An agent no longer runs on when the process controlling it is killed. `fleet stop` and its time limit keep working, and a live leader’s agent ends with its host.
- A CLI or ACP agent that resumes a different session than the one Fleet asked for gets no message. The leader waits with `Session conflict`.
- A live turn can no longer be ended by an earlier turn’s late events, and a turn that runs out of time is over before the next one starts.
- `fleet stop` twice, a failed state write and a host stopped during a turn no longer leave a session locked. A stop stays yours even if Fleet died before recording it.

[Commands and shortcuts](https://github.com/gtchaos/coding-fleet/blob/main/docs/guide.md#chat-commands) · [Notification channels](https://github.com/gtchaos/coding-fleet/blob/main/docs/guide.md#notifications) · [PR follow-up](https://github.com/gtchaos/coding-fleet/blob/main/docs/guide.md#open-a-pull-request)
