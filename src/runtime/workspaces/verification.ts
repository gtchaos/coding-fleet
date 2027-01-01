import { setImmediate } from 'node:timers/promises'
import path from 'node:path'
import fs from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import { need } from '../../governance/git.ts'
import { dataPath, directory } from '../../store/db/runs/home.ts'
import { checkoutIdentity, folderHome } from '../../store/workspace.ts'
import { type Origin, type Inspection, type Selection, verifyOrigin } from '../../store/db/workspaces/verification.ts'
import { selectMembers, taskRoot } from '../orchestration/project.ts'
import { discoverWorkspace, mainCheckout } from './discovery.ts'

function inspect(origin: Origin, excluded: ReadonlySet<string>): Inspection {
  const location = discoverWorkspace(origin.path, excluded)
  need(!location.excluded, 'Reserved Run checkout')
  const home =
    location.kind === 'git' ? path.join(location.commonDir.path, 'fleet-node') : folderHome(location.root.path)
  // Without its Git marker an intact checkout may look like a folder or
  // a subdirectory of a surrounding repository. Neither proves replacement.
  const foundParent = location.root.path !== origin.path && fs.realpathSync(origin.path) === origin.path
  const lostGit = location.kind === 'folder' && origin.home !== folderHome(origin.path)
  need(!foundParent && !lostGit, 'Git repository unavailable')
  if (location.root.path !== origin.path || home !== origin.home) return { state: 'mismatch', location }
  const main = location.kind === 'git' ? mainCheckout(location, excluded) : undefined
  const run = origin.run
  if (!run) {
    const matches = location.kind === origin.kind && location.root.identity === origin.identity
    return { state: matches ? 'match' : 'mismatch', location, main }
  }
  const scope = JSON.stringify([origin.path, location.root.identity, home, location.kind === 'git'])
  if (run.linked !== undefined && scope !== run.linked) return { state: 'mismatch', location }
  if (run.identities.length) {
    const current = checkoutIdentity(origin.path)
    if (run.identities.some((identity) => identity !== current)) return { state: 'mismatch', location }
  }
  const dir = dataPath(home, run.key)
  const homeIdentity = directory(home)
  const binding = directory(dir)
  const matches =
    fs.realpathSync(dir) === dir && (!run.homeIdentity || run.homeIdentity === homeIdentity) && binding === run.identity
  if (!matches) return { state: 'mismatch', location, homeIdentity, directory: binding }
  const task = run.task
  if (task) {
    // The origin is the parent. Validate its direct clones separately from
    // the isolated checkouts and branch used by the task.
    need(location.kind === 'folder', 'Unexpected project parent')
    selectMembers(origin.path, task.project.members.map((member) => member.name).join(','))
    for (const member of task.project.members)
      need(directory(path.join(origin.path, member.name, '.git')) === member.source, 'Project source changed')
    taskRoot(task)
  }
  return { state: 'match', location, main, homeIdentity, directory: binding }
}

// The local owner chooses the exact revisions in the report. Each commit is
// independent. A restore invalidates the rest of the selection.
export async function verifySelectedOrigins(
  db: DatabaseSync,
  selections: readonly Selection[],
  runCheckouts: ReadonlySet<string>,
  signal: AbortSignal,
) {
  const results = []
  for (const selection of selections) {
    if (results.length) await setImmediate()
    if (signal.aborted) break
    const status = verifyOrigin(db, selection, (origin) => inspect(origin, runCheckouts))
    results.push({ id: selection.id, status })
  }
  return results
}
