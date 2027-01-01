import { binding } from '../../store/db/runs/binding.ts'
import { actor, reportChecks } from '../orchestration/protocol.ts'
import { background } from './client.ts'
import { location, read, edit, task, guardFirstWrite } from '../../store/store.ts'
import { init } from '../../store/plan.ts'
import { activeTurn, leaderWork } from '../../store/rules.ts'
import { claim, bind, launch, handoff, finish, cleanup } from '../orchestration/workers.ts'
import { audit, gate, amend } from '../../governance/audit.ts'
import { deliverNotice } from '../orchestration/notify.ts'

import { workspace } from '../../store/workspace.ts'
import { participantRun } from '../orchestration/participant.ts'
import { loadRun } from '../../store/db/runs/run-store.ts'
import { json, need, text } from '../../governance/git.ts'
import { vendorList } from '../../agents/agents.ts'
import type { Background, Fields, Attempt } from '../../types.ts'
import type { Operation } from '../rpc/protocol.ts'

// A foreground client can disappear while the module loads. Check before starting
// the operation, never halfway through recording its result.
async function loadCommand<T>(loading: Promise<T>) {
  const command = await loading
  need(process.connected !== false, 'Runtime disconnected before command started')
  return command
}

/** `accept` answers the caller while the operation goes on. The caller may then leave without ending it. */
export async function perform(request: Operation, accept?: (receipt: Fields) => void) {
  const { op: cmd, args: a, dir } = request
  const { FLEET_ROLE: role, FLEET_TURN: turn, FLEET_RUN: run } = process.env
  if (cmd === 'remoteAgents') {
    const { agentInfo } = await loadCommand(import('./agent-update.ts'))
    return agentInfo(a)
  }
  if (cmd === 'remoteProjects') {
    const { projects } = await loadCommand(import('../orchestration/worktrees.ts'))
    return projects(a.ws, a.branch, a)
  }
  if (cmd === 'remoteCode') {
    const { remoteCode } = await loadCommand(import('../orchestration/remote-code.ts'))
    return remoteCode(a)
  }
  if (cmd === 'notice') return deliverNotice({ event: a.event, title: a.title, body: a.body }, a.run, a.root)
  if (cmd === 'notify') {
    const { configure, notificationDetails } = await loadCommand(import('../orchestration/notification-settings.ts'))
    if (a.preview) {
      need(!role, 'Only the user can change notifications')
      return notificationDetails()
    }
    return configure(a.words, { chat: a.chat, revision: a.revision })
  }
  if (role) {
    need(role === 'leader', 'Worker cannot coordinate')
    need(!['start', 'wake', 'approve'].includes(cmd), 'Recursive leader disabled')
    // Check raw input even when the typed caller cannot send these flags.
    const flags: Record<string, unknown> = a
    need(!flags.once && !flags.permissions && !flags.vendors && !flags.publish, 'Only a user can set startup policy')
    if (turn) {
      need(text(run) && run.startsWith('run_'), 'Stale sender or inbox. Missing Run ID')
      const target = participantRun(run, role, turn, workspace('.'), cmd === 'init' ? a.run : undefined)
      if (cmd === 'init') {
        need(!a.repo || workspace(a.repo).root === target.workspace.root, 'Wrong Run')
        request.dir = target.dir
        a.run = target.name
      } else need(dir === target.dir, 'Wrong Run')
    } else need(!run || (cmd === 'init' ? a.run === run : loadRun(dir, 'none').state.name === run), 'Wrong Run')
  }
  if (role) {
    const guarded = () =>
      guardFirstWrite(
        (s) => {
          if (turn || s.leader) need(actor(s) === 'leader', 'Stale leader')
        },
        () => execute(request, accept),
      )
    return turn && run ? binding.run({ dir: request.dir, id: run }, guarded) : guarded()
  }
  return execute(request)
}
async function execute(request: Operation, accept?: (receipt: Fields) => void) {
  const { op: cmd, name, args: a, sub } = request
  let dir = request.dir
  const { FLEET_ROLE: role, FLEET_TURN: turn } = process.env
  const repo = cmd === 'start' || cmd === 'init' ? (a.repo ?? '.') : '.'
  if (cmd === 'start') {
    need(typeof name === 'string', 'Missing goal')
    const { start } = await loadCommand(import('../orchestration/leader.ts'))
    return start(repo, a, name)
  }
  let result: Fields
  if (cmd === 'init') {
    need(name, 'Supply a plan file')
    const plan = json(name)
    if (role && process.env.FLEET_RUN?.startsWith('run_') && plan.name === process.env.FLEET_RUN) plan.name = a.run
    need(!a.run || a.run === plan.name, 'Run name mismatch')
    need(a.publish !== 'merge', 'Use --publish merge when starting a managed Run')
    if (role && turn) {
      need(location(repo, plan.name).dir === dir, 'Wrong Run')
      actor(read(dir))
    }
    result = init(repo, plan, vendorList(a.vendors), { permissions: a.permissions, autoPublish: a.publish })
    if (role) dir = location(repo, plan.name).dir!
  } else {
    need(text(dir), 'Missing Run directory')
    // Checks and reviews can take longer than an agent's shell waits for a command, and than its turn lasts.
    if (role === 'leader' && turn && accept && (cmd === 'audit' || cmd === 'finish')) {
      let accepted = false
      const watch: Background = {
        started(receipt) {
          accepted = true
          if (cmd === 'finish') countWork(dir, turn)
          accept({ ...receipt, state: 'running', next: 'Fleet wakes you with the result. End the turn.' })
        },
        settled(s, record, originatingTurn) {
          // The receipt arrives before checks or even preflight can fail. Credit the
          // original turn only once the audit passes, even if a later turn has begun.
          if (cmd === 'audit' && record.state === 'pass' && originatingTurn) {
            const owner = s.leader?.attempts.find((r: Attempt) => r.id === originatingTurn)
            if (owner) owner.progressed = true
          }
          reportChecks(s, cmd === 'audit' ? 'review' : name!, record)
        },
      }
      try {
        result = await runOperation(request, watch)
      } finally {
        if (accepted) background(dir, 'wake')
      }
      if (accepted) return result
    } else result = await runOperation(request)
  }
  if (
    role === 'leader' &&
    turn &&
    leaderWork(cmd, sub, name) &&
    (!['audit', 'gate', 'dispatch'].includes(cmd) || ['pass', 'passed'].includes(result.state))
  )
    countWork(dir, turn)
  return result
}

