import { threadTitle } from './title.ts'
import { AsyncLocalStorage } from 'node:async_hooks'
import type { RequestIdentity } from './db/mutation-receipts/mutation-receipt-store.ts'
import type { NewRun, Run, Message } from '../types.ts'
import { attachFiles, discardAttachments, type DraftAttachment } from './images.ts'
import fs from 'node:fs'
import { locked } from './lock.ts'
export { locked }
import path from 'node:path'
import { createHash } from 'node:crypto'
import { loadRun, runId, runEntries, writeRun } from './db/runs/run-store.ts'
export { launchReceipt as lookupLaunch } from './db/mutation-receipts/mutation-receipt-store.ts'
import { workspace, folderHome } from './workspace.ts'
import { need } from '../governance/git.ts'

// Where a Run lives on disk, and the lock every writer takes. No rule about the work is decided here.
export const id = (value: unknown) => {
  need(typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,47}$/.test(value), 'Invalid identifier')
  return value
}
export function location(repo: string, name?: string) {
  return savedRuns(workspace(repo), name)
}

export function savedRuns(ws: ReturnType<typeof workspace>, name?: string) {
  const runs = selectRuns(ws)
  return { ...runs, dir: name && runs.list.includes(id(name)) ? runs.runDir(name) : null }
}

export function selectRuns(ws: ReturnType<typeof workspace>, only?: string, visibleOnly = false) {
  return collectRuns(ws, only, visibleOnly, true)
}

// Git initialization preserves the local owner's folder history. A Device
// paired to the Git checkout has no grant for the earlier folder.
export function remoteRuns(ws: ReturnType<typeof workspace>, visibleOnly = true) {
  return collectRuns(ws, undefined, visibleOnly, false)
}

function collectRuns(ws: ReturnType<typeof workspace>, only: string | undefined, visibleOnly: boolean, local: boolean) {
  const runs = new Map<string, string>()
  function collect(home: string) {
    if (!fs.existsSync(home)) return
    for (const [name, dir] of runEntries({ home, root: ws.root }, only, {
      visibleOnly,
      includeUnavailable: local && visibleOnly,
      device: !local,
    }))
      if (!runs.has(name)) runs.set(name, dir)
  }
  collect(ws.home)
  // After git init, retain access to local conversations without copying or promoting their evidence.
  if (local && ws.repository) collect(folderHome(ws.root))
  function runDir(key: string) {
    const dir = runs.get(key)
    need(dir, 'Unknown Run')
    return dir
  }
  return { ...ws, list: [...runs.keys()].sort(), runDir }
}
// A moved directory must not hide other Runs still visible in the workspace.
export function findRunById(ws: ReturnType<typeof selectRuns>, id: string) {
  return ws.list.map(ws.runDir).find((path) => {
    try {
      return runId(path) === id
    } catch {
      return false
    }
  })
}
export function read(dir: string): Run {
  return loadRun(dir).state
}
export function optionalRun(dir: string, mail: 'all' | 'none' | { pending: true } = 'all') {
  try {
    const s = loadRun(dir, mail).state
    if (
      typeof s.updated === 'string' &&
      (!s.leader || (s.leader.agent && Array.isArray(s.leader.attempts))) &&
      Array.isArray(s.tasks) &&
      s.tasks.every((t) => Array.isArray(t?.attempts)) &&
      Array.isArray(s.audits) &&
      s.audits.every((a) => a?.id)
    )
      return s
  } catch {
    /* A broken sibling must not hide the other runs. */
  }
}

export const receipt = (index: string, key: string) => path.join(index, createHash('sha256').update(key).digest('hex'))

export function save(
  dir: string,
  state: NewRun,
  {
    run = path.basename(dir),
    expectedOrigin,
    first,
    attachments,
  }: { run?: string; expectedOrigin?: string; first?: Message; attachments?: DraftAttachment[] } = {},
) {
  fs.mkdirSync(dir, { mode: 0o700 })
  try {
    if (first) attachFiles(dir, first, attachments)
    writeRun(dir, { ...state, updated: new Date().toISOString() }, { id: run, expectedOrigin })
  } catch (error) {
    // Remove only this launch's attachments. Never recursively remove a Run.
    try {
      if (first) discardAttachments(first)
      fs.rmdirSync(dir)
    } catch {}
    throw error
  }
}

type Observer = (dir: string, before: Run, after: Run) => void
const observers = new Set<Observer>()
/** Hear about every change this process commits, with the state before and after. Returns a way to stop. */
export function onChange(observer: Observer) {
  observers.add(observer)
  return () => {
    observers.delete(observer)
  }
}
// Check a controller's admission under the lock, before the first change.
// Later settlement must be able to record an already started attempt.
const admission = new AsyncLocalStorage<{ check?: (s: Run) => void }>()
export function guardFirstWrite<T>(check: (s: Run) => void, work: () => T) {
  return admission.run({ check }, work)
}
export function edit<T>(
  dir: string,
  fn: (s: Run, prior: Message | undefined, run: string) => T,
  operation?: RequestIdentity | 'pending',
) {
  let change: [Run, Run] | undefined
  const result = locked(dir, () => {
    // Appends need only the leader queue indicator for notification policy.
    // Replies also inspect the original question and any previous answer.
    const request = operation === 'pending' ? undefined : operation
    const mail = request
      ? request.replyId
        ? { question: request.replyId }
        : { recipient: 'leader', queued: true, limit: 1 }
      : operation === 'pending'
        ? { pending: true }
        : 'all'
    const stored = loadRun(dir, mail, request)
    const guard = admission.getStore()
    if (guard?.check) {
      guard.check(stored.state)
      delete guard.check
    }
    // A replay still passes actor and input checks. It cannot write a partial snapshot.
    if (stored.replay) return fn(stored.state, stored.state.mail[0], stored.id)
    const before = stored.state
    const state = structuredClone(before)
    const result = fn(state, undefined, stored.id)
    state.updated = new Date().toISOString()
    try {
      writeRun(dir, state, stored)
    } catch (error) {
      // Only this transaction's new attachments have a local creation record.
      for (const message of state.mail.slice(before.mail.length)) discardAttachments(message)
      throw error
    }
    if (observers.size) change = [before, state]
    return result
  })
  // Observers run after the lock is released. What one of them does cannot undo or fail the write.
  if (change)
    for (const observer of observers)
      try {
        observer(dir, ...change)
      } catch {}
  return result
}

// A display title never changes the Run directory, task goals or native sessions.
export function renameRun(dir: string, value: string) {
  const title = threadTitle(value)
  return edit(dir, (s) => (s.title = title))
}

export function managedLeader(s: Run) {
  need(s.leader, 'No managed leader')
  return s.leader
}

export function recordLeaderAction(s: Run) {
  const leader = managedLeader(s)
  leader.actions = (leader.actions ?? 0) + 1
}

export function task(state: Run, name: string) {
  const t = state.tasks.find((t) => t.id === name)
  need(t, 'Unknown task: ' + name)
  return t
}
