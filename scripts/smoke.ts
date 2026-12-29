// Explicit local opt-in only. Never send a repository or fixture to the agent.
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { execute, identified, invocation, observe, route } from '../src/agents/agents.ts'
import { openLiveSession, supportsLive } from '../src/agents/live.ts'
import { cliVersion } from '../src/agents/doctor.ts'
import { git, need } from '../src/governance/git.ts'
import type { Attempt, Launched, Tool } from '../src/types.ts'

const { values } = parseArgs({
  options: {
    live: { type: 'boolean' },
    agent: { type: 'string' },
    model: { type: 'string' },
    provider: { type: 'string' },
    transport: { type: 'string' },
  },
})
need(
  values.live && values.agent && values.agent !== 'native',
  'Explicit --live --agent TOOL required. Up to four prompts may consume quota.',
)
const agent = route({ ...values, tool: values.agent })
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-smoke-'))
try {
  git(dir, 'init', '-q')
  const nonce = randomUUID()
  let previous: Attempt | undefined
  for (const prompt of [
    'Remember this random identifier and reply with it only: ' + nonce,
    'Repeat only the random identifier from my previous message.',
  ]) {
    const attempt: Launched = {
      ...invocation(agent, previous),
      id: randomUUID(),
      log: path.join(dir, randomUUID() + '.log'),
    }
    Object.assign(
      attempt,
      await execute(
        [...attempt.argv, 'Do not use tools or files. ' + prompt],
        dir,
        attempt.log,
        90,
        undefined,
        process.env,
        attempt.acp,
      ),
    )
    const answer = observe(agent.tool, attempt)
    need(
      attempt.state === 'passed' && attempt.success !== false && identified(attempt) && answer.includes(nonce),
      previous ? 'Resume identity or recall failed' : 'Initial session or response failed',
    )
    previous = attempt
  }
  const checks = ['per-turn session']
  // The chat's leader keeps one process across turns. Check that path too where the agent has one.
  if (supportsLive(agent)) {
    const live = await openLiveSession(agent, dir, process.env, { auto: true, token: randomUUID() })
    try {
      const secret = randomUUID()
      for (const [i, prompt] of [
        'Remember this random identifier and reply with it only: ' + secret,
        'Repeat only the random identifier from my previous message.',
      ].entries()) {
        const turn = await live.turn('Do not use tools or files. ' + prompt, {}, 90000)
        need(
          turn.ok && turn.answer.includes(secret),
          i ? 'Live session recall failed' : 'Live session or response failed',
        )
      }
    } finally {
      live.close()
    }
    checks.push('live session')
  }
  const version = await cliVersion(dir, agent.tool as Tool)
  console.log(agent.tool + (version ? ' ' + version : '') + ' · ' + checks.join(' and ') + ' recalled an earlier turn')
  if (version)
    console.log('Record it in src/agents/' + agent.tool + ".ts as checked:{version:'" + version + "',level:'session'}")
} finally {
  fs.rmSync(dir, { recursive: true, force: true })
}
