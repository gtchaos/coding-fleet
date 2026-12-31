import { taskRoot } from './project.ts'
import { activeTurn } from '../../store/rules.ts'
import { requireGitRun } from '../../store/workspace.ts'
import { loadPty } from '../../terminal/pty.ts'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { existsSync, lstatSync } from 'node:fs'
import path from 'node:path'
import type { Run } from '../../types.ts'
import { attachArgs, attached, cleanEnv, discover, forkArgs, identified } from '../../agents/agents.ts'
import { commit, git, need, safeWorkspace, snapshot } from '../../governance/git.ts'
import { edit, id, read, task } from '../../store/store.ts'
import { background } from '../jobs/client.ts'
import { claiming } from '../agent-session/session.ts'
import { waiting } from './protocol.ts'

function participant(s: Run, name: string) {
  need(!process.env.FLEET_ROLE, 'Only a user can attach interactively')
  need(name !== 'review', 'Attach works on leader or worker sessions, not reviews')
  const owner = name === 'leader' ? s.leader : task(s, name)
  need(owner, 'No ' + name + ' session to attach')
  need(owner.agent?.tool && owner.agent.tool !== 'native', 'Attach works on managed CLI sessions only')
  return owner
}

// A disappearing terminal must never silently turn a reconnect into a resume.
export function attachMode(s: Run, name: string) {
  const owner = participant(s, name)
  const dispatch = 'dispatch' in owner ? owner.dispatch : undefined
  const attempt = dispatch?.id ?? owner.attempts.at(-1)?.id ?? null
  const mode = attached(owner) ? 'reconnect' : owner.state === 'running' || dispatch ? 'observe' : 'resume'
  return { mode, attempt }
}

function confirmed(owner: ReturnType<typeof participant>, target: string, s: Run, expected?: string | null) {
  const attempt = owner.attempts.at(-1)
  need(attempt && identified(attempt) && attempt.session, 'No confirmed session to attach yet')
  need(
    (expected === undefined || expected === attempt.id) &&
      isDeepStrictEqual(attempt.agent, owner.agent) &&
      !['claimed', 'pending', 'dispatch_failed'].includes(owner.state),
    'Assignment changed. Wait for a confirmed session.',
  )
  const cwd = target === 'leader' ? taskRoot(s) : 'worktree' in owner && !owner.cleaned && owner.worktree
  need(cwd && existsSync(cwd), 'Session worktree unavailable')
  return { attempt, cwd, session: attempt.session }
}

export function attachSession(s: Run, target: string, expected?: string | null, env = process.env) {
  const owner = participant(s, target)
  need(!attached(owner), 'Session already attached')
  need(
    !activeTurn(owner) && !['queued', 'dispatching'].includes(owner.state),
    'Wait for the active turn to finish or recover it first',
  )
  const { session, cwd } = confirmed(owner, target, s, expected)
  const spec = { task: target, tool: owner.agent.tool, cwd, argv: attachArgs(owner.agent, session, env) }
  return { owner, session, spec }
}

export function attachTarget(s: Run, target: string, expected?: string | null) {
  return attachSession(s, target, expected).spec
}

// Reserve under the same lock as wake/dispatch. Never hold the writer lock during interaction.
export function reserve(dir: string, name: string, expected?: string | null, embedded = false) {
  const id = randomUUID()
  const { spec, writer } = claiming(dir, (s, claim) => {
    const { owner, session, spec } = attachSession(s, name, expected)
    if (embedded) {
      need(!owner.gate && owner.state !== 'done', 'Select a confirmed, unfinished worker session')
    }
    const writer = claim(name, owner.agent, session)
    owner.attachment = { version: 1, kind: 'process', id, pid: process.pid, startedAt: new Date().toISOString() }
    return { spec, writer }
  })
  return {
    target: spec,
    writer,
    release() {
      writer?.release()
      const wake = edit(dir, (s) => {
        const worker = name === 'leader' ? undefined : task(s, name)
        const owner = worker ?? s.leader
        if (owner?.attachment?.id !== id) return
        delete owner.attachment
        if (!worker) return owner.state === 'idle' && waiting(s, Infinity).length > 0
        inspectInteractive(worker)
      })
      if (wake) background(dir, 'wake')
    },
  }
}

export function inspectInteractive(worker: Run['tasks'][number]) {
  // Interactive edits are not evidence from a managed turn.
  if (worker.state === 'done') return
  const attempt = worker.attempts.at(-1)
  need(attempt, 'No confirmed session')
  try {
    const { tree, head } = snapshot(worker)
    if (tree === attempt.tree && head === attempt.head) return
  } catch {
    /* A missing or conflicted checkout also needs inspection. */
  }
  worker.state = 'inspection_required'
  attempt.error = 'Checkout changed during attach. Inspect the diff before handoff.'
}

