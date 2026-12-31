import { capabilities, discover, route } from '../../../../agents/agents.ts'
import { checkStart, nativeModels } from '../../../../agents/doctor.ts'

// A passive view may inspect installed tools. It must never run a CLI.
// Only agy has a host-selected default among tools requiring a model.
function candidates(tools: ReturnType<typeof discover>) {
  return capabilities(tools).filter((c) => c.installed && (!c.requiresModel || c.tool === 'agy'))
}

export function availableRunTools(env: NodeJS.ProcessEnv) {
  return candidates(discover(env)).map((c) => c.tool)
}

export function runAgent(root: string, tool: string, vendors: string[]) {
  const tools = discover()
  const agent = candidates(tools).find((c) => c.tool === tool)
  if (!agent || (vendors.length && !vendors.includes(agent.vendor))) return
  try {
    const model = tool === 'agy' ? nativeModels(root, 'agy', tools.agy, 20000)[0]?.model : undefined
    const selected = route({ tool, model })
    checkStart(root, selected, false)
    return selected
  } catch {
    return undefined
  }
}
