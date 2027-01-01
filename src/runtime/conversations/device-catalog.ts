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

export type ChatMode = NonNullable<Route['deviceMode']> | 'text'
const supported: Partial<Record<Tool, ChatMode[]>> = {
  codex: ['ask', 'edit', 'auto'],
  claude: ['ask', 'edit', 'auto'],
  pi: ['text', 'read', 'edit', 'auto'],
  agy: ['ask', 'plan', 'edit', 'auto'],
}

interface Choice {
  tool: string
  provider?: string
  models: string[]
  requiredModel?: boolean
  modes: ChatMode[]
  locked: ChatMode[]
  images: boolean
}

export function deviceCatalog(
  cwd: string,
  env: NodeJS.ProcessEnv,
  source: RemoteSource,
  execution: Pick<Execution, 'mode' | 'settings'>,
  signal: AbortSignal,
) {
  const workers = execution.mode === 'workers'
  function read(binary: string, args: string[]) {
    return new Promise<string>((resolve) => {
      execFile(
        binary,
        args,
        {
          cwd,
          env: { ...env, NO_COLOR: '1' },
          encoding: 'utf8',
          // Antigravity can refresh its model list over the network. Leave
          // room for that lookup inside the browser's 12 second deadline.
          timeout: args[0] === 'models' ? 8500 : 4000,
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

  function withMode(base: Route, mode: ChatMode) {
    const agent = { ...base }
    // Preserve existing Claude and Codex Bot bindings under explicit Host policies.
    if (mode === 'auto' && (!source.policy || agent.tool === 'agy' || agent.tool === 'pi')) agent.deviceMode = mode
    if (!workers && mode !== 'auto') {
      if (agent.tool === 'claude' || agent.tool === 'pi') agent.restricted = true
      if (mode === 'read' || mode === 'edit' || mode === 'plan' || (mode === 'ask' && !agent.restricted))
        agent.deviceMode = mode
    }
    return agent
  }

  function permissions(base: Route) {
    const candidates: ChatMode[] = supported[base.tool as Tool] ?? []
    function permitted(mode: ChatMode) {
      if (workers && mode !== 'ask') return false
      return canSend(source, withMode(base, mode), { ...execution, auto: mode === 'auto' })
    }
    const modes = candidates.filter(permitted)
    const locked = candidates.filter((mode) => !modes.includes(mode))
    return { modes, locked }
  }

  async function choices(tool: Tool, binary: string, details: boolean) {
    const rows: Choice[] = []
    if (!supported[tool]) return { rows, reason: 'adapter' }
    if (tool === 'pi' || tool === 'agy') {
      if (
        workers ||
        (tool === 'agy' &&
          source.policy &&
          (source.policy.mode !== 'self' ||
            (source.policy.vendors.length && !source.policy.vendors.includes('google'))))
      )
        return { rows, reason: 'policy' }
      if (tool === 'pi' && !(await supportsRestrictedPi(binary))) return { rows, reason: 'unsupported' }
      const flags = tool === 'pi' ? textOnly : []
      const output = await read(binary, [...flags, ...adapters[tool].catalog!])
      const catalog = parseCatalog(tool, output)
      const groups = new Map<string, { provider: string; images: boolean; names: Set<string> }>()
      for (const { provider, model, images = false } of catalog) {
        if (!validModelName(model)) continue
        const key = JSON.stringify([provider, images])
        const group = groups.get(key) ?? { provider, images, names: new Set<string>() }
        group.names.add(model)
        groups.set(key, group)
      }
      for (const { provider, images, names } of groups.values()) {
        const models = [...names]
        try {
          const access = permissions(hostRoute({ tool, provider, model: models[0] }, env))
          if (!access.modes.length) continue
          rows.push({
            tool,
            ...access,
            ...(tool === 'pi' ? { provider } : {}),
            requiredModel: true,
            models,
            images,
          })
        } catch {
          // Ignore provider IDs that the host cannot bind.
        }
      }
      return { rows, reason: groups.size ? 'policy' : 'models' }
    }

    try {
      const agent = hostRoute({ tool }, env)
      const access = permissions(agent)
      if (!access.modes.length) return { rows, reason: 'policy' }
      const hints = details ? adapters[tool].modelHints?.(binary, cwd) : undefined
      const models = (hints ?? []).filter((row) => row.provider === agent.provider).map((row) => row.model)
      rows.push({ tool, ...access, models, images: supportsImages(agent) })
    } catch {
      return { rows, reason: 'policy' }
    }
    return { rows }
  }

  return {
    tools() {
      // Never start a CLI to draw the picker. Availability, models and
      // execution modes are resolved together when a tool is selected.
      const installed = discover(env)
      return Object.keys(supported).map((tool) => ({ tool, installed: Object.hasOwn(installed, tool) }))
    },
    async list(details: boolean, selected?: string) {
      need(selected === undefined || Object.hasOwn(supported, selected), 'Invalid agent')
      const found = Object.entries(discover(env)).filter(([tool]) => selected === undefined || tool === selected)
      const results = await Promise.all(found.map(([tool, binary]) => choices(tool as Tool, binary, details)))
      const agents = results.flatMap(({ rows }) => rows)
      const blocked = results.flatMap(({ rows, reason }, i) => (rows.length ? [] : [{ tool: found[i][0], reason }]))
      return { agents, blocked }
    },
    supportsRestrictedPi,
    async select(
      input: { agent: string; model?: string; provider?: string; execution?: ChatMode },
      withImages = false,
    ) {
      const { agent: tool, model, provider } = input
      need(typeof tool === 'string' && tool !== 'native', 'Invalid agent')
      need(tool === 'pi' ? typeof provider === 'string' : provider === undefined, 'Invalid provider')
      const base = hostRoute({ tool, model, provider }, env)
      const mode = input.execution === undefined ? (tool === 'pi' ? 'text' : 'ask') : input.execution
      need(permissions(base).modes.includes(mode), 'Select an agent that supports this Device policy')
      const agent = withMode(base, mode)
      if (model !== undefined) {
        const { rows } = await choices(tool as Tool, agent.binary!, true)
        const choice = rows.find((row) => row.provider === provider && row.models.includes(model))
        need(choice, 'Invalid model')
        if (withImages) need(choice.images, 'Invalid attachments')
      }
      return agent
    },
  }
}
