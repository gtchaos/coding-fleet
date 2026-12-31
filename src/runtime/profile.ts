import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { need } from '../governance/git.ts'

export function runtimeDirectory(scope: (string | number)[], create = true) {
  const home = fs.realpathSync(os.homedir())
  const { dev, ino } = fs.statSync(home, { bigint: true })
  const hash = createHash('sha256')
    .update(JSON.stringify([home, String(dev), String(ino), ...scope]))
    .digest('hex')
    .slice(0, 32)
  const dir = path.join('/tmp', 'fleet-' + hash)
  if (!create && !fs.lstatSync(dir, { throwIfNoEntry: false })) return dir
  if (create) {
    try {
      fs.mkdirSync(dir, { mode: 0o700 })
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
    }
  }
  const stat = fs.lstatSync(dir)
  need(stat.isDirectory() && stat.uid === process.getuid?.() && !(stat.mode & 0o077), 'Unsafe Fleet runtime directory')
  return dir
}
