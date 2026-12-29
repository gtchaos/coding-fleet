import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { cli, version } from '../../paths.ts'
import { need } from '../../governance/git.ts'

const protocolVersion = 22

// macOS limits Unix socket paths to 103 bytes, even with a long home directory.
// Separate installed builds so an upgrade never sends requests to an old handler.
export function endpoint() {
  const dir = runtimeDirectory([cli, version(), protocolVersion])
  return { dir, socket: path.join(dir, 'runtime.sock') }
}

export function agentLockFile() {
  // Launcher and managed installations use the same native accounts.
  return path.join(runtimeDirectory(['agents']), 'access.db')
}

function runtimeDirectory(scope: (string | number)[]) {
  const home = fs.realpathSync(os.homedir())
  const { dev, ino } = fs.statSync(home, { bigint: true })
  const hash = createHash('sha256')
    .update(JSON.stringify([home, String(dev), String(ino), ...scope]))
    .digest('hex')
    .slice(0, 32)
  const dir = path.join('/tmp', 'fleet-' + hash)
  try {
    fs.mkdirSync(dir, { mode: 0o700 })
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
  }
  const stat = fs.lstatSync(dir)
  need(stat.isDirectory() && stat.uid === process.getuid?.() && !(stat.mode & 0o077), 'Unsafe Fleet runtime directory')
  return dir
}
