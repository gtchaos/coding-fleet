import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { capabilities, cleanEnv } from '../../agents/agents.ts'
import { authStatus } from '../../agents/auth.ts'
import { cliVersion } from '../../agents/doctor.ts'
import type { Tool } from '../../types.ts'
import { need } from '../../governance/git.ts'
import { workspace } from '../../store/workspace.ts'
import { devicePermissions } from '../../store/grants/devices.ts'
import { acquireAgentAccess } from '../agent-access.ts'
import type { AgentCommand } from '../rpc/agent-manager.ts'

export type AgentAccess = { device: string; origin: string; page?: string; revision: number }
export type AgentTarget = AgentAccess & { ws: ReturnType<typeof workspace> }
function check({ ws, origin, page, device, revision }: AgentTarget) {
  need(
    !process.env.FLEET_ROLE && !process.env.FLEET_TURN && isDeepStrictEqual(workspace(ws.root), ws),
    'Workspace changed',
  )
  need(devicePermissions(ws, origin, device, revision, page).includes('agents'), 'Access revoked')
}
export async function agentInfo(target: AgentTarget) {
  check(target)
  const agents = await Promise.all(
    capabilities()
      .filter((c) => c.installed)
      .map(async ({ tool, vendor }) => {
        const [version, auth] = await Promise.all([
          cliVersion(target.ws.root, tool as Tool),
          authStatus(target.ws.root, tool as Tool),
        ])
        return { tool, vendor, auth, version }
      }),
  )
  check(target)
  return agents
}

// The process holding the cross-installation lock must outlive both the
// Server connection and the Runtime listener once the command is admitted.
if (process.connected && process.argv[1] === fileURLToPath(import.meta.url)) {
  process.once('message', ({ target, choice }: { target: AgentTarget; choice: AgentCommand }) => {
    const release = acquireAgentAccess('exclusive')
    try {
      need(
        process.connected &&
          isAbsolute(choice.program) &&
          capabilities().some((c) => c.installed && c.tool === choice.tool),
        'Agent unavailable',
      )
      check(target)
      const child = execFile(
        choice.program,
        choice.args,
        { cwd: homedir(), env: cleanEnv(), timeout: 120000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024 },
        (error) => {
          release()
          process.exitCode = error ? 1 : 0
          if (process.connected) process.disconnect()
        },
      )
      child.stdin?.end()
      child.once('spawn', () => process.send?.({ started: true }, undefined, undefined, () => {}))
    } catch (error) {
      release()
      throw error
    }
  })
}
