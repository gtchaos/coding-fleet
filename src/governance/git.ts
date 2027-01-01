import { text } from '../shared/text.ts'
export { text } from '../shared/text.ts'
import type { Task, Claimed, Done, Run, Checks } from '../types.ts'
import { promisify } from 'node:util'
import { execFile, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

export function need(ok: unknown, message: string): asserts ok {
  if (!ok) throw Error(message)
}
export const json = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'))
export const inside = (p: string, scope: string) => p === scope || p.startsWith(scope + '/')
export const unique = <T>(items: T[]) => [...new Set(items)]
const gitArgs = (repo: string, args: string[]) => [
  '--no-replace-objects',
  '--no-optional-locks',
  '-C',
  repo,
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.whitespace=blank-at-eol,blank-at-eof,space-before-tab',
  ...args,
]
export function discoveryEnvironment() {
  // An agent or Git hook may have inherited another checkout's environment.
  const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: 'C' }
  for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key]
  return env
}

export function gitResult(repo: string, args: string[], env: NodeJS.ProcessEnv = process.env) {
  const p = spawnSync('git', gitArgs(repo, args), { env, maxBuffer: 32 * 1024 * 1024 })
  if (p.error) throw p.error
  return p
}
const notRepository =
  'This folder is not a Git repository. Run fleet inside your project, or run git init and make a first commit.'
export function git(repo: string, ...args: string[]) {
  const p = gitResult(repo, args),
    said = p.stderr.toString().trim()
  // Say what to do about the one failure every newcomer meets. Any other is reported in Git's own words.
  need(p.status === 0, /not a git repository/i.test(said) ? notRepository : said || 'Git failed: ' + args[0])
  return new TextDecoder('utf8', { fatal: true }).decode(p.stdout)
}
const revision = (ref: string) => ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}']
const execGit = promisify(execFile)
export async function gitOutput(repo: string, args: string[]) {
  const { stdout } = await execGit('git', gitArgs(repo, args), { encoding: 'buffer', maxBuffer: 32 * 1024 * 1024 })
  return new TextDecoder('utf8', { fatal: true }).decode(stdout)
}
/** Read-only status polling must leave the terminal event loop free to process input. */
export function pollCommit(repo: string, ref: string, gitPath?: string) {
  return pollGit(repo, revision(ref), gitPath)
}
export async function pollGit(repo: string, args: string[], gitPath = process.env.PATH) {
  const { stdout } = await execGit('git', gitArgs(repo, args), {
    timeout: 5000,
    env: { ...process.env, PATH: gitPath },
  })
  return stdout.trim()
}
export function requireDirectBranch(root: string, ref: string) {
  // rev-parse follows symbolic refs and may accept another spelling on a case-insensitive volume.
  const refs = git(root, 'for-each-ref', '--format=%(refname):%(symref)', ref).split('\n')
  need(refs.includes(ref + ':'), 'Use a direct integration branch with its exact name')
}

export function planRef(s: Run) {
  need(s.ref, 'Initialize a plan first')
  return s.ref
}

export function commit(repo: string, ref: string) {
  if (ref === 'HEAD') {
    const result = gitResult(repo, ['rev-parse', '--verify', '--quiet', '--end-of-options', 'HEAD^{commit}'])
    need(result.status !== 1, 'This repository has no commits yet. Make a first commit, then run fleet again.')
    if (result.status === 0) return result.stdout.toString().trim()
    // Retry without --quiet for Git's original diagnostic.
  }
  return git(repo, ...revision(ref)).trim()
}
export const ancestor = (repo: string, base: string, head: string) =>
  gitResult(repo, ['merge-base', '--is-ancestor', base, head]).status === 0
