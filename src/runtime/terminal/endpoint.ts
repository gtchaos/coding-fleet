import fs from 'node:fs'
import path from 'node:path'
import { need } from '../../governance/git.ts'
import { runtimeDirectory } from '../profile.ts'
import { acquire } from '../../store/lock.ts'
import { setTimeout as wait } from 'node:timers/promises'

export const terminalDirectory = (create = true) => runtimeDirectory(['terminal'], create)
export function discover(dir: string) {
  const lock = path.join(dir, 'owner')
  const stat = fs.lstatSync(lock, { throwIfNoEntry: false })
  if (!stat) return
  need(stat.isDirectory() && stat.uid === process.getuid?.() && !(stat.mode & 0o077), 'Unsafe terminal owner')
  const entries = fs.readdirSync(lock)
  if (!entries.length) return
  const [marker] = entries
  need(entries.length === 1 && /^[1-9]\d*\.[\da-f-]{36}$/.test(marker), 'Unknown terminal owner')
  const [number, epoch] = marker.split('.')
  const pid = Number(number)
  need(Number.isSafeInteger(pid), 'Unknown terminal owner')
  try {
    process.kill(pid, 0)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ESRCH') return
    throw Error('Terminal owner unavailable')
  }
  return { pid, epoch, profile: path.basename(dir), socket: path.join(dir, 'pty-' + epoch) }
}

export async function election<T>(dir: string, run: () => Promise<T>) {
  const deadline = performance.now() + 10000
  for (;;) {
    const release = acquire(dir, 'election', false)
    if (release) {
      try {
        return await run()
      } finally {
        release()
      }
    }
    need(performance.now() < deadline, 'Terminal election busy')
    await wait(25)
  }
}
