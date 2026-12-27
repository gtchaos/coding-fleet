import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// What one user chose for all their repositories. It lives in the home directory and never in a repository,
// because it can hold secrets such as a webhook address.
export interface Settings {
  notify?: { channel: string; target?: string; events?: string[] }
}
const file = () => path.join(os.homedir(), '.coding-fleet', 'settings.json')

export function settings(): Settings {
  try {
    const value = JSON.parse(fs.readFileSync(file(), 'utf8'))
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  } catch {
    return {}
  }
}
export function update(change: (current: Settings) => void) {
  const next = settings(),
    tmp = file() + '.' + process.pid + '.tmp'
  change(next)
  fs.mkdirSync(path.dirname(file()), { recursive: true, mode: 0o700 })
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 })
  fs.renameSync(tmp, file())
}
