import { execFile } from 'node:child_process'
import { adapters } from '../../agents/adapters.ts'
import { discover, hostRoute, validModelName } from '../../agents/agents.ts'
import { parseCatalog } from '../../agents/catalog.ts'
import { supportsTextOnly, textOnly } from '../../agents/pi.ts'
import type { Route, Tool } from '../../types.ts'
import { need } from '../../governance/git.ts'
import type { RemoteSource } from '../../devices/source.ts'
import { canSend, type Execution } from './access.ts'

export function supportsImages(agent: Route) {
  return agent.transport !== 'acp' && (agent.tool === 'claude' || agent.tool === 'codex')
}

interface Choice {
  tool: string
  provider?: string
  models: string[]
  requiredModel?: boolean
  textOnly?: boolean
  images: boolean
}

export function deviceCatalog(
  cwd: string,
  env: NodeJS.ProcessEnv,
  source: RemoteSource,
  execution: Execution,
  signal: AbortSignal,
) {
  const restricted = execution.mode === 'self' && !execution.auto
  function read(binary: string, args: string[]) {
    return new Promise<string>((resolve) => {
      execFile(
        binary,
        args,
        {
          cwd,
          env: { ...env, NO_COLOR: '1' },
          encoding: 'utf8',
          timeout: 4000,
          killSignal: 'SIGKILL',
          maxBuffer: 512 * 1024,
          signal,
        },
        (error, out) => resolve(error ? '' : out),
      ).stdin?.end()
    })
  }

  async function supportsRestrictedPi(binary: string) {
    return supportsTextOnly(await read(binary, ['--help']))
  }

  function allowed(input: { tool: string; model?: string; provider?: string }) {
    const agent = hostRoute(input, env)
    if (restricted) agent.restricted = true
    need(canSend(source, agent, execution), 'Select an agent that supports this Device policy')
    return agent
  }

  async function choices(tool: Tool, binary: string, details: boolean) {
    const rows: Choice[] = []
    if (tool === 'pi' || tool === 'agy') {
      if (execution.mode !== 'self' || (tool === 'agy' && !execution.auto)) return { rows, reason: 'policy' }
      if (tool === 'pi' && restricted && !(await supportsRestrictedPi(binary))) return { rows, reason: 'unsupported' }
      const flags = tool === 'pi' && restricted ? textOnly : []
      const output = await read(binary, [...flags, ...adapters[tool].catalog!])
      const catalog = parseCatalog(tool, output)
      const groups = new Map<string, Set<string>>()
      for (const { provider, model } of catalog) {
        if (!validModelName(model)) continue
        const group = groups.get(provider) ?? new Set<string>()
        group.add(model)
        groups.set(provider, group)
      }
      for (const [provider, group] of groups) {
        const models = [...group]
        try {
          allowed({ tool, provider, model: models[0] })
        } catch {
          continue
        }
        rows.push({
          tool,
          ...(tool === 'pi' ? { provider, textOnly: restricted } : {}),
          requiredModel: true,
          models,
          images: false,
        })
      }
      return { rows, reason: groups.size ? 'policy' : 'models' }
    }

    try {
      const agent = allowed({ tool })
      const hints = details ? adapters[tool].modelHints?.(binary, cwd) : undefined
      const models = (hints ?? []).filter((row) => row.provider === agent.provider).map((row) => row.model)
      rows.push({ tool, models, images: supportsImages(agent) })
    } catch {
      return { rows, reason: 'policy' }
    }
    return { rows }
  }

  return {
    async list(details: boolean) {
      const found = Object.entries(discover(env))
      const results = await Promise.all(found.map(([tool, binary]) => choices(tool as Tool, binary, details)))
      const agents = results.flatMap(({ rows }) => rows)
      const blocked = results.flatMap(({ rows, reason }, i) => (rows.length ? [] : [{ tool: found[i][0], reason }]))
      return { agents, blocked }
    },
    supportsRestrictedPi,
    async select(input: { agent: string; model?: string; provider?: string; textOnly?: boolean }) {
      const { agent: tool, model, provider } = input
      need(typeof tool === 'string' && tool !== 'native', 'Invalid agent')
      need(tool === 'pi' ? typeof provider === 'string' : provider === undefined, 'Invalid provider')
      need(input.textOnly === (tool === 'pi' ? restricted : undefined), 'Agent policy changed')
      const agent = allowed({ tool, model, provider })
      if (model !== undefined) {
        const { rows } = await choices(tool as Tool, agent.binary!, true)
        need(
          rows.some((row) => row.provider === provider && row.models.includes(model)),
          'Invalid model',
        )
      }
      return agent
    },
  }
}
