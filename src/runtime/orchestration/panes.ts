import { originId } from '../../store/db/workspaces/access.ts'
import { navigationWorkspace } from '../workspaces/location.ts'
import fs from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { alive, cleanEnv, discover } from '../../agents/agents.ts'
import { need } from '../../governance/git.ts'
import { binding } from '../../store/db/runs/binding.ts'
import { loadRun } from '../../store/db/runs/run-store.ts'
import { edit, task } from '../../store/store.ts'
import { claiming, reserveIndependent, sessionStorage } from '../agent-session/session.ts'
import { paneOwners, updatePane, type PaneOwner, type PaneIdentity } from '../agent-session/owners.ts'
import { callNative, nativeEpoch } from '../terminal/client.ts'
import { directory } from '../terminal/directory.ts'
import type { ChildEvidence, TerminalBinding } from '../../types.ts'
import type { NativeReply, PaneSize } from '../terminal/native.ts'
import { attachSession, inspectInteractive, prepareFork, forkName } from './attach.ts'

export interface PaneTarget {
  cwd: string
  name: string
  attempt?: string
}
const identity = (token: string) => createHash('sha256').update(token).digest('hex')
function checkout(path: string) {
  const cwd = fs.realpathSync(path)
  return { cwd, directory: directory(cwd) }
}

// Pre-v15 independent panes had no Store attachment. Their private socket
// is a veto on a duplicate launch only. Never attach to it or remove it.
function checkPreviousHost(dir: string, name: string) {
  const home = '/tmp/fleet-panes-' + process.getuid!()
  const stat = fs.lstatSync(home, { throwIfNoEntry: false })
  if (!stat) return
  need(stat.isDirectory() && stat.uid === process.getuid!() && !(stat.mode & 0o077), 'Unsafe terminal socket directory')
  const root = fs.realpathSync(dir)
  const { dev, ino } = fs.statSync(root)
  const prefix = identity(JSON.stringify([root, dev, ino, name])).slice(0, 32) + '.'
  for (const entry of fs.readdirSync(home)) {
    if (!entry.startsWith(prefix)) continue
    const pid = entry.slice(prefix.length)
    if (!/^[1-9]\d*$/.test(pid) || !fs.lstatSync(home + '/' + entry, { throwIfNoEntry: false })?.isSocket()) continue
    need(!alive(Number(pid)), 'Close @' + name + ' with the previous Fleet version before opening it here')
  }
}

export function reservePane(target: PaneTarget, env: NodeJS.ProcessEnv, handle: TerminalBinding) {
  const { name, attempt, cwd: dir } = target
  need(!env.FLEET_ROLE && !env.FLEET_TURN, 'Only a user can open a native terminal')
  if (!attempt || forkName.test(name)) checkPreviousHost(dir, name)
  if (!attempt) {
    const tools = discover(env)
    need(Object.hasOwn(tools, name), 'CLI unavailable: ' + name)
    const pane = { binding: handle, ...checkout(dir), tool: name, origin: originId(navigationWorkspace(dir)) }
    return { owner: reserveIndependent(dir, name, pane), argv: [tools[name]] }
  }
  const runId = loadRun(dir, 'none').id
  return binding.run({ dir, id: runId }, () => {
    if (forkName.test(name)) {
      const { cwd, tool, retained, argv } = prepareFork(dir, name, attempt, env)
      const pane = { binding: handle, ...checkout(cwd), tool, retained, runId, attempt }
      return { owner: reserveIndependent(dir, name, pane), argv }
    }
    need(name !== 'leader', 'Select a worker with a confirmed session')
    return claiming(dir, (state, claim) => {
      const { owner: worker, spec, session } = attachSession(state, name, attempt, env)
      need(!worker.gate && worker.state !== 'done', 'Select a confirmed, unfinished worker session')
      const pane: PaneIdentity = {
        binding: handle,
        ...checkout(spec.cwd),
        tool: spec.tool,
        runId,
        session,
        storage: sessionStorage(spec.tool, env),
        attempt,
      }
      const owner = claim(name, worker.agent, session, { pane, env })?.owner
      need(owner, 'Missing native writer')
      worker.attachment = {
        version: 1,
        kind: 'pane',
        binding: handle,
        id: handle.reservationId,
        attempt,
        writer: identity(owner.token),
      }
      return { owner, argv: spec.argv }
    })
  })
}

