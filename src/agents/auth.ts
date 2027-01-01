import { execFile, spawnSync } from 'node:child_process'
import type { AuthState, Tool } from '../types.ts'
import { need } from '../governance/git.ts'
import { adapters } from './adapters.ts'
import { discover } from './agents.ts'

function authTarget(repo: string, tool: Tool, provider: string) {
  const auth = adapters[tool].auth,
    binary = discover()[tool]
  need(binary && auth, 'Native authentication unavailable')
  need(!auth.supported || auth.supported(binary, repo), 'Native auth unavailable · use the ' + tool + ' CLI directly')
  need(!auth.provider || validProvider(provider), 'Choose a provider ID')
  return { auth, binary }
}

// Passive status hints must not interrupt a picker when native auth is unavailable.
export async function authStatus(repo: string, tool: Tool, provider = ''): Promise<AuthState> {
  try {
    return await accountStatus(repo, tool, provider)
  } catch {
    return 'Unknown'
  }
}

// An explicit account request distinguishes an unsupported CLI from an inconclusive status check.
// Status output can contain account details and partial keys. Never surface output or child errors.
export function accountStatus(repo: string, tool: Tool, provider: string): Promise<AuthState> {
  const { auth, binary } = authTarget(repo, tool, provider)
  return probeAuth(repo, binary, auth.check(provider), auth.parse)
}

export function probeAuth(
  repo: string,
  binary: string,
  args: string[],
  parse: (code: number, out: string) => AuthState,
  env = process.env,
): Promise<AuthState> {
  return new Promise((resolve) => {
    execFile(
      binary,
      args,
      { cwd: repo, env, timeout: 3500, killSignal: 'SIGKILL', maxBuffer: 32768, encoding: 'utf8' },
      (error, stdout, stderr) => {
        if (error && error.code !== 1) return resolve('Unknown')
        try {
          resolve(parse(error ? 1 : 0, stdout.trim() || stderr.trim()))
        } catch {
          resolve('Unknown')
        }
      },
    ).stdin?.end()
  })
}

const validProvider = (value: string) => /^[a-z0-9][a-z0-9_.-]{0,80}$/.test(value)

// Run on the user's own terminal. No transcript, shell, credential arguments or Fleet PTY history.
export function authenticate(repo: string, tool: Tool, provider = '') {
  need(!process.env.FLEET_ROLE && process.stdin.isTTY && process.stdout.isTTY, 'Sign in from a local terminal')
  const { auth, binary } = authTarget(repo, tool, provider)
  const result = spawnSync(binary, auth.login(provider), { cwd: repo, stdio: 'inherit' })
  return result.status === 0
}
