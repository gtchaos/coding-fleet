import { execFile, spawnSync } from 'node:child_process'
import type { AuthState, Tool } from '../types.ts'
import { need } from '../governance/git.ts'
import { adapters } from './adapters.ts'
import { discover } from './agents.ts'

// Status output can contain account details and partial keys. Never surface output or child errors.
export async function authStatus(repo: string, tool: Tool, provider = ''): Promise<AuthState> {
  const auth = adapters[tool].auth,
    binary = discover()[tool]
  if (!binary || !auth || (auth.provider && !validProvider(provider))) return 'Unknown'
  if (auth.supported && !auth.supported(binary, repo)) return 'Unknown'
  return new Promise((resolve) => {
    execFile(
      binary,
      auth.check(provider),
      { cwd: repo, timeout: 3500, killSignal: 'SIGKILL', maxBuffer: 32768, encoding: 'utf8' },
      (error, stdout, stderr) => {
        if (error && error.code !== 1) return resolve('Unknown')
        try {
          resolve(auth.parse(error ? 1 : 0, stdout.trim() || stderr.trim()))
        } catch {
          resolve('Unknown')
        }
      },
    ).stdin?.end()
  })
}

const validProvider = (value: string) => /^[a-z0-9][a-z0-9_.-]{0,80}$/.test(value)

// Run on the user's own terminal. No transcript, shell, credential arguments or Fleet PTY history.
export function authenticate(repo: string, tool: Tool, action: 'login' | 'logout', provider = '') {
  const auth = adapters[tool].auth,
    binary = discover()[tool]
  need(!process.env.FLEET_ROLE && process.stdin.isTTY && process.stdout.isTTY, 'Sign in from a local terminal')
  need(binary && auth, 'Native authentication unavailable')
  need(!auth.supported || auth.supported(binary, repo), 'Native auth unavailable · use /' + action + ' inside ' + tool)
  need(!auth.provider || validProvider(provider), 'Choose a provider ID')
  const result = spawnSync(binary, auth.args(action, provider), { cwd: repo, stdio: 'inherit' })
  return result.status === 0
}
