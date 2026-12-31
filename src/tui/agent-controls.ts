import { upgradeMenu, upgradeTitle } from './workspace-upgrade.ts'
import type { Adapter, Fields, Route, Tool } from '../types.ts'
import { adapters } from '../agents/adapters.ts'
import { discover, type capabilities } from '../agents/agents.ts'
import { authStatus } from '../agents/auth.ts'
import { doctor, nativeModels, checks, agentStatus } from '../agents/doctor.ts'
import { nextLabel } from './words.ts'
import type { Choice } from './chat.ts'

type Show = (choice: Choice) => void
const hint = '↑↓ choose · Enter select · Esc cancel'

// Only probe on demand. Keep the selected row and any search text while results arrive.
function statuses(repo: string, draw: () => void) {
  const states = new Map<string, string>()
  return (tool: string, provider = '') => {
    if (!Object.hasOwn(adapters, tool)) return 'Unknown'
    const id = tool as Tool,
      auth = adapters[id].auth
    if (!auth) return 'Unknown'
    if (auth.provider && !provider) return 'Per provider'
    const key = tool + ' ' + (auth.provider ? provider : '')
    if (!states.has(key)) {
      states.set(key, 'Checking…')
      void authStatus(repo, id, provider).then((result) => {
        states.set(key, result)
        draw()
      })
    }
    return states.get(key)!
  }
}

interface AgentPicker {
  repo: string
  tasks: Fields[]
  index: number
  tools: ReturnType<typeof capabilities>
  participant: (task: string) => Route | undefined
  draw: () => void
  auto: boolean
  select: (tool: Tool | 'auto', requiresModel: boolean) => void
  open: (task: string) => void
}

export function agentPicker({ repo, tasks, index, tools, participant, draw, auto, select, open }: AgentPicker): Choice {
  const status = statuses(repo, draw)
  const tiers = new Map(tools.map((tool) => [tool.tool, tool.tier]))
  const items = tasks.map((t, i) => ({
    value: 'chat:' + t.task,
    label: t.task + ' · ' + t.tool,
    get description() {
      return [
        i === index ? 'Current chat' : nextLabel(t.state),
        status(t.tool, participant(t.task)?.provider),
        tiers.get(t.tool),
      ]
        .filter(Boolean)
        .join(' · ')
    },
  }))
  for (const c of tools) {
    if (c.tool === tasks[0]?.tool && tasks[0].task === 'leader') continue
    items.push({
      value: 'tool:' + c.tool,
      label: c.tool,
      get description() {
        const action = c.requiresModel ? 'Choose model' : c.vendor
        return 'New chat · ' + action + ' · ' + status(c.tool) + ' · ' + c.tier
      },
    })
  }
  if (auto) items.push({ label: 'Auto', value: 'auto', description: 'Use Fleet routing' })
  return {
    id: 'agents',
    title: 'Switch agent',
    items,
    current: items[index]?.value,
    search: 'Search agents',
    hint: '↑↓ select · Enter open · Esc cancel',
    pick(value) {
      if (value.startsWith('chat:')) return open(value.slice('chat:'.length))
      if (value === 'auto') return select('auto', false)
      const tool = tools.find((c) => 'tool:' + c.tool === value)
      if (tool) select(tool.tool as Tool, tool.requiresModel)
    },
  }
}

export function confirmAction(show: Show, title: string, detail: string, label: string, run: () => void) {
  show({
    id: 'confirm-' + title,
    requireEnter: true,
    title,
    detail,
    hint,
    items: [
      { label: 'Cancel', value: 'cancel' },
      { label, value: 'yes' },
    ],
    pick: (value) => {
      if (value === 'yes') run()
    },
  })
}

export function authPicker(
  repo: string,
  arg: string,
  routes: Route[],
  show: Show,
  draw: () => void,
  run: (tool: Tool, provider: string) => void,
) {
  const tools = discover(),
    status = statuses(repo, draw)
  function select(value: string) {
    if (!Object.hasOwn(tools, value)) throw Error('Choose an installed agent with /login')
    const tool = value as Tool,
      auth = adapters[tool].auth
    if (!auth) throw Error('Use the native ' + tool + ' CLI for authentication')
    const proceed = (provider: string) => run(tool, provider)
    if (!auth.provider) return proceed('')
    const providers = routes.filter((r) => r.tool === tool).map((r) => r.provider)
    const ids = new Set([...providers, ...nativeModels(repo, tool, tools[tool]).map((m) => m.provider)])
    show({
      id: 'providers',
      title: tool + ' · choose provider',
      search: 'Search providers',
      hint,
      items: [...[...ids].map((id) => ({ value: id, label: id })), { label: 'Enter provider ID…', value: '' }],
      pick: (id) =>
        id
          ? proceed(id)
          : show({
              id: 'provider',
              title: 'Provider ID',
              initial: '',
              placeholder: 'e.g. openai-codex',
              items: [],
              hint: 'Provider ID only · Enter continue · Esc cancel',
              pick: (value) => proceed(value.trim()),
            }),
    })
  }
  if (arg) return select(arg.toLowerCase())
  if (!Object.keys(tools).length) throw Error('No installed agent · /doctor')
  show({
    id: 'login',
    title: 'Check status or sign in',
    search: 'Search agents',
    hint,
    items: (Object.keys(tools) as Tool[]).map((tool) => ({
      label: tool,
      value: tool,
      get description() {
        return adapters[tool].auth ? status(tool) : 'Use native CLI'
      },
    })),
    pick: select,
  })
}

