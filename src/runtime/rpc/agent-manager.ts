import { fork } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { entryPoint } from '../../paths.ts'
import { need } from '../../governance/git.ts'
import { cleanEnv } from '../../agents/stream.ts'
import type { Fields } from '../../types.ts'
import type { workspaceUsage } from '../../store/usage.ts'
import type { workspace } from '../../store/workspace.ts'
import type { AgentAccess, agentInfo } from '../jobs/agent-update.ts'
import { callRuntime, deviceOperation } from './client.ts'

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
    async list(ws: Workspace, access: AgentAccess) {
      if (busy) return { agents: [], busy, result, revision }
      reading++
      try {
        // A denied listing must not leave a usage scan holding Runtime
        // busy after the caller has already received the rejection.
        const agentsInfo = (await deviceOperation({ op: 'remoteAgents', args: { ws, ...access } })) as Awaited<
          ReturnType<typeof agentInfo>
        >
        const totals = await callRuntime({ method: 'usage', workspace: ws, args: { scope: 'global' } })
          .then((r) => r.value as ReturnType<typeof workspaceUsage>)
          .catch(() => undefined)
        const agents = agentsInfo.map(({ tool, vendor, auth, version }) => {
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
        })
        return { agents, busy, result, revision }
      } finally {
        reading--
      }
    },
    async start(ws: Workspace, a: Fields, authorized: () => boolean, access: AgentAccess) {
      const choice = choices.find((c) => c.id === a.id)
      need(choice, 'Unknown command')
      need(!busy && !reading && revision === a.revision && authorized(), 'Stale request')
      const status = await callRuntime({ method: 'runtimeStatus', workspace: ws, args: {} })
      need(!(status.value as Fields).busy, 'Runtime busy')
      need(authorized() && !busy && !reading && revision === a.revision, 'Stale request')
      const child = fork(entryPoint('./runtime/jobs/agent-update'), [], {
        cwd: ws.root,
        env: cleanEnv(),
        execArgv: [],
        detached: true,
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      })
      busy = true
      const name = choice.tool + ' · ' + choice.label
      result = name + ' in progress'
      // The host owns the executable and all arguments. Never forward status
      // output, prompts or authentication material to a browser.
      let admitted = false
      const done = (ok: boolean) => {
        result = name + (ok ? ' finished. Refresh account status.' : ' failed. Check on host.')
        busy = false
      }
      return new Promise<{ status: 'requested' }>((resolve, reject) => {
        let finished = false
        const finish = (ok: boolean) => {
          if (finished) return
          finished = true
          done(ok)
          if (!admitted) reject(Error('Agent maintenance unavailable'))
        }
        child.once('exit', (code) => finish(code === 0))
        child.once('error', () => finish(false))
        child.once('message', (reply: Fields) => {
          if (reply.started === true) {
            admitted = true
            revision = randomUUID()
            resolve({ status: 'requested' })
          }
        })
        child.send({ choice, target: { ws, ...access } }, (error) => {
          if (error && child.connected) child.disconnect()
        })
      })
    },
  }
}
