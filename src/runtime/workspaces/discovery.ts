import fs from 'node:fs'
import { gitPaths, checkParents } from '../../store/git-paths.ts'
import { gitResult, need, discoveryEnvironment } from '../../governance/git.ts'
import { directory } from '../../store/db/runs/home.ts'

function evidence(location: string) {
  const canonical = fs.realpathSync(location)
  return { path: canonical, identity: directory(canonical) }
}

export { discoveryEnvironment } from '../../governance/git.ts'

// The caller supplies recorded Run checkout paths. Names and branches cannot establish ownership.
// Propagate probe errors so unavailable work is never admitted as a plain folder.
export function discoverWorkspace(selected: string, runCheckouts: ReadonlySet<string>) {
  const opened = evidence(selected)
  const paths = gitPaths(opened.path)
  const root = paths ? evidence(paths[0]) : opened
  // A path collision excludes automatic registration, even if the original checkout is gone.
  // Only a later identity check can establish that the Run still owns the directory.
  const excluded = runCheckouts.has(root.path)
  if (!paths) return { kind: 'folder', root, excluded } as const
  checkParents(opened.path, root.path)
  return { kind: 'git', root, excluded, gitDir: evidence(paths[1]), commonDir: evidence(paths[2]) } as const
}

// Git lists the main checkout first. A bare repository may have only linked checkouts.
export function mainCheckout(
  location: Extract<ReturnType<typeof discoverWorkspace>, { kind: 'git' }>,
  runCheckouts: ReadonlySet<string>,
) {
  if (location.gitDir.path === location.commonDir.path) return location
  const list = gitResult(location.root.path, ['worktree', 'list', '--porcelain', '-z'], discoveryEnvironment())
  need(list.status === 0, 'Cannot locate main checkout')
  const [first, attribute] = new TextDecoder('utf8', { fatal: true }).decode(list.stdout).split('\0', 2)
  if (attribute === 'bare') return
  need(first.startsWith('worktree '), 'Invalid main checkout')
  const main = discoverWorkspace(first.slice(9), runCheckouts)
  need(
    main.kind === 'git' &&
      !main.excluded &&
      main.gitDir.path === location.commonDir.path &&
      main.gitDir.identity === location.commonDir.identity,
    'Main checkout changed',
  )
  return main
}
