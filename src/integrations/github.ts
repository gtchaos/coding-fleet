/** Optional GitHub.com delivery. Git and gh own authentication. */
import { spawnSync, execFile } from 'node:child_process'
import type { PullRequest } from '../types.ts'
import { git, need, pollGit } from '../governance/git.ts'

// Only metadata enters Fleet. Review text and log output are untrusted.
const reviewQuery = `query($owner:String!,$name:String!,$number:Int!){
  repository(owner:$owner,name:$name){pullRequest(number:$number){
    number url state isDraft isCrossRepository headRefName headRefOid baseRefName baseRefOid mergeStateStatus reviewDecision
    author{login} assignees(first:100){nodes{login} pageInfo{hasNextPage}}
    reviewRequests(first:1){totalCount}
    latestOpinionatedReviews(first:100){nodes{author{login} state commit{oid}} pageInfo{hasNextPage}}
    reviewThreads(first:100){nodes{isResolved comments(first:1){nodes{originalCommit{oid}}}} pageInfo{hasNextPage}}
    commits(last:1){nodes{commit{oid statusCheckRollup{state}}}}
  }}
}`

const fields =
  'number,url,title,state,isDraft,headRefName,headRefOid,baseRefName,isCrossRepository,reviewDecision,statusCheckRollup'
const slug = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i

export function githubStatus(root: string) {
  return new Promise<string>((resolve) => {
    execFile(
      'gh',
      ['auth', 'status', '--hostname', 'github.com'],
      {
        cwd: root,
        timeout: 5000,
        killSignal: 'SIGKILL',
        env: { ...process.env, GH_PROMPT_DISABLED: '1' },
      },
      (error) =>
        resolve(!error ? 'ok' : error.code === 'ENOENT' ? 'gh not installed' : 'check gh auth status or connectivity'),
    ).stdin?.end()
  })
}

/** GitHub or the network did not answer. It says nothing about the PR, so a later look may succeed. */
export class GithubUnreachable extends Error {}
const unreachable =
  /\bHTTP (?:429|50[0234])\b|error connecting to|could not resolve host|no such host|network is unreachable|connection (?:refused|reset|timed out)|i\/o timeout|TLS handshake timeout|unexpected EOF|rate limit exceeded/i

function run(cwd: string, tool: string, args: string[]) {
  const p = spawnSync(tool, args, {
    cwd,
    encoding: 'utf8',
    timeout: 45000,
    maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env, GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0', GH_PAGER: 'cat' },
  })
  need(
    (p.error as NodeJS.ErrnoException)?.code !== 'ENOENT',
    'Install GitHub CLI (gh) and run gh auth login for PR commands',
  )
  if (p.status !== 0) {
    const reason = p.stderr || p.error?.message || 'no response'
    const message = tool + ' ' + args[0] + ' failed. Check access and remote state before retrying: '
    const silent = (p.error as NodeJS.ErrnoException)?.code === 'ETIMEDOUT'
    throw new (silent || unreachable.test(reason) ? GithubUnreachable : Error)(message + reason.slice(0, 360))
  }
  return p.stdout.trim()
}

const originArgs = (push: boolean) => ['remote', 'get-url', ...(push ? ['--push'] : []), '--all', 'origin']

function githubRepo(remote: string) {
  const name = remote.trim().match(slug)?.[1]
  if (name && !name.split('/').some((s) => s === '.' || s === '..')) return name.toLowerCase()
}

function origin(root: string, push = false) {
  const name = githubRepo(git(root, ...originArgs(push)))
  need(name, 'Require one GitHub.com origin')
  return name
}

export function publicationRepo(root: string) {
  const repo = origin(root)
  need(origin(root, true) === repo, 'Push destination differs from origin')
  return repo
}

// Status is advisory. Publication rechecks both URLs and the branch independently.
export function hasGithubOrigin(root: string) {
  try {
    return origin(root) === origin(root, true)
  } catch {
    return false
  }
}

export async function pollGithubOrigin(root: string, gitPath?: string) {
  try {
    const repo = githubRepo(await pollGit(root, originArgs(false), gitPath))
    return !!repo && repo === githubRepo(await pollGit(root, originArgs(true), gitPath))
  } catch {
    return false
  }
}

