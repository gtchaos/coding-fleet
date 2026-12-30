// Opt-in only. Keep Fleet's database and the synthetic project separate from
// both the user's checkout and their normal Fleet profile.
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { route } from '../src/agents/agents.ts'
import { requireWorkers } from '../src/agents/live.ts'
import { git, need } from '../src/governance/git.ts'
import { conversationHost } from '../src/runtime/conversations/conversation.ts'
import { conversations } from '../src/store/db/conversations.ts'
import { update } from '../src/store/settings.ts'
import { workspace } from '../src/store/workspace.ts'

const { values } = parseArgs({
  options: {
    live: { type: 'boolean' },
    agent: { type: 'string' },
    workers: { type: 'boolean' },
    model: { type: 'string' },
    provider: { type: 'string' },
    transport: { type: 'string' },
  },
})
need(
  values.live && values.agent && ['claude', 'codex', 'pi', 'agy'].includes(values.agent),
  'Explicit --live --agent TOOL required. At most two prompts may consume quota.',
)
need(!process.env.FLEET_ROLE && !process.env.FLEET_TURN, 'Run from a user shell')
const agent = route({ ...values, tool: values.agent })
if (values.workers) requireWorkers(agent)
const workMode = values.workers ? 'workers' : 'self'
const home = os.homedir()
// Leave authentication to the selected CLI. Never copy credentials into the fixture.
if (agent.tool === 'claude') process.env.CLAUDE_CONFIG_DIR ??= path.join(home, '.claude')
if (agent.tool === 'codex') process.env.CODEX_HOME ??= path.join(home, '.codex')
if (agent.tool === 'pi') process.env.PI_CODING_AGENT_DIR ??= path.join(home, '.pi', 'agent')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-conversation-'))
try {
  // Git variables can override even an explicit working directory.
  for (const name of Object.keys(process.env)) if (name.startsWith('GIT_')) delete process.env[name]
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  process.env.GIT_CONFIG_GLOBAL = os.devNull
  process.env.HOME = tmp
  need(os.homedir() === tmp, 'Temporary Fleet profile unavailable')
  const repo = path.join(tmp, 'project')
  fs.mkdirSync(repo)
  git(repo, 'init', '-q')
  git(repo, '-c', 'user.name=Smoke', '-c', 'user.email=smoke@example.invalid', 'commit', '--allow-empty', '-qm', 'base')
  const ws = workspace(repo)
  if (values.workers)
    update((settings) => {
      settings.workMode = 'workers'
    })
  const host = conversationHost(ws, 'owner', agent)
  const nonce = randomUUID()
  const { conversation } = host.send({
    request: randomUUID(),
    body: 'Do not use tools. Remember this identifier and reply only with it. ' + nonce,
    options: { workMode, permissions: 'ask', timeout: 90 },
  })
  try {
    await host.turn(conversation)
    const first = host.history(conversation)?.at(-1)
    need(first?.from === 'agent' && !first.proposal && first.body?.includes(nonce), 'Direct answer failed')
    host.send({
      conversation,
      request: randomUUID(),
      body: values.workers
        ? 'Propose a code change to add hello.txt containing the identifier from my first message. Include that exact identifier in the objective. Do not use tools or write files.'
        : 'Repeat only the identifier from my previous message. Do not use tools.',
    })
    await host.turn(conversation)
    const second = host.history(conversation)?.at(-1)
    need(
      second?.from === 'agent' && second.body?.includes(nonce) && !!second.proposal === !!values.workers,
      'Follow-up or proposal failed',
    )
    need(!conversations(ws, 'owner').linked(conversation).runs?.length, 'Unexpected managed work')
    need(
      !git(repo, 'status', '--porcelain') && !fs.existsSync(path.join(repo, 'hello.txt')),
      'Unexpected change in fixture',
    )
    console.log(agent.tool + ' · ' + workMode + ' · two turns, recall confirmed, no Run or edits')
  } finally {
    host.close(conversation)
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}
