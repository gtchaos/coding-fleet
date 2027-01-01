import { workingTree } from '../workspaces/files.ts'
import { reviewMember } from './project.ts'
import { isDeepStrictEqual } from 'node:util'
import { commit, git, gitResult, need } from '../../governance/git.ts'
import { checks, github } from '../../integrations/github.ts'
import { requireCurrentGrant } from '../../devices/registry.ts'
import { deviceGrant } from '../../devices/scope.ts'
import { read, locked } from '../../store/store.ts'
import { deviceRunDirectory } from '../../store/db/runs/run-store.ts'
import { binding, writeGuard } from '../../store/db/runs/binding.ts'
import { requireProject, workspace } from '../../store/workspace.ts'
import type { Fields } from '../../types.ts'
import { reviewAction } from './follow-pr.ts'
import { delivery, mergeReviewed } from './delivery.ts'

const maxText = 250000
function files(root: string, head: string) {
  return git(root, 'ls-tree', '-r', '-z', head)
    .split('\0')
    .flatMap((row) => {
      const match = /^100(?:644|755) blob ([a-f0-9]+)\t(.+)$/.exec(row)
      return match ? [{ path: match[2], oid: match[1] }] : []
    })
}

export function repository(root: string, head: string, base: string | undefined, input: Fields, workingBase?: string) {
  if (input.kind === 'file') {
    need(input.head === head && typeof input.path === 'string', 'Revision changed')
    const file = files(root, head).find((row) => row.path === input.path)
    need(file && Number(git(root, 'cat-file', '-s', file.oid)) <= maxText, 'File unavailable')
    const body = git(root, 'cat-file', 'blob', file.oid)
    need(!body.includes('\0'), 'Binary file')
    return { body }
  }
  need(input.kind === 'summary', 'Invalid operation')
  const tree = base ? undefined : workingTree(root)
  const paths = files(root, head)
  const diff = git(
    root,
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--no-color',
    '--submodule=short',
    '--ignore-submodules=dirty',
    ...(base ? [base, head] : [workingBase ?? head]),
    '--',
    ...(tree?.exclude ?? []),
  )
  const summary = {
    head,
    files: paths.slice(0, 5000).map((row) => row.path),
    total: paths.length,
    diff: diff.slice(0, maxText),
    truncated: diff.length > maxText,
    log: git(root, 'log', '-12', '--format=%h %s', head, '--').slice(0, 5000),
  }
  if (!tree) return summary
  const listing = gitResult(root, ['ls-files', '--others', '--exclude-standard', '-z', '--', ...tree.exclude])
  need(listing.status === 0, 'Untracked file count unavailable')
  tree.verify()
  // Only the scoped project task view lists names. Workspace review gets a count.
  if (workingBase) {
    const untracked = new TextDecoder('utf8', { fatal: true }).decode(listing.stdout).split('\0').filter(Boolean)
    return { ...summary, untracked: untracked.slice(0, 500), truncated: summary.truncated || untracked.length > 500 }
  }
  const untrackedCount = listing.stdout.reduce((count, byte) => (byte === 0 ? count + 1 : count), 0)
  return { ...summary, untrackedCount }
}

