import fs from 'node:fs'
import path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { need } from '../../../governance/git.ts'

function directoryId(dir: string) {
  const stat = fs.lstatSync(dir, { bigint: true, throwIfNoEntry: false })
  if (stat?.isDirectory()) return [stat.dev, stat.ino, stat.birthtimeNs].join(':')
}

// Recreating a directory must never restore an earlier checkout's publication authority.
export function directory(dir: string) {
  const id = directoryId(dir)
  need(id, 'Invalid Run directory')
  return id
}

// A new clone at the same path has its own names and launch receipts.
export function homeKey(db: DatabaseSync, home: string) {
  const root = fs.realpathSync(home)
  const key = JSON.stringify([root, directory(root)])
  if (db.prepare('SELECT 1 FROM runs WHERE home=? LIMIT 1').get(key)) return key
  // An older path-only namespace needs one surviving binding. A missing
  // directory, a file or a symlink cannot vouch for it or hide a sibling.
  for (const row of db.prepare('SELECT name,directory FROM runs WHERE home=?').iterate(root)) {
    if (directoryId(path.join(root, String(row.name))) === row.directory) return root
  }
  return key
}
