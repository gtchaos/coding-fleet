import type { Run, PlannedRun } from '../types.ts'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { directory } from './db/runs/home.ts'
import { git, gitResult, need, discoveryEnvironment } from '../governance/git.ts'

export function checkoutIdentity(root: string) {
  const result = gitResult(root, ['rev-parse', '--absolute-git-dir'], discoveryEnvironment())
  need(result.status === 0, 'Cannot verify assignment checkout')
  const gitDir = fs.realpathSync(new TextDecoder('utf8', { fatal: true }).decode(result.stdout).replace(/\n$/, ''))
  return createHash('sha256')
    .update(JSON.stringify([directory(root), gitDir, directory(gitDir)]))
    .digest('hex')
}

export function taskFolderHome() {
  return path.join(fs.realpathSync(os.homedir()), 'fleet-worktrees')
}

export function runCheckoutParent(root: string, run: string) {
  need(/^run_[a-f0-9]{24}$/.test(run), 'Invalid Run ID')
  return path.join(path.dirname(root), path.basename(root) + '-fleet', run)
}

export function folderHome(root: string) {
  const key = createHash('sha256').update(root).digest('hex')
  const home = os.homedir()
  return path.join(fs.existsSync(home) ? fs.realpathSync(home) : home, '.coding-fleet', 'workspaces', key)
}

// A directory is enough for a conversation. Do not initialize Git or create any state on discovery.
export function workspace(repo: string) {
  const cwd = fs.realpathSync(repo)
  need(fs.statSync(cwd).isDirectory(), 'Select a directory')
  let top
  try {
    top = gitResult(cwd, ['rev-parse', '--show-toplevel', '--git-common-dir'], discoveryEnvironment())
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  if (top?.status !== 0) {
    const reason = top?.stderr.toString().trim()
    // Some systems ship a Git launcher before the developer tools are installed.
    if (reason && !/not a git repository|must be run in a work tree/i.test(reason) && gitVersion(cwd))
      throw Error(reason)
    return { root: cwd, home: folderHome(cwd), repository: false }
  }
  // Git separates the paths with LF. Query them separately only when a path itself contains LF.
  const paths = new TextDecoder('utf8', { fatal: true }).decode(top.stdout).replace(/\n$/, '').split('\n')
  const pathFor = (flag: string) => {
    const result = gitResult(cwd, ['rev-parse', flag], discoveryEnvironment())
    need(result.status === 0, 'Cannot verify Git checkout')
    return new TextDecoder('utf8', { fatal: true }).decode(result.stdout).replace(/\n$/, '')
  }
  const [worktree, shared] = paths.length === 2 ? paths : ['--show-toplevel', '--git-common-dir'].map(pathFor)
  const root = fs.realpathSync(worktree)
  const common = fs.realpathSync(path.resolve(cwd, shared))
  return { root, home: path.join(common, 'fleet-node'), repository: true }
}

export function workspaceHead({ root, repository }: ReturnType<typeof workspace>) {
  if (!repository) return ''
  const result = gitResult(root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], discoveryEnvironment())
  if (result.status === 1) return ''
  need(result.status === 0, result.stderr.toString().trim() || 'Cannot read Git HEAD')
  return result.stdout.toString().trim()
}

function gitVersion(root: string) {
  try {
    return git(root, '--version')
  } catch {
    return ''
  }
}

export function gitSupport(root: string) {
  const version = gitVersion(root)
  if (!version) return 'Git unavailable. Install Git 2.38 or newer for team work'
  const found = /(\d+)\.(\d+)/.exec(version)
  return found && (Number(found[1]) > 2 || (Number(found[1]) === 2 && Number(found[2]) >= 38))
    ? 'ok'
    : 'Git 2.38 or newer required. Found ' + (found?.[0] ?? 'an unknown version')
}

function requireVersion(root: string) {
  const support = gitSupport(root)
  need(support === 'ok', support)
}

/** Require a usable checkout before creating a branch, opting into publication or verifying code. */
export function requireProject(ws: ReturnType<typeof workspace>) {
  need(
    ws.repository,
    'This action needs Git 2.38+ and a repository with a commit. Open a project or run git init and make a first commit.',
  )
  requireVersion(ws.root)
  need(workspaceHead(ws), 'This repository has no commits yet. Make a first commit, then start a new Run.')
}

// Folder history stays readable after git init. It cannot inherit a different base or delivery evidence.
export function requireGitRun(s: Run) {
  need(s.base, 'Folder mode. Start a new Run in a Git repository with a commit to use this action.')
  requireVersion(s.root)
}

export function requirePlan(s: Run): asserts s is PlannedRun {
  requireGitRun(s)
  need(s.ref && s.workspace && s.routes && s.reviewer && s.checks, 'Initialize a plan first')
}