/** Count a command that moved the work, for as long as the turn that ran it lasts. */
function countWork(dir: string, turn: string) {
  edit(dir, (s) => {
    const last = s.leader?.attempts.at(-1)
    if (s.leader?.state === 'running' && (last?.id === turn || last?.live === turn))
      s.leader.actions = (s.leader.actions ?? 0) + 1
  })
}

async function runOperation({ op: cmd, dir, name, sub, args: a }: Operation, watch?: Background): Promise<Fields> {
  switch (cmd) {
    case 'pr': {
      if (sub === 'notify') {
        const { requestPrHelp } = await loadCommand(import('../orchestration/pr-notify.ts'))
        return requestPrHelp(dir, name, a)
      }
      if (sub === 'follow' || sub === 'pause') {
        const { followPR, pausePR } = await loadCommand(import('../orchestration/follow-pr.ts'))
        return sub === 'follow' ? followPR(dir, a.retry) : pausePR(dir)
      }
      const { delivery } = await loadCommand(import('../orchestration/delivery.ts'))
      return delivery(dir, sub ?? 'view', a)
    }
    case 'approve':
    case 'repair':
      return amend(dir, cmd, a)
    case 'audit':
      return audit(dir, a, watch)
    case 'gate':
      if (a.auditId !== undefined || a.rationale !== undefined) {
        need(text(a.auditId) && text(a.rationale), 'Supply --audit-id ID and --rationale TEXT together')
        const { explainWork } = await loadCommand(import('../orchestration/leader.ts'))
        explainWork(dir, a.auditId, a.rationale)
      }
      return gate(dir, a.auditId)
    case 'wake': {
      const { wake } = await loadCommand(import('../orchestration/leader.ts'))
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
      !activeTurn(target),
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
    const { wake } = await loadCommand(import('../orchestration/leader.ts'))
    return wake(dir, a, cmd === 'handoff')
  }

  switch (cmd) {
    case 'fork':
    case 'attachTarget': {
      const { newFork, attachTarget } = await loadCommand(import('../orchestration/attach.ts'))
      return cmd === 'fork' ? newFork(read(dir), name, a.attempt) : attachTarget(read(dir), name)
    }
    case 'claim':
      return claim(dir, name)
    case 'finish':
      return finish(dir, name, a, watch)
    case 'cleanup':
      return cleanup(dir, name, a)
    case 'bind':
      return bind(dir, name, a)
    case 'handoff':
      return handoff(dir, name, a)
    case 'resume':
    case 'dispatch': {
      if (cmd === 'resume' || !a.dispatch) return launch(dir, name, a, cmd)
      const { dispatchedAttempt } = await loadCommand(import('../orchestration/dispatch.ts'))
      return dispatchedAttempt(dir, name, a)
    }
    default:
      throw Error('Unknown Run operation')
  }
}
