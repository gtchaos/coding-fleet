import fs from 'node:fs'
import path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { need } from '../../../governance/git.ts'

export type RunLocation = { home: string; root: string }

// The stored root is the origin, including the parent of a multi-repository task.
// A shared Git home only locates the data. It does not identify the checkout.
export const storedRoot = "CASE WHEN json_valid(metadata) THEN json_extract(metadata,'$.root') END"

export const runPattern = /^run_[0-9a-f]{24}$/

export function dataPath(home: string, key: string) {
  need(runPattern.test(key) || /^[a-z0-9][a-z0-9-]{0,47}$/.test(key), 'Invalid Run location')
  return path.join(home, key)
}

export function directoryId(dir: string) {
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
  need(fs.lstatSync(home).isDirectory(), 'Unsafe Run home')
  const root = fs.realpathSync(home)
  const key = JSON.stringify([root, directory(root)])
  if (db.prepare('SELECT 1 FROM runs WHERE home=? LIMIT 1').get(key)) return key
  // An older path-only namespace needs one surviving binding. A missing
  // directory, a file or a symlink cannot vouch for it or hide a sibling.
  for (const row of db
    .prepare('SELECT COALESCE(data_key,name) AS key,directory FROM runs WHERE home=?')
    .iterate(root)) {
    if (directoryId(dataPath(root, String(row.key))) === row.directory) return root
  }
  return key
}
