## Your agents. One terminal.

Coordinate workers, switch between native agent terminals and pick up where you left off, all from Fleet.

**Upgrading from v0.3.1?** Running `fleet` now opens a fresh chat. Your saved work is still there. Type `/resume` to search by title or goal, or run `fleet list` and `fleet --resume ID` from your shell. Use `/team` in place of `/roster`.

### Try it in Fleet

- Check installed agents with `/agents`, sign in through a supported CLI with `/login` and choose a model for a new chat with `/model`.
- Press **←** at an empty prompt to see who’s working and who needs you. Type `@backend Test checkout retries` to message an existing worker, then `@leader` to return.
- Type `@claude` to open Claude Code. Press **Ctrl+X** then **F** to return to Fleet. Reopen Fleet in the same checkout and type `@claude` to reconnect while the terminal is running.
- Use `/attach` to observe a busy worker. Use `/fork` with Codex, Claude or Pi to explore another approach in a separate worktree at committed HEAD.
- Run `!git status` locally. Its output stays out of the model’s context. Press **Ctrl+R** to search history or **Ctrl+O** to inspect a turn’s tool calls.

### Optional PR follow-up

Only use `fleet run "Fix checkout retries" --publish merge` if you want Fleet to publish a PR and squash merge it automatically. Fleet can request up to three repair rounds. The latest commit must pass the local gate and CI, earn independent approval and have no unresolved review threads.

Run `fleet pr pause` to pause follow-up. The new `delivery` notification event reports the outcome while you’re away.

### Install or update

Existing release users can run `fleet update`. For a first install on macOS or Linux, you’ll need Node.js 24+, curl and tar. Sign in to a coding agent for chat. Team worktrees and delivery require Git 2.38+ and a first commit.

```sh
curl -fsSL https://github.com/gtchaos/coding-fleet/releases/latest/download/install.sh | sh
fleet --version
fleet doctor
```

Open a trusted folder and run `fleet --permissions ask` to limit automatic approval. Some agents decline requests without a prompt. Bare `fleet` defaults to automatic permissions.

[Commands and shortcuts](https://github.com/gtchaos/coding-fleet/blob/main/docs/guide.md#chat-commands) · [Notification channels](https://github.com/gtchaos/coding-fleet/blob/main/docs/guide.md#notifications) · [PR follow-up](https://github.com/gtchaos/coding-fleet/blob/main/docs/guide.md#open-a-pull-request)
