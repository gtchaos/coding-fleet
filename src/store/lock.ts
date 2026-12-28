import { AsyncLocalStorage } from 'node:async_hooks'
import { setTimeout as delay } from 'node:timers/promises'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { need } from '../governance/git.ts'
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

// Another task's checkout can hold the lock for as long as the repository's own hooks run. A person at a prompt hears of
// it soon. A host that holds an agent's result waits, because giving up would lose the result.
let patience = 10000
export function waitPatiently() {
  patience = 120000
}
/** Every message that says a request was refused before it began for want of the lock. */
export const lockHeld = 'Fleet write lock held. Check the owner before recovery.'

export function acquire(dir: string, name: string, wait = true) {
  const lock = path.join(dir, name),
    owner = process.pid + '.' + randomUUID()
  const tmp = lock + '.' + owner
  const until = Date.now() + patience
  fs.mkdirSync(tmp, { mode: 0o700 })
  try {
    fs.writeFileSync(path.join(tmp, owner), '', { flag: 'wx' })
    while (true) {
      try {
        fs.renameSync(tmp, lock)
        break
      } catch (e) {
        if (!['ENOTEMPTY', 'EEXIST', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e
        reclaim(lock)
        if (!wait) {
          try {
            if (fs.readdirSync(lock).length) return undefined
          } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
          }
          continue
        }
        need(Date.now() < until, lockHeld)
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40)
      }
    }
    return () => {
      fs.renameSync(lock, tmp)
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  } finally {
    if (fs.existsSync(tmp)) fs.rmSync(tmp, { recursive: true, force: true })
  }
}
// Never block the shared RPC loop on another Run's Git or dispatch work.
// Retry only lock admission, never the operation after it starts.
const admission = new AsyncLocalStorage<{ dir: string; pending: boolean }>()
export async function withWriteSlot<T>(dir: string, fn: () => T, signal: AbortSignal) {
  const deadline = Date.now() + 10000
  while (true) {
    signal.throwIfAborted()
    const release = acquire(dir, 'writing', false)
    if (release) {
      try {
        return admission.run({ dir, pending: true }, fn)
      } finally {
        release()
      }
    }
    need(Date.now() < deadline, lockHeld)
    await delay(40, undefined, { signal })
  }
}
export function locked<T>(dir: string, fn: () => T, name = 'writing', wait = true) {
  const slot = admission.getStore()
  if (slot?.pending && slot.dir === dir && name === 'writing') {
    slot.pending = false
    return fn()
  }
  const release = acquire(dir, name, wait)
  need(release, 'Fleet lock busy')
  try {
    return fn()
  } finally {
    release()
  }
}
