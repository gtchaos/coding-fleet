import { locked } from './lock.ts'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// What one user chose for all their repositories. It lives in the home directory and never in a repository,
// because it can hold secrets such as a webhook address.
export interface Settings {
  chatPermissions?: 'ask' | 'auto'
  notify?: { channel: string; target?: string; events?: string[] }
}
const file = () => path.join(os.homedir(), '.coding-fleet', 'settings.json')

function readSettings(): Settings {
  try {
    const value = JSON.parse(fs.readFileSync(file(), 'utf8'))
    if (value && typeof value === 'object' && !Array.isArray(value)) return value
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
  }
  throw Error('Cannot read ~/.coding-fleet/settings.json. Check the file before saving settings.')
}

export function settings(): Settings {
  try {
    return readSettings()
  } catch {
    return {}
  }
}
export function chatPermissions() {
  const mode = settings().chatPermissions
  return mode === 'ask' || mode === 'auto' ? mode : undefined
}

export function update(change: (current: Settings) => void) {
  const dir = path.dirname(file())
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  locked(
    dir,
    () => {
      const next = readSettings(),
        tmp = file() + '.' + process.pid + '.tmp'
      change(next)
      fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 })
      fs.renameSync(tmp, file())
    },
    'settings.lock',
  )
}
