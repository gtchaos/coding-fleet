import type { Fields, Fleet } from '../types.ts'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { workspace, folderHome } from './workspace.ts'
import { need, json, text } from '../governance/git.ts'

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
    for (const key of fs.readdirSync(home)) {
      const dir = path.join(home, key)
      if (!runs.has(key) && fs.existsSync(path.join(dir, 'state.json'))) runs.set(key, dir)
    }
  }
  collect(ws.home)
  // After git init, retain access to local conversations without copying or promoting their evidence.
  if (ws.repository) collect(folderHome(ws.root))
  const runDir = (key: string) => runs.get(key) ?? path.join(ws.home, key)
  return { ...ws, list: [...runs.keys()].sort(), runDir, dir: name ? runDir(id(name)) : null }
}
export function read(dir: string): Fleet {
  return json(path.join(dir, 'state.json'))
}
export function optionalRun(dir: string) {
  try {
    const s = read(dir)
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

// Build once under the start lock. An unreadable legacy record may own the key.
export function requestIndex(home: string) {
  const index = path.join(home, '.requests')
  if (fs.existsSync(index)) return index
  const tmp = fs.mkdtempSync(path.join(home, '.index-'))
  try {
    for (const name of fs.readdirSync(home)) {
      const dir = path.join(home, name)
      if (!fs.existsSync(path.join(dir, 'state.json'))) continue
      const s = optionalRun(dir)
      need(s, 'Cannot verify old launch keys. Inspect run ' + name)
      if (s.startRequest) fs.writeFileSync(receipt(tmp, s.startRequest.key), name, { flag: 'wx', mode: 0o600 })
    }
    fs.renameSync(tmp, index)
    return index
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

export function save(dir: string, state: Fields) {
  const tmp = path.join(dir, randomUUID() + '.tmp')
  state.updated = new Date().toISOString()
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600, flag: 'wx', flush: true })
  fs.renameSync(tmp, path.join(dir, 'state.json'))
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
export function edit<T>(dir: string, fn: (s: Fleet) => T) {
  let change: [Fleet, Fleet] | undefined
  const result = locked(dir, () => {
    const state = read(dir),
      before = observers.size ? structuredClone(state) : undefined
    const result = fn(state)
    save(dir, state)
    if (before) change = [before, state]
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