// Commit a pending child or release it under the same guard as dispatch.
// An old exit may clean up only its own writer after a successful Run edit.
function recordWorker(owner: PaneOwner, child?: ChildEvidence) {
  const { dir, name, token, pane } = owner
  if (!pane.session || !pane.runId) return
  binding.run({ dir, id: pane.runId }, () =>
    edit(dir, (s) => {
      const worker = task(s, name)
      const attachment = worker.attachment
      if (!child && !attachment) return
      const attempt = worker.attempts.at(-1)
      need(
        attachment?.kind === 'pane' &&
          attachment.version === 1 &&
          attachment.id === pane.binding.reservationId &&
          attachment.writer === identity(token) &&
          isDeepStrictEqual(attachment.binding, pane.binding) &&
          attachment.attempt === pane.attempt &&
          attempt?.id === pane.attempt &&
          attempt?.session === pane.session &&
          worker.agent.tool === pane.tool &&
          worker.worktree &&
          fs.realpathSync(worker.worktree) === pane.cwd &&
          directory(pane.cwd) === pane.directory,
        'Native worker reservation changed',
      )
      if (child) {
        need(!attachment.child || isDeepStrictEqual(child, attachment.child), 'Native child changed')
        attachment.child = child
      } else {
        need(!attachment.child || isDeepStrictEqual(attachment.child, pane.child), 'Native exit changed')
        delete worker.attachment
        inspectInteractive(worker)
      }
    }),
  )
}

async function finish(owner: PaneOwner) {
  if (!updatePane(owner, 'settled')) return
  // Persist the comparison before acknowledging the exit. A lost ack or a
  // crash between these operations can then be retried without another edit.
  await callNative({ ...owner.pane.binding, op: 'settled' })
  updatePane(owner, 'release')
}
export async function reconcilePane(owner: PaneOwner, reply?: NativeReply) {
  const { pane } = owner
  if (pane.settled) {
    await finish(owner)
    return
  }
  const result = reply ?? (await callNative({ ...pane.binding, op: 'lookup' }))
  if (!updatePane(owner, 'check')) return
  if (result.status === 'running' || result.status === 'exited') {
    const child = { pid: result.pid, startedAt: result.startedAt }
    need(!pane.child || isDeepStrictEqual(pane.child, child), 'Native process changed')
    if (!pane.child) {
      recordWorker(owner, child)
      need(updatePane(owner, child), 'Native writer changed')
      pane.child = child
    }
    if (result.status === 'running') return owner
  } else need(result.status === 'failed' && !pane.child, 'Missing native exit evidence')
  recordWorker(owner)
  await finish(owner)
}

export async function reconcilePanes(all = paneOwners()) {
  await Promise.allSettled(all.map((owner) => reconcilePane(owner)))
}
export function paneList(dir: string) {
  return paneOwners()
    .filter((owner) => owner.dir === dir && !owner.pane.settled)
    .map(({ name, pane }) => ({ name, id: pane.binding.reservationId, attempt: pane.attempt }))
}
export async function openPane(target: PaneTarget, env: NodeJS.ProcessEnv, size: PaneSize, expected?: string) {
  need(!env.FLEET_ROLE && !env.FLEET_TURN, 'Only a user can open a native terminal')
  const { name, cwd, attempt } = target
  const previous = paneOwners().find((owner) => owner.dir === cwd && owner.name === name && !owner.pane.settled)
  if (previous) {
    const { pane } = previous
    need(
      (!expected || expected === pane.binding.reservationId) &&
        (pane.runId || pane.origin === originId(navigationWorkspace(cwd, expected ? pane.origin : undefined))) &&
        (attempt === pane.attempt || (!attempt && !!expected && forkName.test(name))) &&
        (!pane.session || pane.storage === sessionStorage(pane.tool, env)) &&
        (!pane.runId || loadRun(cwd, 'none').id === pane.runId) &&
        directory(pane.cwd) === pane.directory,
      'Native reservation changed',
    )
    const current = await reconcilePane(previous)
    need(current, 'Terminal already closed')
    if (pane.session) recordWorker(current, pane.child)
    return current
  }
  need(!expected, 'Terminal already closed')
  const daemonEpoch = await nativeEpoch()
  const handle = { terminalId: randomUUID(), reservationId: randomUUID(), daemonEpoch }
  const { owner, argv } = reservePane(target, env, handle)
  const pane = owner.pane
  const launch = {
    size,
    cwd: pane.cwd,
    directory: pane.directory,
    argv,
    env: { ...cleanEnv(env), TERM: 'xterm-256color', PWD: pane.cwd } as Record<string, string>,
  }
  const reply = await callNative({ ...handle, op: 'launch', launch })
  if (reply.status === 'busy') {
    // This epoch declined admission before recording or starting a child.
    recordWorker(owner)
    updatePane(owner, 'release')
    throw Error('Native terminal limit reached')
  }
  const current = await reconcilePane(owner, reply)
  need(current, 'Native terminal failed to start' + (pane.retained ? ' · worktree ' + pane.retained : ''))
  return current
}
