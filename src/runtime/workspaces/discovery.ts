import fs from 'node:fs'
import path from 'node:path'
import { gitResult, need } from '../../governance/git.ts'
import { directory } from '../../store/db/runs/home.ts'

function evidence(location: string) {
  const canonical = fs.realpathSync(location)
  return { path: canonical, identity: directory(canonical) }
}

// A broken Git link or an unreadable repository can also produce "not a git repository".
function checkParents(cwd: string, root?: string) {
  const device = fs.statSync(cwd, { bigint: true }).dev
  for (let current = cwd; current !== root; current = path.dirname(current)) {
    if (!root && current !== cwd && fs.statSync(current, { bigint: true }).dev !== device) return
    const marker = fs.lstatSync(path.join(current, '.git'), { throwIfNoEntry: false })
    need(!marker, 'Cannot verify Git checkout at ' + current)
    if (current === path.dirname(current)) {
      need(!root, 'Git checkout does not contain the selected directory')
      return
    }
  }
}

export function discoveryEnvironment() {
  // An agent or Git hook may have inherited another checkout's environment.
  const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: 'C' }
  for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key]
  return env
}

function gitPaths(cwd: string) {
  const env = discoveryEnvironment()
  const flags = ['--show-toplevel', '--absolute-git-dir', '--git-common-dir']
  const probe = (...fields: string[]) => gitResult(cwd, ['rev-parse', '--path-format=absolute', ...fields], env)
  const result = probe(...flags)
  const reason = result.stderr.toString().trim()
  if (
    result.status === 128 &&
    /^fatal: not a git repository \(or any (?:of the parent directories\)|parent up to mount point )/.test(reason)
  ) {
    checkParents(cwd)
    return
  }
  const decode = (response: typeof result) => {
    need(response.status === 0, response.stderr.toString().trim() || 'Cannot inspect Git checkout')
    const value = new TextDecoder('utf8', { fatal: true }).decode(response.stdout)
    need(value.endsWith('\n'), 'Incomplete Git checkout paths')
    return value.slice(0, -1)
  }
  const lines = decode(result).split('\n')
  // LF is legal in a path. In that case only separate probes are unambiguous.
  const paths = lines.length === flags.length ? lines : flags.map((flag) => decode(probe(flag)))
  need(
    paths.every((location) => path.isAbsolute(location)),
    'Expected absolute Git checkout paths',
  )
  return paths
}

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
