import fs from 'node:fs'
import path from 'node:path'
import { directory } from '../../store/db/runs/home.ts'
import { commit, git, gitOutput, need } from '../../governance/git.ts'
import { requireProject, workspace, taskFolderHome } from '../../store/workspace.ts'
import type { ProjectTask, Run } from '../../types.ts'

const validName = (name: string) => /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/.test(name)
function identity(root: string) {
  need(fs.realpathSync(root) === root, 'Project directory changed')
  return directory(root)
}

// Only immediate, real clones of a plain parent folder. Neither a symlink
// nor a .git file can silently add another host path to a phone pairing.
export function projectMembers(parent: string) {
  const ws = workspace(parent)
  if (ws.repository) return []
  return fs
    .readdirSync(ws.root, { withFileTypes: true })
    .flatMap((entry) => {
      if (!entry.isDirectory() || !validName(entry.name)) return []
      const dir = path.join(ws.root, entry.name, '.git')
      return fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() ? [entry.name] : []
    })
    .sort()
}

export function selectMembers(parent: string, value: string) {
  need(typeof value === 'string' && value.length <= 2048, 'Choose project repositories')
  const names = value.split(',')
  const available = projectMembers(parent)
  need(
    names.length <= 16 &&
      names.every((name) => available.includes(name)) &&
      new Set(names.map((n) => n.toLowerCase())).size === names.length,
    'Select 1–16 distinct Git repositories directly inside a non-Git project folder',
  )
  return names
}

export function memberSelection(parent: string, members: string) {
  return selectMembers(parent, members).map((name) => {
    const root = path.join(parent, name)
    return [name, identity(root), identity(path.join(root, '.git'))]
  })
}

function sourceRoot(parent: string, name: string) {
  const root = path.join(parent, name)
  identity(root)
  const source = identity(path.join(root, '.git'))
  const ws = workspace(root)
  requireProject(ws)
  need(ws.root === root && ws.home === path.join(root, '.git', 'fleet-node'), 'Unexpected project member')
  return { root, source }
}

function checkout(root: string, source: string) {
  const ws = workspace(root)
  need(ws.root === root && ws.repository && identity(path.dirname(ws.home)) === source, 'Task checkout changed')
  return fs.realpathSync(git(root, 'rev-parse', '--absolute-git-dir').trim())
}

function checkedMember(root: string, task: ProjectTask, member: ProjectTask['members'][number]) {
  const dir = path.join(root, member.name)
  need(
    identity(dir) === member.identity &&
      checkout(dir, member.source) === member.checkout &&
      git(dir, 'branch', '--show-current').trim() === task.branch,
    'Task checkout replaced',
  )
  return dir
}

// A read-only review needs just the selected checkout. A turn or shell
// can touch all repositories and must still pass the full taskRoot check.
export function reviewMember(s: Pick<Run, 'root' | 'project'>, name: string) {
  const task = s.project
  const member = task?.members.find((m) => m.name === name)
  need(task && member, 'Choose a repository from this task')
  need(identity(s.root) === task.identity, 'Task folder changed')
  return { root: checkedMember(s.root, task, member), base: member.base }
}

// Reopen precisely the recorded task. Never fall back to the parent after a
// missing checkout or follow a replacement into another repository.
export function taskRoot(s: Pick<Run, 'root' | 'project'>) {
  const task = s.project
  if (!task) return s.root
  need(identity(s.root) === task.identity, 'Task folder changed')
  for (const member of task.members) checkedMember(s.root, task, member)
  return s.root
}

export async function createTask(parent: string, members: string, run: string, authorize: () => void) {
  parent = fs.realpathSync(parent)
  need(/^run_[a-f0-9]{24}$/.test(run), 'Invalid Run ID')
  const parentId = identity(parent)
  const selected = selectMembers(parent, members).map((name) => {
    const { root, source } = sourceRoot(parent, name)
    return { name, root, source, base: commit(root, 'HEAD') }
  })
  authorize()
  const home = taskFolderHome()
  fs.mkdirSync(home, { recursive: true, mode: 0o700 })
  identity(home)
  need(!workspace(home).repository, 'Use a non-Git ~/fleet-worktrees directory')
  const root = path.join(home, run)
  fs.mkdirSync(root, { mode: 0o700 })
  const branch = 'fleet/' + run + '/project'
  const gitLocal = ['-c', 'core.hooksPath=/dev/null']
  const task: ProjectTask = { parent, branch, identity: identity(root), members: [] }
  const created = new Set<string>()
  async function discard() {
    for (const repo of [...task.members].reverse()) {
      const dir = path.join(root, repo.name)
      try {
        const source = sourceRoot(parent, repo.name)
        if (
          source.source !== repo.source ||
          identity(root) !== task.identity ||
          identity(dir) !== repo.identity ||
          checkout(dir, repo.source) !== repo.checkout ||
          git(dir, 'branch', '--show-current').trim() !== (created.has(repo.name) ? branch : '') ||
          git(dir, 'status', '--porcelain', '--untracked-files=all', '--ignored') ||
          commit(dir, 'HEAD') !== repo.base
        )
          continue
        // Never force removal of dirty work or delete a branch that advanced.
        await gitOutput(source.root, [...gitLocal, 'worktree', 'remove', dir])
        if (created.has(repo.name))
          await gitOutput(source.root, [...gitLocal, 'update-ref', '-d', 'refs/heads/' + branch, repo.base])
      } catch {
        /* Keep uncertain checkouts for recovery. */
      }
    }
    try {
      if (identity(root) === task.identity) fs.rmdirSync(root)
    } catch {
      /* Never recursively remove user files. */
    }
  }
  try {
    for (const repo of selected) {
      authorize()
      need(
        identity(root) === task.identity && sourceRoot(parent, repo.name).source === repo.source,
        'Project member changed',
      )
      const dir = path.join(root, repo.name)
      // A required checkout filter can fail after Git has created a branch.
      // Only create the ref once the detached checkout has succeeded.
      await gitOutput(repo.root, [...gitLocal, 'worktree', 'add', '--detach', dir, repo.base])
      const member = {
        name: repo.name,
        base: repo.base,
        source: repo.source,
        identity: identity(dir),
        checkout: checkout(dir, repo.source),
      }
      task.members.push(member)
      authorize()
      need(
        identity(root) === task.identity &&
          identity(dir) === member.identity &&
          sourceRoot(parent, repo.name).source === repo.source &&
          checkout(dir, repo.source) === member.checkout &&
          !git(dir, 'branch', '--show-current').trim() &&
          commit(dir, 'HEAD') === repo.base,
        'Task checkout changed',
      )
      await gitOutput(dir, [...gitLocal, 'checkout', '-b', branch])
      created.add(repo.name)
    }
    authorize()
    need(identity(parent) === parentId && !workspace(parent).repository, 'Project folder changed')
    taskRoot({ root, project: task })
    return { root, task, discard }
  } catch (error) {
    await discard()
    if (fs.existsSync(root) && error instanceof Error)
      throw Error(error.message + ' · Inspect retained task ' + root + ' (' + branch + ')')
    throw error
  }
}
