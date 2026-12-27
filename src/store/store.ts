import type { RequestIdentity } from './db/mutation-receipts/mutation-receipt-store.ts'
import type { Fields, Fleet, Message } from '../types.ts'
import { attachImages, type DraftImage } from './images.ts'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { loadRun, runNames, writeRun } from './db/runs/run-store.ts'
export { launchReceipt as lookupLaunch } from './db/mutation-receipts/mutation-receipt-store.ts'
import { workspace, folderHome } from './workspace.ts'
import { need, text } from '../governance/git.ts'

// Where a Run lives on disk, and the lock every writer takes. No rule about the work is decided here.
export const id = (value: unknown) => {
  need(typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,47}$/.test(value), 'Invalid identifier')
  return value
}
export function location(repo: string, name?: string) {
  return savedRuns(workspace(repo), name)
}

export function savedRuns(ws: ReturnType<typeof workspace>, name?: string) {
  const runs = new Map<string, string>()
  function collect(home: string) {
    if (!fs.existsSync(home)) return
    for (const name of runNames(home)) if (!runs.has(name)) runs.set(name, path.join(home, id(name)))
  }
  collect(ws.home)
  // After git init, retain access to local conversations without copying or promoting their evidence.
  if (ws.repository) collect(folderHome(ws.root))
  const runDir = (key: string) => runs.get(key) ?? path.join(ws.home, key)
  return { ...ws, list: [...runs.keys()].sort(), runDir, dir: name ? runDir(id(name)) : null }
}
export function read(dir: string): Fleet {
  return loadRun(dir).state
}
export function optionalRun(dir: string, mail: 'all' | 'none' = 'all') {
  try {
    const s = loadRun(dir, mail).state
    if (
      s.name === path.basename(dir) &&
      typeof s.updated === 'string' &&
      (!s.leader || (s.leader.agent && Array.isArray(s.leader.runs))) &&
      Array.isArray(s.tasks) &&
      s.tasks.every((t) => Array.isArray(t?.runs)) &&
      Array.isArray(s.audits) &&
      s.audits.every((a) => a?.id)
    )
      return s
  } catch {
    /* A broken sibling must not hide the other runs. */
  }
}

export const receipt = (index: string, key: string) => path.join(index, createHash('sha256').update(key).digest('hex'))

export function save(dir: string, state: Fields, first?: Message, images?: DraftImage[]) {
  fs.mkdirSync(dir, { mode: 0o700 })
  try {
    if (first) attachImages(dir, first, images)
    state.updated = new Date().toISOString()
    writeRun(dir, state)
  } catch (error) {
    // Remove only this launch's attachments. Never recursively remove a Run.
    try {
      for (const image of first?.images ?? []) fs.unlinkSync(image.path)
      fs.rmdirSync(dir)
    } catch {}
    throw error
  }
}

// Publish a nonempty directory atomically. A contender can replace only an empty
// directory. Reapers unlink a unique dead owner's marker, never the shared lock.
function reclaim(lock: string) {
  try {
    const owner = fs.readdirSync(lock)[0]
    if (!owner) return
    const pid = Number(owner.split('.')[0]),
      marker = path.join(lock, owner)
    if (!Number.isSafeInteger(pid) || pid <= 0) return
    // A marker written before this boot names no current process, whoever holds the number now.
    if (fs.statSync(marker).mtimeMs >= Date.now() - os.uptime() * 1000 - 5000) {
      try {
        process.kill(pid, 0)
        return
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ESRCH') return
      }
    }
    fs.unlinkSync(marker)
  } catch (e) {
    if (!['ENOENT', 'EISDIR', 'ENOTDIR', 'EINVAL'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e
  }
}

export function locked<T>(dir: string, fn: () => T, name = 'writing') {
  const lock = path.join(dir, name),
    owner = process.pid + '.' + randomUUID()
  const tmp = lock + '.' + owner
  const until = Date.now() + 10000
  fs.mkdirSync(tmp, { mode: 0o700 })
  try {
    fs.writeFileSync(path.join(tmp, owner), '', { flag: 'wx' })
    while (true) {
      try {
        fs.renameSync(tmp, lock)
        break
      } catch (e) {
        if (!['ENOTEMPTY', 'EEXIST', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e
        need(Date.now() < until, 'Fleet write lock held. Check the owner before recovery.')
        reclaim(lock)
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40)
      }
    }
    try {
      return fn()
    } finally {
      fs.renameSync(lock, tmp)
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}
type Observer = (dir: string, before: Fleet, after: Fleet) => void
const observers = new Set<Observer>()
/** Hear about every change this process commits, with the state before and after. Returns a way to stop. */
export function onChange(observer: Observer) {
  observers.add(observer)
  return () => {
    observers.delete(observer)
  }
}
export function edit<T>(dir: string, fn: (s: Fleet, prior?: Message) => T, operation?: RequestIdentity | 'pending') {
  let change: [Fleet, Fleet] | undefined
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
    // A replay still passes actor and input checks. It cannot write a partial snapshot.
    if (stored.replay) return fn(stored.state, stored.state.mail[0])
    const before = stored.state
    const state = structuredClone(before)
    const result = fn(state)
    state.updated = new Date().toISOString()
    writeRun(dir, state, stored)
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
  const title = value.trim()
  need(text(title) && !/[\u0080-\u009f\u2028-\u202e\u2066-\u2069]/u.test(title), 'Use a nonempty, single-line title')
  return edit(dir, (s) => (s.title = title))
}

export function task(state: Fleet, name: string) {
  const t = state.tasks.find((t) => t.id === name)
  need(t, 'Unknown task: ' + name)
  return t
}