const records = (raw: string) => raw.split('\0').filter(Boolean)
const policyName = '.coding-fleet.json'
const protectedPaths = [
  '.github/workflows/**',
  '.github/actions/**',
  'CODEOWNERS',
  '.github/dependabot.yml',
  '.gitlab-ci.yml',
  'Jenkinsfile',
  '.pre-commit-config.yaml',
  '.gitleaks.toml',
  '.semgrep.yml',
  '.gitignore',
  '.gitattributes',
  '.gitmodules',
  policyName,
  'AGENTS.md',
  'CLAUDE.md',
  '.claude/**',
  '.codex/**',
  '.agents/skills/**',
  '.cursor/rules/**',
  '.mcp.json',
  'mcp.json',
  'skills/**',
  '.eslintrc*',
  'eslint.config.*',
  'ruff.toml',
  '.ruff.toml',
  'pyproject.toml',
  '.golangci.*',
  'tsconfig*.json',
  'Makefile',
  'package.json',
  'go.mod',
  'Cargo.toml',
]
const reviewPaths = [
  'tests/**',
  'test/**',
  '**/tests/**',
  '**/test/**',
  'test_*.py',
  '*_test.go',
  '*.test.*',
  '*.spec.*',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'go.sum',
  'Cargo.lock',
  'uv.lock',
  'poetry.lock',
]

export function policy(repo: string, base: string) {
  const listing = git(repo, 'ls-tree', '-z', base, '--', policyName)
  if (!listing) return {}
  const oid = /^100(?:644|755) blob ([a-f0-9]+)\t/.exec(listing)?.[1]
  need(oid && Number(git(repo, 'cat-file', '-s', oid)) <= 65536, 'Invalid base policy file')
  const data = JSON.parse(git(repo, 'cat-file', 'blob', oid))
  need(
    data?.version === 1 &&
      Object.keys(data).every(
        (k) =>
          k === 'version' ||
          (['checks', 'setup'].includes(k) && validChecks(data[k])) ||
          (['protected_paths', 'review_paths', 'required_checks'].includes(k) &&
            Array.isArray(data[k]) &&
            data[k].every(text) &&
            unique(data[k]).length === data[k].length),
      ),
    'Invalid base policy',
  )
  return data
}

export function validChecks(checks: unknown) {
  return (
    checks &&
    typeof checks === 'object' &&
    !Array.isArray(checks) &&
    Object.entries(checks).every(
      ([k, v]) =>
        text(k) &&
        Array.isArray(v) &&
        v.length &&
        v.every((x) => typeof x === 'string' && !x.includes('\0')) &&
        text(v[0]),
    )
  )
}

export function pinnedChecks(repo: string, base: string, checks: Checks = {}) {
  return checkCommands(policy(repo, base), checks)
}

function checkCommands(rules: ReturnType<typeof policy>, checks: Checks) {
  const pinned = rules.checks ?? {}
  need(validChecks(checks), 'Pin trusted checks as named argv arrays')
  need(
    (rules.required_checks ?? []).every((k: string) => Object.hasOwn(pinned, k)) &&
      Object.entries(pinned).every(
        ([k, v]) => !Object.hasOwn(checks, k) || JSON.stringify(checks[k]) === JSON.stringify(v),
      ),
    'Missing or changed required check command in base policy or plan',
  )
  need(Object.keys(checks).length || Object.keys(pinned).length, 'Pin at least one check')
  return { ...checks, ...pinned }
}

/** Pin checks and checkout setup from one reading of the trusted base. Audit reads the policy again. */
export function planCommands(repo: string, base: string, checks: Checks = {}, setup: Checks = {}) {
  const rules = policy(repo, base)
  const trusted = checkCommands(rules, checks)
  const pinned: Checks = rules.setup ?? {}
  need(validChecks(setup), 'Pin setup commands as named argv arrays')
  need(
    Object.entries(pinned).every(
      ([k, v]) => !Object.hasOwn(setup, k) || JSON.stringify(setup[k]) === JSON.stringify(v),
    ),
    'Changed setup command in base policy or plan',
  )
  return { checks: trusted, setup: { ...setup, ...pinned } }
}

// Inspect each parent of merges, including commits whose changes were later undone.
export function historyProtected(repo: string, base: string, head: string, scopes: string[]) {
  need(
    ancestor(repo, base, head) && git(repo, 'rev-parse', '--is-shallow-repository').trim() === 'false',
    'Require full history from the trusted base',
  )
  const paths = unique(
    records(
      git(
        repo,
        'log',
        '--format=',
        '--name-only',
        '-z',
        '--no-renames',
        '--no-ext-diff',
        '--no-textconv',
        '-m',
        '--full-history',
        '--root',
        base + '..' + head,
        '--',
      ),
    ),
  )
  need(
    paths.every((p) => scopes.some((root) => inside(p, root))),
    'Out-of-scope path in integration history',
  )
  const globs = [...protectedPaths, ...(policy(repo, base).protected_paths ?? [])]
  return paths.some((p) => globs.some((g) => match(p, g)))
}