type Closed = (message: string) => void

function spawnTerminal(
  name: string,
  cwd: string,
  argv: string[],
  cols: number,
  rows: number,
  closed: Closed,
  release?: () => void,
) {
  const child = loadPty().spawn(argv[0], argv.slice(1), {
    cols,
    rows,
    cwd,
    name: 'xterm-256color',
    env: { ...cleanEnv(), TERM: 'xterm-256color' },
  })
  child.onExit(({ exitCode, signal }) => {
    try {
      release?.()
    } catch (e) {
      closed('Unable to release @' + name + ': ' + String(e))
      return
    }
    closed(
      '@' +
        name +
        ' · native terminal closed' +
        (signal ? ' · signal ' + signal : exitCode ? ' · exit ' + exitCode : ''),
    )
  })
  return child
}

// Start an independent CLI with its normal permissions. No prompt, shell or managed session ID.
export function localTerminal(repo: string, tool: string, cols: number, rows: number, closed: Closed) {
  need(!process.env.FLEET_ROLE, 'Only a user can open a native terminal')
  const found = discover()
  need(Object.hasOwn(found, tool), 'CLI unavailable: ' + tool)
  return spawnTerminal(tool, repo, [found[tool]], cols, rows, closed)
}

/** Hiding a worker pane keeps its session reserved until the child exits. */
export function workerTerminal(dir: string, name: string, attempt: string, cols: number, rows: number, closed: Closed) {
  need(name !== 'leader' && attempt, 'Select a worker with a confirmed session')
  const { target, writer, release } = reserve(dir, name, attempt, true)
  try {
    const child = spawnTerminal(name, target.cwd, target.argv, cols, rows, closed, release)
    try {
      writer?.track(child.pid)
    } catch (e) {
      child.kill()
      throw e
    }
    return child
  } catch (e) {
    release()
    throw e
  }
}

// A fork reads the original history once. It never reserves or resumes the original writer.
function forkSource(s: Run, target: string, expected?: string, env = process.env) {
  requireGitRun(s)
  return forkSession(s, target, expected, env)
}

function forkSession(s: Run, target: string, expected?: string, env = process.env) {
  const owner = participant(s, target)
  need(!('dispatch' in owner && owner.dispatch), 'Wait for a confirmed session')
  const { attempt, cwd, session } = confirmed(owner, target, s, expected)
  return { ...forkArgs(owner.agent, session, env), tool: owner.agent.tool, attempt: attempt.id, cwd }
}

// Menu availability is a snapshot. Attach and fork repeat these checks on the current assignment.
export function sessionActions(s: Run, name: string) {
  let attach = false
  try {
    const { mode } = attachMode(s, name)
    if (mode === 'resume') attachTarget(s, name)
    attach = true
  } catch {
    // An active session can still support a native fork.
  }
  // Only a real fork needs to start Git and verify its version.
  if (!s.base) return { attach, fork: false }
  try {
    forkSession(s, name)
    return { attach, fork: true }
  } catch {
    return { attach, fork: false }
  }
}

export const forkName = /^fork:([a-z0-9][a-z0-9-]{0,47})-[a-f0-9]{8}$/
export function newFork(s: Run, target: string, expected?: string) {
  const { attempt } = forkSource(s, id(target), expected)
  return { name: 'fork:' + target + '-' + randomUUID().slice(0, 8), attempt }
}

export function prepareFork(dir: string, name: string, attempt: string, env = process.env) {
  const target = forkName.exec(name)?.[1]
  need(target && attempt, 'Select a confirmed session to fork')
  const s = read(dir)
  const { nativeWorktree, argv, cwd, tool } = forkSource(s, target, attempt, env)
  if (nativeWorktree) return { cwd, argv, tool, retained: undefined }

  // Keep Fleet-created worktrees outside the source checkout.
  const key = name.slice(5),
    head = commit(cwd, 'HEAD')
  const workspace = path.join(path.dirname(s.root), path.basename(s.root) + '-fleet', id(s.name), '.forks')
  safeWorkspace({ ...s, workspace })
  const dest = path.join(workspace, key)
  need(!lstatSync(dest, { throwIfNoEntry: false }), 'Fork checkout already exists')
  git(s.root, 'worktree', 'add', '-b', 'fleet-fork/' + s.name + '/' + key, dest, head)

  return { cwd: dest, argv, tool, retained: dest }
}
export function forkTerminal(dir: string, name: string, attempt: string, cols: number, rows: number, closed: Closed) {
  const { cwd, argv, retained } = prepareFork(dir, name, attempt)
  return spawnTerminal(name, cwd, argv, cols, rows, (message) =>
    closed(message + (retained ? ' · worktree ' + retained : '')),
  )
}
