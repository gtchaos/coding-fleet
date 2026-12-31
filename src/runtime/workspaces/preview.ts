import fs from 'node:fs'
import path from 'node:path'
import { gitResult } from '../../governance/git.ts'
import { folderHome } from '../../store/workspace.ts'
import { directory } from '../../store/db/runs/home.ts'
import { previewRecords } from '../../store/db/workspaces/preview.ts'
import { terminalInventory } from '../terminal/client.ts'
import { discoverWorkspace, discoveryEnvironment } from './discovery.ts'

type Status = 'ready' | 'missing' | 'conflict'
const none = new Set<string>()
type Location = ReturnType<typeof discoverWorkspace>
const homeOf = (location: Location) =>
  location.kind === 'git' ? path.join(location.commonDir.path, 'fleet-node') : folderHome(location.root.path)

function matches(dir: string, identity?: string) {
  return fs.realpathSync(dir) === dir && (!identity || directory(dir) === identity)
}
function summary(root: string) {
  return {
    root,
    status: 'ready' as Status,
    decisions: 0,
    inputs: 0,
    unpublished: 0,
    rules: 0,
    checkouts: 0,
    branches: 0,
  }
}
type Summary = ReturnType<typeof summary>

function assess(row: Summary, check: () => boolean) {
  try {
    if (!check()) row.status = 'conflict'
  } catch {
    if (row.status !== 'conflict') row.status = 'missing'
  }
}

// Preview only needs ref values. Never fetch missing objects in a partial clone.
const localGit = () => ({ ...discoveryEnvironment(), GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' })

function currentBranch(root: string) {
  const result = gitResult(root, ['branch', '--show-current'], localGit())
  if (result.status !== 0) throw Error('Cannot inspect checkout branch')
  return result.stdout.toString().trim()
}
function branchHead(root: string, ref: string) {
  const result = gitResult(root, ['rev-parse', '--verify', '--quiet', '--end-of-options', ref], localGit())
  if (result.status !== 0 && result.status !== 1) throw Error('Cannot inspect branch')
  return result.status === 0 ? result.stdout.toString().trim() : undefined
}

// Probe after releasing SQLite. A missing mount must not hide the other roots.
function affectedRoots() {
  const records = previewRecords()
  if (!records) return []
  const locations = new Map<string, Location>()
  const discover = (root: string) => {
    const current = locations.get(root) ?? discoverWorkspace(root, none)
    locations.set(root, current)
    return current
  }
  const roots = new Map<string, Summary>()
  const entry = (root: string) => {
    const row = roots.get(root) ?? summary(root)
    roots.set(root, row)
    return row
  }
  for (const chat of records.chats) {
    const row = entry(chat.root)
    row.inputs += chat.inputs
    row.rules += chat.rules
    assess(row, () => {
      const current = discover(chat.root)
      return (
        current.root.path === chat.root &&
        current.root.identity === chat.identity &&
        (current.kind === 'git') === chat.repository &&
        homeOf(current) === chat.home
      )
    })
  }
  for (const run of records.runs) {
    const row = entry(run.root)
    row.decisions += run.decisions
    row.inputs += run.inputs
    if (!run.published) row.unpublished++
    let source: string | undefined
    assess(row, () => {
      const current = discover(run.root)
      if (current.root.path !== run.root || homeOf(current) !== run.home) return false
      if (current.kind === 'git') source = current.commonDir.identity
      return matches(run.home, run.homeIdentity) && matches(path.join(run.home, run.name), run.identity)
    })
    const refs = new Set(run.refs)
    for (const dir of new Set(run.worktrees))
      assess(row, () => {
        if (!fs.lstatSync(dir, { throwIfNoEntry: false })) return true
        const current = discover(dir)
        if (current.root.path !== dir || current.kind !== 'git' || current.commonDir.identity !== source) return false
        row.checkouts++
        const name = currentBranch(dir)
        if (name) refs.add('refs/heads/' + name)
        return true
      })
    if (source)
      for (const ref of refs)
        assess(row, () => {
          const commit = branchHead(run.root, ref)
          if (commit) row.branches++
          if (ref === run.ref && run.published && commit !== run.published) row.unpublished++
          return true
        })
    const task = run.task
    if (!task) continue
    assess(row, () => matches(task.root, task.project.identity))
    for (const member of task.project.members) {
      const source = path.join(run.root, member.name)
      const target = path.join(task.root, member.name)
      assess(row, () => {
        if (!matches(path.join(source, '.git'), member.source)) return false
        if (branchHead(source, 'refs/heads/' + task.project.branch)) row.branches++
        return true
      })
      assess(row, () => {
        if (!matches(target, member.identity)) return false
        row.checkouts++
        const current = discover(target)
        return (
          current.kind === 'git' &&
          current.root.path === target &&
          current.commonDir.identity === member.source &&
          current.gitDir.path === member.checkout &&
          currentBranch(target) === task.project.branch
        )
      })
    }
  }
  return [...roots.values()].sort((a, b) => a.root.localeCompare(b.root))
}

export async function workspaceUpgrade() {
  const daemon = await terminalInventory().then(
    (result) => (result.present ? 'compatible' : 'absent'),
    () => 'unknown',
  )
  try {
    return { roots: affectedRoots(), daemon, unavailable: false }
  } catch {
    return { roots: [], daemon, unavailable: true }
  }
}