// Linear wildcard matching. Root-relative patterns can cross directory separators.
function match(file: string, glob: string) {
  const s = glob.includes('/') ? file : path.basename(file)
  let i = 0,
    j = 0,
    star = -1,
    mark = 0
  while (i < s.length) {
    if (glob[j] === '*') {
      star = j++
      mark = i
    } else if (glob[j] === '?' || glob[j] === s[i]) {
      i++
      j++
    } else if (star < 0) return false
    else {
      j = star + 1
      i = ++mark
    }
  }
  return /^\**$/.test(glob.slice(j))
}

export function verify(repo: string, base: string, ref?: string, extra: string[] = []) {
  base = commit(repo, base)
  const head = commit(repo, ref ?? 'HEAD')
  need(base === head || ancestor(repo, base, head), 'Base must be a trusted ancestor')
  const rules = policy(repo, base)
  const opts = ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--no-relative', '--ignore-submodules=none']
  const changes: Record<string, string[]> = {},
    flags = Object.create(null),
    checks = []
  let whitespace = true,
    untracked: string[] = [],
    conflicts: string[] = []
  const scopes = { committed: [base, head] }
  if (!ref) Object.assign(scopes, { staged: ['--cached', head], unstaged: [] })
  for (const [name, args] of Object.entries(scopes)) {
    changes[name] = records(git(repo, ...opts, '--name-only', '-z', ...args, '--')).sort()
    const code = gitResult(repo, [...opts, '--check', ...args, '--']).status
    need([0, 2].includes(code ?? -1), 'git diff --check failed to execute')
    if (code) whitespace = false
    checks.push({ name: 'git_diff_check:' + name, status: code ? 'failed' : 'passed' })
  }
  if (!ref) {
    untracked = records(git(repo, 'ls-files', '--others', '--exclude-standard', '-z'))
    // -v marks unmerged paths with M once per index stage and lowercases assume-unchanged entries.
    for (const entry of records(git(repo, 'ls-files', '-v', '-z'))) {
      if (/^[Mm]/.test(entry)) conflicts.push(entry.slice(2))
      if (/^[a-zS]/.test(entry)) flags[entry.slice(2)] = entry[0]
    }
    conflicts = unique(conflicts)
  }
  const paths = unique([...Object.values(changes).flat(), ...untracked, ...conflicts]).sort()
  const select = (globs: string[]) => paths.filter((p) => globs.some((g) => match(p, g)))
  const protectedFiles = select([...protectedPaths, ...(rules.protected_paths ?? []), ...extra])
  const code = protectedFiles.length || Object.keys(flags).length ? 3 : !whitespace || conflicts.length ? 1 : 0
  return {
    code,
    status: ['pass', 'fail', 'error', 'review_required'][code],
    schema_version: 1,
    scope: ref ? 'committed' : 'worktree',
    base,
    head,
    policy_source: rules.version ? base : 'defaults',
    changed_paths: paths,
    changes_by_scope: changes,
    protected_paths: protectedFiles,
    review_paths: select([...reviewPaths, ...(rules.review_paths ?? [])]),
    index_visibility_flags: flags,
    unmerged_paths: conflicts,
    untracked_paths: untracked,
    tracked_diff_check_passed: whitespace,
    checks,
    required_checks: (rules.required_checks ?? []).map((name: string) => ({ name, status: 'not_run' })),
  }
}

