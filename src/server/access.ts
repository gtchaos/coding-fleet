import { need, text } from '../governance/git.ts'

import { capabilities, type Capability, isAction, methods, exactFields } from '../shared/protocol/actions.ts'
export function grants(value: string | undefined): Capability[] {
  if (value === undefined) return []
  const list = value.split(',')
  need(
    list.every((c) => capabilities.some((v) => v === c)) && new Set(list).size === list.length,
    'Use --allow ' + capabilities.join(',') + ' or a subset',
  )
  need(!list.includes('create') || list.includes('chat'), 'Use --allow chat,create to start conversations')
  need(!list.includes('publish') || list.includes('code'), 'Publication requires code access')
  return list as Capability[]
}

// Every phone method must declare both its grant and its accepted fields.
// Only the conversation methods can be forwarded as remote.* RPCs.
const hostMethods: Record<string, [Capability | 'observe', ...string[]]> = {
  agents: ['agents'],
  agentAction: ['agents', 'id', 'revision'],
  projects: ['projects', 'branch'],
  terminal: ['terminal', 'op', 'id', 'seq', 'input', 'tree'],
  repository: ['code', 'kind', 'runId', 'head', 'path'],
  publish: ['publish', 'runId', 'target'],
  merge: ['publish', 'runId', 'target'],
  pushKey: ['observe'],
  push: ['observe', 'subscription'],
  status: ['maintain'],
  maintenance: ['maintain', 'action', 'revision', 'instance', 'wait'],
}

export function phonePermission(name: string) {
  if (isAction(name)) return methods[name].permission
  return Object.hasOwn(hostMethods, name) ? hostMethods[name][0] : undefined
}
export function validHostFields(name: string, a: Record<string, unknown>) {
  if (name === 'repository' && a && Object.hasOwn(a, 'member'))
    return text(a.member) && exactFields(a, [...hostMethods.repository.slice(1), 'member'])
  return Object.hasOwn(hostMethods, name) && exactFields(a, hostMethods[name].slice(1))
}
