import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { homedir } from 'node:os'
import { capabilities, cleanEnv } from '../agents/agents.ts'
import { authStatus } from '../agents/auth.ts'
import { cliVersion } from '../agents/doctor.ts'
import type { Fields, Tool } from '../types.ts'
import { need } from '../governance/git.ts'
import { acquireAgentAccess } from '../runtime/agent-access.ts'
import { callRuntime } from '../runtime/rpc/client.ts'
import type { workspaceUsage } from '../store/usage.ts'
import type { workspace } from '../store/workspace.ts'

type Workspace = ReturnType<typeof workspace>
export interface AgentCommand {
  tool: string
  action: 'update' | 'switch'
  label: string
  program: string
  args: string[]
}
export function agentManager(commands: AgentCommand[] = []) {
  const choices = commands.map((command) => {
    const { tool, action, label, program, args } = command
    need(
      typeof tool === 'string' &&
        ['update', 'switch'].includes(action) &&
        typeof label === 'string' &&
        label.length <= 64 &&
        isAbsolute(program) &&
        Array.isArray(args) &&
        args.every((s) => typeof s === 'string'),
      'Invalid agent command',
    )
    return { tool, action, label, id: randomUUID(), program, args }
  })
  let result = ''
  let busy = false
  let reading = 0
  let revision = randomUUID()
  return {
    busy: () => busy,
    async list(ws: Workspace) {
      if (busy) return { agents: [], busy, result, revision }
      reading++
      try {
        const usage = callRuntime({ method: 'usage', workspace: ws, args: { scope: 'global' } })
          .then((r) => r.value as ReturnType<typeof workspaceUsage>)
          .catch(() => undefined)
        const agents = await Promise.all(
          capabilities()
            .filter((c) => c.installed)
            .map(async ({ tool, vendor }) => {
              const [version, auth] = await Promise.all([
                cliVersion(ws.root, tool as Tool),
                authStatus(ws.root, tool as Tool),
              ])
              const totals = await usage
              const report = totals?.reports?.filter((r) => r.agent === tool).sort((a, b) => b.time - a.time)[0]
              const tokens = totals?.samples.filter((r) => r.agent === tool).reduce((n, s) => n + s.tokens, 0)
              return {
                tool,
                vendor,
                auth,
                version,
                tokens,
                report,
                actions: choices.filter((c) => c.tool === tool).map(({ id, label, action }) => ({ id, label, action })),
              }
            }),
        )
        return { agents, busy, result, revision }
      } finally {
        reading--
      }
    },
    async start(ws: Workspace, a: Fields, authorized: () => boolean) {
      const choice = choices.find((c) => c.id === a.id)
      need(choice && capabilities().some((c) => c.installed && c.tool === choice.tool), 'Unknown command')
      need(!busy && !reading && revision === a.revision && authorized(), 'Stale request')
      const status = await callRuntime({ method: 'runtimeStatus', workspace: ws, args: {} })
      need(!(status.value as Fields).busy, 'Runtime busy')
      need(authorized() && !busy && !reading && revision === a.revision, 'Stale request')
      const release = acquireAgentAccess('exclusive')
      busy = true
      revision = randomUUID()
      const name = choice.tool + ' · ' + choice.label
      result = name + ' in progress'
      // The host owns the executable and all arguments. Never forward status
      // output, prompts or authentication material to a browser.
      const done = (ok: boolean) => {
        release()
        result = name + (ok ? ' finished. Refresh account status.' : ' failed. Check on host.')
        busy = false
        revision = randomUUID()
      }
      try {
        execFile(
          choice.program,
          choice.args,
          { cwd: homedir(), env: cleanEnv(), timeout: 120000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024 },
          (error) => done(!error),
        ).stdin?.end()
      } catch {
        done(false)
      }
      return { status: 'requested' }
    },
  }
}
export function previewOrigins(values: string[] = []) {
  return values.map((value) => {
    const url = new URL(value)
    need(url.protocol === 'https:' && url.origin === value, 'Use a dedicated HTTPS preview origin')
    return url.origin
  })
}
