import fs from 'node:fs'
import path from 'node:path'

// Who has a Run on screen, and when it was last there. Each dashboard owns one marker named after its process,
// so two of them never write the same file.
const marker = (dir: string, pid: number | string = process.pid) => path.join(dir, 'viewer.' + pid)
const seen = (dir: string) => path.join(dir, 'seen')
function stamp(dir: string) {
  const tmp = seen(dir) + '.' + process.pid + '.tmp'
  fs.writeFileSync(tmp, new Date().toISOString(), { mode: 0o600 })
  fs.renameSync(tmp, seen(dir))
}

/** Mark the Run as on screen. Call the result when it leaves the screen. Presence is a convenience and never fails its caller. */
export function watch(dir: string) {
  try {
    fs.writeFileSync(marker(dir), '', { mode: 0o600 })
    stamp(dir)
  } catch {}
  return () => {
    try {
      stamp(dir)
      fs.rmSync(marker(dir), { force: true })
    } catch {}
  }
}
export function watched(dir: string) {
  let names: string[]
  try {
    names = fs.readdirSync(dir)
  } catch {
    return false
  }
  return names.some((name) => {
    const pid = /^viewer\.(\d+)$/.exec(name)?.[1]
    if (!pid) return false
    try {
      process.kill(Number(pid), 0)
      return true
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ESRCH') return true
      // That dashboard died without leaving. Its marker must not silence the Run.
      try {
        fs.rmSync(marker(dir, pid), { force: true })
      } catch {}
      return false
    }
  })
}
/** When a dashboard last had the Run open, in milliseconds. Undefined before the first visit. */
export function lastSeen(dir: string) {
  try {
    return Date.parse(fs.readFileSync(seen(dir), 'utf8')) || undefined
  } catch {
    return undefined
  }
}
