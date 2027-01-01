import fs from 'node:fs'
import path from 'node:path'
import { gitResult, need, discoveryEnvironment } from '../governance/git.ts'

// A broken Git link or an unreadable repository can also produce "not a git repository".
export function checkParents(cwd: string, root?: string) {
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

export function gitPaths(cwd: string) {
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
