#!/usr/bin/env node
import { stdin, stdout } from 'node:process'
import { need } from '../src/governance/git.ts'
import { parseCommand } from '../src/cli/help.ts'
import { version } from '../src/paths.ts'
import { clean } from '../src/tui/format.ts'
import { isMailboxMethod } from '../src/runtime/rpc/client.ts'

async function main() {
  // Fleet selects the checkout by directory. Keep Git writes there too,
  // even when a hook or agent inherited routing for another repository.
  for (const key of [
    'GIT_DIR',
    'GIT_COMMON_DIR',
    'GIT_WORK_TREE',
    'GIT_INDEX_FILE',
    'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES',
    'GIT_NAMESPACE',
    'GIT_PREFIX',
    'GIT_CEILING_DIRECTORIES',
    'GIT_DISCOVERY_ACROSS_FILESYSTEM',
  ])
    delete process.env[key]
  const tty = !!(stdin.isTTY && stdout.isTTY && process.env.TERM !== 'dumb')
  const parsed = parseCommand(tty)
  const { a, cmd, name, sub, usage } = parsed
  if (usage) return console.log(usage)
  const panel = cmd === 'tui' || a.watch
  need(!panel || (tty && !a.json && !name), 'Interactive display requires a terminal and no task filter')
  const filters = (['ready', 'blocked', 'running'] as const).filter((key) => a[key])
  need(!filters.length || (!a.watch && !name && filters.length === 1), 'Use one status filter without a task')
  need(cmd !== 'discover' || a.models || (!a.agent && !a.transport), 'Use discover --models with --agent')
  need(cmd !== 'doctor' || !a.transport || (a.agent && a.transport === 'acp'), 'Specify an agent for --transport acp')
  need(
    a.note === undefined ||
      (name === 'leader' &&
        a.message === undefined &&
        a.key === undefined &&
        !a['require-ack'] &&
        !['subject', 'priority', 'thread-id', 'payload'].some((k) => a[k] !== undefined)),
    'Use send leader --note TEXT alone',
  )
  if (a.tail !== undefined) {
    need(/^[1-9]\d{0,3}$/.test(a.tail) && Number(a.tail) <= 1000, 'Tail must be 1–1000')
    a.tail = Number(a.tail)
  }
  need(cmd !== 'resume' || name !== 'leader' || !a.timeout, 'Leader uses its original timeout')
  need(!a.dispatch || a.wait, 'Invalid dispatch')
  if (cmd === 'ask' && a.approval) a.human = true
  need(!a.once || (!process.env.FLEET_ROLE && name !== 'review'), 'Only a user can authorize one extra task attempt')
  need(!a.option || cmd === 'gates' || a.human, 'Options require a decision gate')
  a.timeout = Number(a.timeout ?? 900)
  need(Number.isInteger(a.timeout) && a.timeout > 0 && a.timeout <= 3600, 'Timeout must be 1–3600 seconds')
  if (a.vendors !== undefined)
    need(!process.env.FLEET_ROLE && ['run', 'init', 'tui'].includes(cmd), 'Set --vendors at user startup')
  if (a.permissions !== undefined || a.publish !== undefined)
    need(!process.env.FLEET_ROLE, 'Only a user can set permissions or publication at startup')
  need(a.permissions === undefined || ['auto', 'ask'].includes(a.permissions), 'Use --permissions auto or ask')
  need(
    a.publish === undefined || ['draft', 'ready', 'merge'].includes(a.publish),
    'Use --publish draft, ready or merge',
  )
  need(a.publish !== 'merge' || cmd !== 'init', 'Use --publish merge when starting a managed Run')
  if (process.env.FLEET_ROLE) {
    need(process.env.FLEET_ROLE !== ':chat', 'Conversation agents cannot act as users or Run participants')
    const run = process.env.FLEET_RUN
    need(!a.run || a.run === run || run?.startsWith('run_'), 'Wrong Run')
    if (run?.startsWith('run_') && a.repo) {
      const { workspace } = await import('../src/store/workspace.ts')
      need(workspace(a.repo).root === workspace('.').root, 'Wrong Run checkout')
    }
    a.run ??= run
    need(
      process.env.FLEET_ROLE === 'leader' ||
        ['ask', 'ack', 'gates', 'inbox', 'send', 'status', 'verify', 'diff'].includes(cmd),
      'Worker cannot coordinate',
    )
    need(!['run', 'tui', 'wake', 'approve'].includes(cmd) && sub !== 'resolve' && !a.watch, 'Recursive leader disabled')
  }
  if (a.version) {
    return console.log('v' + version())
  }

  if (isMailboxMethod(cmd)) {
    const { mailboxCommand } = await import('../src/cli/mailbox.ts')
    return mailboxCommand(cmd, name, a, sub)
  }
  if (
    panel ||
    ['run', 'resume', 'wake', 'dispatch', 'handoff', 'audit', 'attach', 'fork'].includes(cmd) ||
    !process.argv.slice(2).length
  ) {
    const { attachRuntime } = await import('../src/runtime/rpc/client.ts')
    await attachRuntime()
  }
  const { runCommand } = await import('../src/cli/main.ts')
  return runCommand({ ...parsed, panel, filters }, tty)
}
main().catch((e) => {
  if (process.argv.includes('--json')) console.log(JSON.stringify({ status: 'error', message: clean(e.message) }))
  else console.error(clean(e.message))
  process.exitCode = 2
})
