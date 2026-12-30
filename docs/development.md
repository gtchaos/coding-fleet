# Developing Coding Fleet

[Design](design.md) · [Glossary](glossary.md) · [Contributor guide](../AGENTS.md) · [User guide](guide.md)

Follow the [source setup](../README.md#development) first.

## Test locally

PRs and merges to `main` use local test results. Include the commands and results in your PR. Release builds run the full suite on Linux and macOS before publishing.

Run `npm run format`, then `npm run typecheck`, `npm run lint` and [choose tests for the change](../AGENTS.md#choose-tests-by-impact). For example, use `node --test tests/live.test.ts` for live session behavior. Run `npm test` for the full offline suite. `npm run lint` checks formatting as well, following the [code style](../AGENTS.md#code-style).

Tests use temporary Git repositories and simulated agents. On macOS, enable keyboard tests with `export FLEET_TEST_PTY_PYTHON="$(command -v python3)"` using Python 3.9 or later.

To measure cold chat startup locally, run the terminal regression with timing diagnostics:

```sh
FLEET_TEST_STARTUP_TIMINGS=1 node --test --test-name-pattern='a cold start keeps' tests/live.test.ts
```

The test measures launch to the first observed draft frame, then the Enter write to the first visible feedback (`Sending…` or `Queued`) and to the first observed `Queued` frame. The harness polls the screen about every 20 ms, so repeat runs and compare medians on the same idle machine. It uses an isolated profile and a simulated agent; it does not measure provider latency. The durations are diagnostics, not pass/fail thresholds.

Run the [B1 diagnostics](rfcs/0003-chat-schema.md#schema-v7-workload) one at a time on an otherwise idle machine. Each uses a fresh temporary profile. The Conversation workload uses a simulated Codex process, verifies each streamed and stored reply and fails on missed p95 targets. `--reopen` waits for host exit between replies. The portable TypeScript build shares compiled modules across fresh Conversation hosts of the same Runtime. To measure startup without that cache, prefix the last command with `NODE_DISABLE_COMPILE_CACHE=1`.

```sh
node scripts/long-run.ts
node scripts/conversation-load.ts
node scripts/conversation-load.ts --reopen
```

To repeat the JavaScript comparison, compile the same workload with the npm settings in a separate output directory. This leaves the release package untouched.

```sh
mkdir -p dist
cat > dist/tsconfig.load.json <<'JSON'
{
  "extends": "../tsconfig.npm.json",
  "include": ["../bin/**/*.ts", "../src/**/*.ts", "../scripts/conversation-load.ts"],
  "compilerOptions": { "outDir": "./load" }
}
JSON
node node_modules/typescript/bin/tsc -p dist/tsconfig.load.json
cp package.json dist/load/
cp -R skills dist/load/
node dist/load/scripts/conversation-load.js --reopen
```

## Architecture diagram

Edit the [text diagram](design.md) directly in Markdown. Keep it aligned in a monospace font. For the [README](../README.md#how-it-works), edit the [Graphviz source](images/architecture.dot) and render the PNG from the repository root.

```sh
dot -Tpng -Gdpi=192 docs/images/architecture.dot -o docs/images/architecture.png
```

Preview both diagrams and commit the PNG with its source.

## Crediting other projects

For design influences, link the project in [Acknowledgements](../README.md#acknowledgements). Link to specific upstream examples in the relevant design notes.

When adapting code, identify the upstream revision and the affected files in [third-party notices](../THIRD_PARTY_NOTICES.md). Preserve the original copyright and license notices. For a bundled dependency, check the locked version and the files that ship in the archive. Include any required notices missing from the package and verify the installed files with `node --test tests/release.test.ts`.

## Optional live smoke test

**These commands use your signed-in account and may incur charges.** Choose one. The [smoke test](../scripts/smoke.ts) uses a temporary repository and up to four turns to verify that a per-turn session and, where the agent has one, a live session can recall a random identifier. It prints the CLI version to record as the adapter's `checked` entry. That entry alone sets the adapter's [tier](guide.md#agent-support), so record it only from a run you made. Rerun it for every Supported agent before a release and after its CLI changes.

```sh
node scripts/smoke.ts --live --agent claude
node scripts/smoke.ts --live --agent agy --model "$GEMINI_MODEL" --transport acp
```

For Antigravity, set `GEMINI_MODEL` to a model reported by `fleet discover --models --agent agy --transport acp`.

To check only a Conversation, the [two-turn test](../scripts/smoke-conversation.ts) uses a temporary Fleet profile and project. It sends a random identifier and checks recall. With `--workers`, it also checks for a structured proposal without a Run or a file change. Each invocation can consume up to two paid prompts. The selected CLI may retain its native session. Use a configured account and run only with permission. This test does not qualify an adapter for a support tier.

```sh
node scripts/smoke-conversation.ts --live --agent claude --workers
node scripts/smoke-conversation.ts --live --agent pi --provider "$PI_PROVIDER" --model "$PI_MODEL"
node scripts/smoke-conversation.ts --live --agent agy --transport acp --model "$GEMINI_MODEL"
```

For agy, choose the model from ACP discovery. A name listed by `agy models` may be absent from ACP. If agy locates its login through `HOME`, use a temporary launcher named `agy` first on `PATH` that restores the original `HOME` only for the native CLI and executes its absolute path. Leave Fleet's temporary home in place and keep credentials out of the fixture.

## Release

Merging to `main` leaves the stable release unchanged. To ship a tested commit, update the version in both package files and the [release notes](release.md). Run **Actions → Publish Fleet → Run workflow** on `main` with the matching tag, such as `v0.3.1`. Alternatively, push that commit to the matching `publish/v0.3.1` branch. Use only one trigger.

If GitHub cannot allocate an Arm Mac, select `macos-26-intel` when dispatching a new release run. Both platforms still run the full suite. The default and publish branches use `macos-latest`.