export function checks(rollup: unknown): Pick<PullRequest, 'ci' | 'checks'> {
  if (!Array.isArray(rollup)) return { ci: 'unknown', checks: [] }
  const checks = rollup.map((c) => {
    const state = (c.conclusion || c.state || c.status || 'UNKNOWN').toUpperCase()
    return { name: c.name || c.context || 'check', state }
  })
  const any = (states: string[]) => checks.some((c) => states.includes(c.state))
  const ci = !checks.length
    ? 'none'
    : any(['FAILURE', 'ERROR', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'STALE'])
      ? 'failed'
      : any(['IN_PROGRESS', 'PENDING', 'QUEUED', 'REQUESTED', 'WAITING', 'EXPECTED'])
        ? 'pending'
        : checks.length < 100 && checks.every((c) => ['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(c.state))
          ? 'passed'
          : 'unknown'
  return { ci, checks }
}

export function github(root: string, ref: string) {
  const repo = origin(root),
    branch = ref.slice('refs/heads/'.length)
  const gh = (...args: string[]) => run(root, 'gh', args)
  const pr = (...args: string[]) => gh('pr', ...args, '--repo', 'github.com/' + repo)
  const lookup = (number?: number) => {
    if (number) return JSON.parse(pr('view', String(number), '--json', fields))
    const list = JSON.parse(pr('list', '--head', branch, '--state', 'all', '--json', fields)).filter(
      (p: { isCrossRepository: boolean; headRefName: string }) =>
        p.isCrossRepository === false && p.headRefName === branch,
    )
    need(list.length <= 1, 'Ambiguous PR history. Use a dedicated integration branch.')
    return list[0]
  }
  function checkBase(base: string, sha: string) {
    git(root, 'check-ref-format', 'refs/heads/' + base)
    need(origin(root, true) === repo, 'Push destination differs from origin')
    const api = 'repos/' + repo + '/'
    const current = gh('api', api + 'commits/' + encodeURIComponent(base), '--jq', '.sha')
    need(
      /^[0-9a-f]{40}$/.test(current) &&
        (current === sha ||
          gh('api', api + 'compare/' + sha + '...' + current, '--jq', '.merge_base_commit.sha') === sha),
      'Plan base is not on the target branch',
    )
  }
  return {
    repo,
    branch,
    lookup,
    checkBase,
    inspect(number: number) {
      const [owner, name] = repo.split('/')
      const result = JSON.parse(
        gh(
          'api',
          'graphql',
          '-f',
          'query=' + reviewQuery,
          '-f',
          'owner=' + owner,
          '-f',
          'name=' + name,
          '-F',
          'number=' + number,
        ),
      )
      need(!result.errors && result.data?.repository?.pullRequest, 'Incomplete PR response')
      return result.data.repository.pullRequest
    },
    merge(number: number, head: string) {
      const result = JSON.parse(
        gh(
          'api',
          '--method',
          'PUT',
          'repos/' + repo + '/pulls/' + number + '/merge',
          '-f',
          'sha=' + head,
          '-f',
          'merge_method=squash',
        ),
      )
      need(result.merged === true, 'GitHub did not confirm the merge')
    },
    comment(number: number, body: string) {
      gh('api', '--method', 'POST', 'repos/' + repo + '/issues/' + number + '/comments', '-f', 'body=' + body)
    },
    defaultBranch: () =>
      JSON.parse(gh('repo', 'view', 'github.com/' + repo, '--json', 'defaultBranchRef')).defaultBranchRef?.name,
    remote: () => run(root, 'git', ['ls-remote', '--refs', 'origin', ref]).split('\t')[0],
    push: (head: string) =>
      run(root, 'git', ['push', '--no-follow-tags', '--recurse-submodules=no', 'origin', head + ':' + ref]),
    open: (number: number) => pr('view', String(number), '--web'),
    create: (base: string, title: string, body: string, draft: boolean) =>
      pr('create', '--head', branch, '--base', base, '--title', title, '--body', body, ...(draft ? ['--draft'] : [])),
  }
}