export function modelPicker(
  repo: string,
  tool: Tool,
  current: Route | undefined,
  show: Show,
  select: (provider?: string, model?: string, effort?: string) => void,
) {
  const binary = discover()[tool]
  if (!binary) throw Error('Agent no longer installed · /agents')
  const adapter = adapters[tool]
  const catalog: ReturnType<NonNullable<Adapter['modelHints']>> =
    adapter.modelHints?.(binary, repo) ?? nativeModels(repo, tool, binary)
  const items = catalog.map(({ provider, model }, i) => ({ label: model, description: provider, value: String(i) }))
  if (current?.model && !catalog.some((m) => m.model === current.model && m.provider === current.provider)) {
    catalog.push({ provider: current.provider, model: current.model })
    items.push({ label: current.model, description: current.provider, value: String(items.length) })
  }
  if (adapter.vendor && !adapter.modelPattern)
    items.unshift({ value: 'default', label: 'Native default', description: adapter.vendor })
  items.push({ value: 'custom', label: 'Enter model ID…', description: adapter.vendor ?? 'provider/model' })
  function effort(provider?: string, model?: string) {
    if (!adapter.effort) return select(provider, model)
    const levels = catalog.find((m) => m.provider === provider && m.model === model)?.efforts
    show({
      id: 'effort',
      title: 'Reasoning effort · ' + tool,
      detail: 'Support depends on the selected model.',
      hint,
      items: ['Default', 'low', 'medium', 'high', 'xhigh']
        .filter((l) => l === 'Default' || !levels || levels.includes(l))
        .map((label) => ({ label, value: label === 'Default' ? '' : label })),
      pick: (value) => select(provider, model, value || undefined),
    })
  }
  show({
    id: 'models',
    detail: adapter.modelHints ? 'Suggestions only · access depends on your account' : undefined,
    title: 'Model · ' + tool,
    search: 'Search models',
    current: current?.model
      ? String(catalog.findIndex((m) => m.provider === current.provider && m.model === current.model))
      : undefined,
    items,
    hint,
    pick: (key) => {
      if (key === 'default') return effort()
      if (key !== 'custom') return effort(catalog[Number(key)].provider, catalog[Number(key)].model)
      show({
        id: 'model-id',
        title: 'Model ID · ' + tool,
        items: [],
        initial: '',
        placeholder: adapter.vendor ? 'Model ID' : 'provider/model',
        hint: 'Enter continue · Esc cancel',
        pick: (value) => {
          const id = value.trim(),
            slash = id.indexOf('/')
          if (!adapter.vendor && slash < 1) throw Error('Use provider/model')
          effort(adapter.vendor ?? id.slice(0, slash), adapter.vendor ? id : id.slice(slash + 1))
        },
      })
    },
  })
}

export async function diagnostics(repo: string, show: Show): Promise<Choice> {
  const report = await doctor(repo)
  const installed = report.agents.filter((c) => c.installed)
  const items = installed.map((c) => ({ value: c.tool, label: c.tool, description: 'Installed · ' + agentStatus(c) }))
  if (!items.length)
    items.push({ label: 'Agents', value: 'agents', description: 'Install and sign in to a supported coding agent' })
  return {
    id: 'doctor',
    title: 'Local environment',
    search: 'Search checks',
    hint,
    items: [
      {
        label: upgradeTitle,
        value: 'workspace-upgrade',
        description: report.workspaceUpgrade.unavailable
          ? 'Unavailable'
          : report.workspaceUpgrade.roots.length + ' roots',
      },
      ...items,
      ...checks(report).map(([label, description]) => ({ label, description, value: label })),
    ],
    pick(value) {
      if (value === 'workspace-upgrade') show(upgradeMenu(report.workspaceUpgrade, show))
    },
  }
}