/** A task has a checkout from the moment it is claimed. Work that needs one says so here, once. */
export function claimed<T extends Task>(t: T): T & Claimed {
  need(t.worktree && t.branch && t.base, 'No checkout for ' + t.id + '. Claim the task first')
  return t as T & Claimed
}
/** A finished task records the commit it ended with and what that commit changed. */
export function done(t: Task): Done {
  need(t.state === 'done' && t.base && t.commit && t.changed && t.protected, 'Unfinished task: ' + t.id)
  return t as Done
}
export function snapshot(unchecked: Task) {
  const task = claimed(unchecked),
    dir = task.worktree
  need(
    !fs.lstatSync(dir).isSymbolicLink() && git(dir, 'symbolic-ref', '--short', 'HEAD').trim() === task.branch,
    'Unexpected task worktree or branch',
  )
  const report = verify(dir, task.base)
  need(
    !Object.keys(report.index_visibility_flags).length && !report.unmerged_paths.length,
    'Hidden or conflicted paths',
  )
  const owned = (p: string) => task.paths.some((root) => inside(p, root))
  need(report.changed_paths.every(owned), 'Changes outside task scope')
  const temp = fs.mkdtempSync(path.join(git(dir, 'rev-parse', '--absolute-git-dir').trim(), 'fleet-'))
  try {
    const index = (...args: string[]) => {
      const p = gitResult(dir, args, { ...process.env, GIT_INDEX_FILE: path.join(temp, 'index') })
      need(!p.status && !p.signal, 'Snapshot failed')
      return p.stdout.toString().trim()
    }
    index('read-tree', 'HEAD')
    index('add', '-A', '--', '.')
    const tree = index('write-tree')
    need(
      records(git(dir, 'diff', '--no-renames', '--name-only', '-z', task.base, tree)).every(owned),
      'Snapshot outside scope',
    )
    return { tree, head: report.head, dirty: !!git(dir, 'status', '--porcelain', '-z'), report }
  } finally {
    fs.rmSync(temp, { recursive: true, force: true })
  }
}

export function safeWorkspace(s: Run): asserts s is Run & { workspace: string } {
  need(s.workspace, 'Missing worktree parent')
  fs.mkdirSync(s.workspace, { recursive: true, mode: 0o700 })
  need(fs.realpathSync(s.workspace) === s.workspace, 'Unsafe worktree parent')
}

// Bring an accepted commit into the integration branch so no agent has to run Git for it.
// A conflict or a busy checkout changes nothing and is reported for a person or the leader to resolve.
export function integrate(
  root: string,
  ref: string,
  accepted: string,
  label: string,
): { integrated: boolean; head: string; reason?: string } {
  requireDirectBranch(root, ref)
  const head = commit(root, ref)
  if (ancestor(root, accepted, head)) return { integrated: true, head }
  const full = ref
  if (!full.startsWith('refs/heads/'))
    return { integrated: false, head, reason: 'Integration target is not a local branch' }
  const fail = (p: ReturnType<typeof gitResult>, what: string) => ({
    integrated: false,
    head,
    reason:
      what +
      ': ' +
      ((p.stderr.toString().trim() || p.stdout.toString().trim()).split('\n')[0] || 'Git failed').slice(0, 300),
  })
  const blocks = git(root, 'worktree', 'list', '--porcelain').split('\n\n')
  const checkout = blocks
    .find((b) => b.split('\n').includes('branch ' + full))
    ?.split('\n')[0]
    .replace(/^worktree /, '')
  const message = 'Integrate ' + label
  if (checkout) {
    // Someone is resolving an earlier conflict here. Git would refuse, and the abort below would throw that work away.
    if (!gitResult(checkout, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']).status)
      return { integrated: false, head, reason: 'Another merge is unfinished in ' + checkout + '. Commit it first' }
    // The branch is checked out, so its files must move with it.
    need(git(checkout, 'symbolic-ref', '--no-recurse', 'HEAD').trim() === full, 'Integration checkout changed')
    requireDirectBranch(root, ref)
    const p = gitResult(checkout, ['merge', '--no-edit', '-q', '-m', message, accepted])
    if (p.status) {
      gitResult(checkout, ['merge', '--abort'])
      return fail(p, 'Merge stopped')
    }
    return { integrated: true, head: commit(root, ref) }
  }
  let next = accepted
  if (!ancestor(root, head, accepted)) {
    const tree = gitResult(root, ['merge-tree', '--write-tree', '--no-messages', head, accepted])
    if (tree.status)
      return {
        integrated: false,
        head,
        reason: tree.status === 1 ? 'Conflicts with the integration branch' : fail(tree, 'Merge failed').reason,
      }
    const made = gitResult(root, [
      'commit-tree',
      tree.stdout.toString().trim().split('\n')[0],
      '-p',
      head,
      '-p',
      accepted,
      '-m',
      message,
    ])
    if (made.status) return fail(made, 'Merge commit failed')
    next = made.stdout.toString().trim()
  }
  const moved = gitResult(root, ['update-ref', '--no-deref', '-m', message, full, next, head])
  return moved.status ? fail(moved, 'Integration branch moved') : { integrated: true, head: next }
}
