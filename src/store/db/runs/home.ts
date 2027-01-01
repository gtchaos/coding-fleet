import fs from 'node:fs'
import path from 'node:path'
import { need } from '../../../governance/git.ts'

export type RunLocation = { home: string; root: string }

export const runPattern = /^run_[0-9a-f]{24}$/

export function dataPath(home: string, key: string) {
  need(runPattern.test(key), 'Invalid Run location')
  return path.join(home, key)
}

export function fileIdentity(stat: fs.BigIntStats) {
  return [stat.dev, stat.ino, stat.birthtimeNs].join(':')
}

export function directoryId(dir: string) {
  const stat = fs.lstatSync(dir, { bigint: true, throwIfNoEntry: false })
  if (stat?.isDirectory()) return fileIdentity(stat)
}

// Recreating a directory must never restore an earlier checkout's publication authority.
export function directory(dir: string) {
  const id = directoryId(dir)
  need(id, 'Invalid Run directory')
  return id
}

// A new clone at the same path has its own names and launch receipts.
export function homeKey(home: string) {
  need(fs.lstatSync(home).isDirectory() && fs.realpathSync(home) === home, 'Unsafe Run home')
  return JSON.stringify([home, directory(home)])
}
