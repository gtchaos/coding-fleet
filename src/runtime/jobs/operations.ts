import { actor } from '../../orchestration/protocol.ts'
import { location, read, edit, task, guardFirstWrite } from '../../store/store.ts'
import { init } from '../../store/plan.ts'
import { leaderWork } from '../../store/rules.ts'
import { claim, bind, launch, handoff, finish, cleanup } from '../../orchestration/workers.ts'
import { audit, gate, amend } from '../../governance/audit.ts'
import { choice, configure, deliverNotice } from '../../orchestration/notify.ts'
import { createHash } from 'node:crypto'
import { basename } from 'node:path'
import { json, need, text } from '../../governance/git.ts'
import { vendorList } from '../../agents/agents.ts'
import type { Fields } from '../../types.ts'
import type { Operation } from '../rpc/protocol.ts'

// A foreground client can disappear while the module loads. Check before starting
// the operation, never halfway through recording its result.
async function loadCommand<T>(loading: Promise<T>) {
  const command = await loading
  need(process.connected !== false, 'Runtime disconnected before command started')
  return command
}

export async function perform(request: Operation) {
  const { op: cmd, args: a, dir } = request
  const { FLEET_ROLE: role, FLEET_TURN: turn, FLEET_NAME: fleet } = process.env
  if (cmd === 'notice') return deliverNotice({ title: a.title, body: a.body }, a.run, a.root)
  if (cmd === 'notify') {
    const { configureGroup, notificationDetails } = await loadCommand(
      import('../../orchestration/notification-groups.ts'),
    )
    if (a.group) return configureGroup(a.words)
    if (a.preview || a.expected) {
      need(!role, 'Only the user can change notifications')
      const { target, ...status } = choice()
      const key = createHash('sha256')
        .update(JSON.stringify([status.channel, target]))
        .digest('hex')
      if (a.preview) return { ...status, key, ...notificationDetails() }
      need(a.expected === key, 'Destination changed · reopen /notify')
      return configure(a.words, { chat: true, expected: { channel: status.channel, target } })
    }
    return configure(a.words, { chat: a.chat })
  }
  if (role) {
    need(role === 'leader', 'Worker cannot coordinate')
    need(!['start', 'wake', 'approve'].includes(cmd), 'Recursive leader disabled')
    need(!a.once && !a.permissions && !a.vendors && !a.publish, 'Only a user can set startup policy')
    need(!fleet || (cmd === 'init' ? a.fleet === fleet : basename(dir) === fleet), 'Wrong fleet')
  }
  if (role)
    return guardFirstWrite(
      (s) => {
        if (turn || s.leader) need(actor(s) === 'leader', 'Stale leader')
      },
      () => execute(request),
    )
  return execute(request)
}
async function execute(request: Operation) {
  const { op: cmd, name, args: a, sub } = request
  let dir = request.dir
  const { FLEET_ROLE: role, FLEET_TURN: turn } = process.env
  const repo = a.repo ?? '.'
  if (cmd === 'start') {
    need(typeof name === 'string', 'Missing goal')
    const { start } = await loadCommand(import('../../orchestration/leader.ts'))
    return start(repo, a, name)
  }
  let result: Fields
  if (cmd === 'init') {
    need(name, 'Supply a plan file')
    const plan = json(name)
    need(!a.fleet || a.fleet === plan.name, 'Fleet name mismatch')
    need(a.publish !== 'merge', 'Use --publish merge when starting a managed Run')
    if (role && turn) actor(read(location(repo, plan.name).dir!))
    result = init(repo, plan, vendorList(a.vendors), { permissions: a.permissions, autoPublish: a.publish })
    if (role) dir = location(repo, plan.name).dir!
  } else {
    need(text(dir), 'Missing Run directory')
    result = await runOperation(request)
  }
  if (
    role === 'leader' &&
    turn &&
    leaderWork(cmd, sub, name) &&
    (!['audit', 'gate', 'dispatch'].includes(cmd) || ['pass', 'passed'].includes(result.state))
  ) {
    edit(dir, (s) => {
      const last = s.leader?.runs.at(-1)
      if (s.leader?.state === 'running' && (last?.id === turn || last?.live === turn))
        s.leader.actions = (s.leader.actions ?? 0) + 1
    })
  }
  return result
}

async function runOperation({ op: cmd, dir, name, sub, args: a }: Operation): Promise<Fields> {
  switch (cmd) {
    case 'pr': {
      if (sub === 'notify') {
        const { requestPrHelp } = await loadCommand(import('../../orchestration/pr-notify.ts'))
        return requestPrHelp(dir, name, a)
      }
      if (sub === 'follow' || sub === 'pause') {
        const { followPR, pausePR } = await loadCommand(import('../../orchestration/follow-pr.ts'))
        return sub === 'follow' ? followPR(dir, a.retry) : pausePR(dir)
      }
      const { delivery } = await loadCommand(import('../../orchestration/delivery.ts'))
      return delivery(dir, sub ?? 'view', a)
    }
    case 'approve':
    case 'repair':
      return amend(dir, cmd, a)
    case 'audit':
      return audit(dir, a)
    case 'gate':
      return gate(dir)
    case 'wake': {
      const { wake } = await loadCommand(import('../../orchestration/leader.ts'))
      return wake(dir)
    }
  }
  need(text(name), 'Missing task')
  if (cmd === 'resume') {
    need(
      name !== 'review',
      'Review cannot resume. Use fleet recover review for an abandoned audit, then inspect before fleet audit.',
    )
    const s = read(dir),
      target = name === 'leader' ? s.leader : task(s, name)
    need(
      !target?.checking && !target?.dispatch && target?.state !== 'running',
      'Check fleet status ' +
        name +
        '. If the controller and process group exited, run fleet recover ' +
        name +
        ' first.',
    )
  }
  if (name === 'leader' && (cmd === 'resume' || cmd === 'handoff')) {
    if (cmd === 'handoff')
      need(
        a.agent && a.agent !== 'auto' && a.agent !== 'native' && !a.reviewer && !a['native-stopped'],
        'Select an explicit CLI leader',
      )
    const { wake } = await loadCommand(import('../../orchestration/leader.ts'))
    return wake(dir, a, cmd === 'handoff')
  }

  switch (cmd) {
    case 'fork':
    case 'attachTarget': {
      const { newFork, attachTarget } = await loadCommand(import('../../orchestration/attach.ts'))
      return cmd === 'fork' ? newFork(read(dir), name, a.attempt) : attachTarget(read(dir), name)
    }
    case 'claim':
      return claim(dir, name)
    case 'finish':
      return finish(dir, name, a)
    case 'cleanup':
      return cleanup(dir, name, a)
    case 'bind':
      return bind(dir, name, a)
    case 'handoff':
      return handoff(dir, name, a)
    case 'resume':
    case 'dispatch': {
      if (!a.dispatch) return launch(dir, name, a, cmd)
      const { dispatchedRun } = await loadCommand(import('../../orchestration/dispatch.ts'))
      return dispatchedRun(dir, name, a)
    }
    default:
      throw Error('Unknown Run operation')
  }
}
