import { gitPaths } from '../store/git-paths.ts'
import { hash } from './location.ts'
import fs from 'node:fs'
import path from 'node:path'
import { need } from '../governance/git.ts'
import { directory } from '../store/db/runs/home.ts'
import { folderHome, type workspace } from '../store/workspace.ts'

export class UnsafeRunHome extends Error {}

export function scope(ws: ReturnType<typeof workspace>, origin: string) {
  for (const home of new Set([ws.home, folderHome(ws.root)])) {
    const stat = fs.lstatSync(home, { throwIfNoEntry: false })
    if (stat && (!stat.isDirectory() || fs.realpathSync(home) !== home)) throw new UnsafeRunHome('Unsafe Run home')
  }
  return hash(
    JSON.stringify([
      origin,
      ws.root,
      directory(ws.root),
      ws.home,
      ws.repository ? directory(path.dirname(ws.home)) : null,
    ]),
  )
}

export type Workspace = ReturnType<typeof workspace>
export type GitDirectory = { path: string; identity: string }

// Keep the original digest stable for Device IDs, receipts and queued work.
// Linked checkouts share a common directory but have separate Git directories.
export function gitDirectory(ws: Workspace): GitDirectory {
  // A direct .git directory with no commondir has no indirection.
  // Check it in place instead of starting Git on every terminal frame.
  const main = path.join(ws.root, '.git')
  if (
    main === path.dirname(ws.home) &&
    fs.lstatSync(main).isDirectory() &&
    fs.realpathSync(main) === main &&
    !fs.lstatSync(path.join(main, 'commondir'), { throwIfNoEntry: false }) &&
    fs.statSync(path.join(main, 'HEAD')).isFile() &&
    fs.statSync(path.join(main, 'objects')).isDirectory() &&
    fs.statSync(path.join(main, 'refs')).isDirectory()
  )
    return { path: main, identity: directory(main) }
  const paths = gitPaths(ws.root)
  need(
    paths && fs.realpathSync(paths[0]) === ws.root && fs.realpathSync(paths[2]) === path.dirname(ws.home),
    'Device workspace changed',
  )
  const gitDir = fs.realpathSync(paths[1])
  return { path: gitDir, identity: directory(gitDir) }
}