// This operation runs in an isolated job host. No browser path, revision, Git
// argument or publication policy is forwarded to the command line.
export function remoteCode({ origin, device, revision, ws, input, action }: Fields) {
  const authorize = () => {
    need(!process.env.FLEET_ROLE && isDeepStrictEqual(workspace(ws.root), ws), 'Workspace changed')
    const grant = deviceGrant(ws, origin, device, revision)
    need(grant, 'Access revoked')
    const grants = grant.allow
    if (!ws.repository || input.member !== undefined) need(grants.includes('projects'), 'Project access required')
    need(grants.includes('code') && (action === 'repository' || grants.includes('publish')), 'Access revoked')
    return grant
  }
  const deviceAccess = authorize()
  if (ws.repository) {
    requireProject(ws)
    need(input.member === undefined, 'Unexpected project member')
  } else need(action === 'repository' && input.runId, 'Select a project task')
  if (action === 'repository' && !input.runId) {
    const result = repository(ws.root, commit(ws.root, 'HEAD'), undefined, input)
    const workspaceBranch = git(ws.root, 'branch', '--show-current').trim() || 'Detached HEAD'
    authorize()
    return input.kind === 'file' ? result : { ...result, workspaceBranch }
  }
  const dir = deviceRunDirectory(ws, input.runId)
  function admission() {
    authorize()
    need(deviceRunDirectory(ws, input.runId) === dir, 'Unknown Run')
  }
  const response = binding.run({ dir, id: input.runId }, () => {
    const s = read(dir)
    if (!ws.repository) {
      need(s.project && s.project.parent === ws.root && !s.base && !s.ref, 'Unknown project')
      const { members, branch } = s.project
      const names = members.map((m) => m.name)
      if (input.member === undefined && input.kind === 'summary') return { members: names }
      const { root, base } = reviewMember(s, input.member)
      const head = commit(root, 'HEAD')
      if (input.kind === 'file') {
        const file = repository(root, head, undefined, input)
        reviewMember(s, input.member)
        return file
      }
      let target, pr
      try {
        const client = github(root, 'refs/heads/' + branch)
        const row = client.lookup()
        if (row && row.headRefOid === head) {
          target = { repo: client.repo, branch, base: row.baseRefName }
          pr = {
            number: row.number,
            head,
            state: row.state,
            ci: checks(row.statusCheckRollup).ci,
            review: row.reviewDecision,
          }
        }
      } catch {
        /* Keep local review available without gh. */
      }
      // GitHub already compares the published head. Show only the local
      // edits on top when the PR is current.
      const changes = repository(root, head, undefined, input, pr ? head : base)
      reviewMember(s, input.member)
      return {
        ...changes,
        members: names,
        branch,
        base,
        target,
        pr,
      }
    }
    need(s.ref && s.root === ws.root, 'Unknown project')
    const head = commit(s.root, s.ref)
    if (action === 'repository' && input.kind === 'file') return repository(s.root, head, s.base, input)
    const audit = s.audits.at(-1)
    let target, review
    try {
      const client = github(s.root, s.ref)
      const pr = s.pr
      if (!pr || pr.repo === client.repo) {
        target = {
          head,
          repo: client.repo,
          branch: client.branch,
          base: pr?.base ?? client.defaultBranch(),
          audit: audit?.id ?? null,
          number: pr?.number ?? null,
        }
        if (action === 'repository' && pr) {
          const live = client.inspect(pr.number)
          if (
            live.number === pr.number &&
            live.headRefName === client.branch &&
            live.baseRefName === pr.base &&
            live.isCrossRepository === false
          ) {
            review = {
              state: live.state,
              head: live.headRefOid,
              ci: live.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state ?? 'none',
              review: live.reviewDecision ?? 'none',
              threads: live.reviewThreads?.nodes?.filter((row: Fields) => !row.isResolved).length,
              readiness: live.headRefOid === head && live.state === 'OPEN' ? reviewAction(live, head) : 'changed',
            }
          }
        }
      }
    } catch {
      // Local Git browsing works even without GitHub.
    }
    if (action === 'repository') {
      const pr = s.pr
      return {
        ...repository(s.root, head, s.base, input),
        target,
        audit: audit?.state,
        review,
        automatic: !!s.follow || s.autoPublish === 'merge',
        pr: pr && { number: pr.number, head: pr.head, state: pr.state, ci: pr.ci, review: pr.review },
      }
    }
    need(
      target && audit?.state === 'pass' && audit.commit === head && isDeepStrictEqual(target, input.target),
      'Delivery changed',
    )
    if (action === 'merge') {
      // Serialize phone taps, without holding the Run writer through GitHub calls.
      locked(dir, () => mergeReviewed(dir, target, admission), 'phone-merge', false)
      return { status: 'merged' }
    }
    need(action === 'publish', 'Unknown action')
    const result = writeGuard.run(
      () => requireCurrentGrant(deviceAccess),
      () =>
        delivery(dir, 'allow', { base: target.base }, undefined, (grant, current) => {
          admission()
          need(
            !current.follow &&
              current.autoPublish !== 'merge' &&
              current.gated === target.audit &&
              (current.pr?.number ?? null) === target.number,
            'Target changed',
          )
          need(
            grant.audit === target.audit &&
              grant.repo === target.repo &&
              grant.branch === target.branch &&
              grant.head === target.head &&
              grant.base === target.base,
            'Publication changed',
          )
        }),
    )
    return { status: 'allowed' in result && result.allowed ? 'allowed' : 'unknown' }
  })
  if (action === 'repository') admission()
  return response
}
