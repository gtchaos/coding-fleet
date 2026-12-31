import { existsSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { directory, directoryIdentity } from '../directory.ts'

export const absenceMs = 5 * 60_000

// File systems can go away temporarily. Count only confirmed absence of
// the original directory, never a failed permission check or an I/O error.
function watch(root: string, expected?: string) {
  let seen = expected !== undefined || existsSync(root)
  let missingSince: number | undefined
  return async (now: number) => {
    try {
      const current = await stat(root, { bigint: true })
      if (current.isDirectory() && (!expected || expected === directoryIdentity(current))) {
        seen = true
        missingSince = undefined
        return false
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        missingSince = undefined
        return false
      }
    }
    if (!seen) return false
    missingSince ??= now
    return now - missingSince >= absenceMs
  }
}

// A local shell can run without any settings, grants or work database.
export function shellLifetime(cwd: string, identity: string) {
  const home = os.homedir()
  const checks = [watch(cwd, identity), watch(home, directory(home)), watch(path.join(home, '.coding-fleet'))]
  return async (now: number) => (await Promise.all(checks.map((check) => check(now)))).some(Boolean)
}
