import type { Adapter, Fields, Route, Tool } from '../types.ts'
import { adapters } from '../agents/adapters.ts'
import { discover, capabilities, vendorList } from '../agents/agents.ts'
import { authStatus } from '../agents/auth.ts'
import { doctor, nativeModels, checks, agentStatus } from '../agents/doctor.ts'
import { choose } from '../orchestration/leader.ts'
import { nextLabel } from './words.ts'
import type { Choice } from './chat.ts'

type Show = (choice: Choice) => void
type Action = 'login' | 'logout'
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
  options: Fields
  tasks: Fields[]
  index: number
  tools: ReturnType<typeof capabilities>
  participant: (task: string) => Route | undefined
  draw: () => void
  model: (tool: string) => void
  start: (agent: Route) => void
  open: (task: string) => void
}

export function agentPicker({
  repo,
  options,
  tasks,
  index,
  tools,
  participant,
  draw,
  model,
  start,
  open,
}: AgentPicker): Choice {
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
  // Existing runs stay pinned to their leader. A different CLI starts with an empty prompt.
  const routes = new Map<string, Route>()
  for (const c of tools) {
    if (c.tool === tasks[0]?.tool) continue
    if (
      c.requiresModel ||
      options.model ||
      options.provider ||
      (options.transport && !c.transports.includes(options.transport)) ||
      (options.effort && !c.effort)
    ) {
      items.push({
        value: 'model:' + c.tool,
        label: c.tool,
        get description() {
          return '/model · ' + status(c.tool) + ' · ' + c.tier
        },
      })
      continue
    }
    const key = 'new:' + c.tool
    routes.set(key, choose(repo, { ...options, agent: c.tool }))
    items.push({
      value: key,
      label: c.tool,
      get description() {
        return 'New chat · ' + c.vendor + ' · ' + status(c.tool) + ' · ' + c.tier
      },
    })
  }
  return {
    id: 'agents',
    title: 'Switch agent',
    items,
    current: items[index]?.value,
    search: 'Search agents',
    hint: '↑↓ select · Enter open · Esc cancel',
    pick(value) {
      if (value.startsWith('model:')) return model(value.slice(6))
      const route = routes.get(value)
      if (route) start(route)
      else open(value.slice('chat:'.length))
    },
  }
}

function confirmAction(show: Show, title: string, detail: string, label: string, run: () => void) {
  show({
    id: 'confirm-' + title,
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
  action: Action,
  arg: string,
  routes: Route[],
  show: Show,
  draw: () => void,
  run: (tool: Tool, provider: string) => void,
) {
  const tools = discover(),
    status = statuses(repo, draw)
  function select(value: string) {
    if (!Object.hasOwn(tools, value)) throw Error('Choose an installed agent with /' + action)
    const tool = value as Tool,
      auth = adapters[tool].auth
    if (!auth) throw Error('Use the native ' + tool + ' CLI for authentication')
    function proceed(provider: string) {
      if (action === 'login') return run(tool, provider)
      confirmAction(
        show,
        'Sign out of ' + tool + (provider ? ' · ' + provider : '') + '?',
        'This can affect other tasks and terminals using the same credentials.',
        'Sign out',
        () => run(tool, provider),
      )
    }
    if (!auth.provider) return proceed('')
    const providers = routes.filter((r) => r.tool === tool).map((r) => r.provider)
    const ids = new Set([...providers, ...nativeModels(repo, tool, tools[tool]).map((m) => m.provider)])
    show({
      id: 'providers',
      title: tool + ' · ' + action,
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
    id: action,
    title: action === 'login' ? 'Sign in to an agent' : 'Sign out of an agent',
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
  options: Fields,
  current: Route | undefined,
  active: boolean,
  show: Show,
  apply: (agent: Route) => void,
  draw: () => void,
  selected?: string,
) {
  const tools = discover(),
    allowed = vendorList(options.vendors),
    status = statuses(repo, draw)
  const candidates = capabilities(tools).filter(
    (c) =>
      c.installed &&
      (!options.transport || c.transports.includes(options.transport)) &&
      (!allowed.length || c.vendor === 'backend' || allowed.includes(c.vendor)),
  )
  function select(agent: string, provider?: string, model?: string, effort?: string) {
    const route = choose(repo, { ...options, agent, provider, model, effort })
    if (allowed.length && !allowed.includes(route.vendor)) throw Error('Provider outside authorized vendors')
    if (active)
      confirmAction(
        show,
        'Start a new chat?',
        'The current run keeps its agent and can be reopened with /resume.',
        'Use ' + route.tool + ' · ' + (model ?? 'default'),
        () => apply(route),
      )
    else apply(route)
  }
  function models(value: string) {
    if (value === 'auto') return select(value)
    const tool = value as Tool,
      adapter = adapters[tool]
    const catalog: ReturnType<NonNullable<Adapter['modelHints']>> =
      adapter.modelHints?.(tools[tool], repo) ?? nativeModels(repo, tool, tools[tool])
    const items = catalog.map(({ provider, model }, i) => ({ label: model, description: provider, value: String(i) }))
    if (
      current?.tool === tool &&
      current.model &&
      !catalog.some((m) => m.model === current.model && m.provider === current.provider)
    ) {
      catalog.push({ provider: current.provider, model: current.model })
      items.push({ label: current.model, description: current.provider, value: String(items.length) })
    }
    if (adapter.vendor && !adapter.modelPattern)
      items.unshift({ value: 'default', label: 'Native default', description: adapter.vendor })
    items.push({ value: 'custom', label: 'Enter model ID…', description: adapter.vendor ?? 'provider/model' })
    function effort(provider?: string, model?: string) {
      if (!adapter.effort) return select(tool, provider, model)
      const levels = catalog.find((m) => m.provider === provider && m.model === model)?.efforts
      show({
        id: 'effort',
        title: 'Reasoning effort · ' + tool,
        detail: 'Support depends on the selected model.',
        hint,
        items: ['Default', 'low', 'medium', 'high', 'xhigh']
          .filter((l) => l === 'Default' || !levels || levels.includes(l))
          .map((label) => ({ label, value: label === 'Default' ? '' : label })),
        pick: (value) => select(tool, provider, model, value || undefined),
      })
    }
    show({
      id: 'models',
      detail: adapter.modelHints ? 'Suggestions only · access depends on your account' : undefined,
      title: 'Model · ' + tool,
      search: 'Search models',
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
  if (selected && candidates.some((c) => c.tool === selected)) return models(selected)
  show({
    id: 'model',
    title: 'Leader for a new chat',
    search: 'Search agents',
    hint,
    pick: models,
    items: [
      { label: 'Auto', value: 'auto', description: 'Use Fleet routing' },
      ...candidates.map((c) => ({
        label: c.tool,
        value: c.tool,
        get description() {
          return [c.vendor === 'backend' ? 'Choose provider and model' : c.vendor, status(c.tool), c.tier].join(' · ')
        },
      })),
    ],
  })
}

export function usageView(rows: Fields[]): Choice {
  return {
    id: 'usage',
    title: 'Reported tokens · current run',
    detail: '? = unreported · excludes subscription quotas',
    hint,
    items: rows.map((t) => ({ label: t.task + ' · ' + t.tool, description: t.tokens, value: t.task })),
    pick: () => {},
  }
}

export async function diagnostics(repo: string): Promise<Choice> {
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
    items: [...items, ...checks(report).map(([label, description]) => ({ label, description, value: label }))],
    pick: () => {},
  }
}
