import { need, text } from '../governance/git.ts'

export const conversationGrants = ['chat', 'decision', 'stop', 'create', 'approval'] as const
export const capabilities = [
  ...conversationGrants,
  'maintain',
  'code',
  'publish',
  'terminal',
  'agents',
  'projects',
] as const
export type Capability = (typeof capabilities)[number]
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

// One allowlist for HTTP routing and the Runtime's admission check.
export const methods = {
  create: { permission: 'create', fields: ['agent', 'message', 'requestId'] },
  created: { permission: 'create', fields: ['requestId'] },
  chat: { permission: 'chat', fields: ['runId', 'requestId', 'name', 'expected', 'message'] },
  receipt: { permission: 'chat', fields: ['runId', 'requestId'] },
  approval: { permission: 'approval', fields: ['runId', 'gate', 'attempt', 'choice'] },
  decision: { permission: 'decision', fields: ['runId', 'gate', 'message'] },
  stop: { permission: 'stop', fields: ['runId', 'name', 'attempt'] },
} as const
export type Action = keyof typeof methods
export type RemoteMethod = `remote.${Action}`
export function remoteAction(method: string) {
  const action = method.startsWith('remote.') ? method.slice('remote.'.length) : ''
  return isAction(action) ? action : undefined
}
export function isAction(value: string): value is Action {
  return Object.hasOwn(methods, value)
}
export function valid(action: Action, a: Record<string, unknown>) {
  const keys = methods[action].fields
  if (!a || typeof a !== 'object' || Object.keys(a).length !== keys.length || !keys.every((k) => Object.hasOwn(a, k)))
    return false
  const launch = action === 'create' || action === 'created'
  if (!launch && (!text(a.runId) || !/^run_[a-f0-9]{24}$/.test(a.runId))) return false
  if (launch || action === 'chat' || action === 'receipt') {
    if (
      !text(a.requestId) ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(a.requestId)
    )
      return false
    if (action === 'receipt' || action === 'created') return true
  }
  if (action === 'approval')
    return text(a.gate) && text(a.attempt) && (a.choice === 'allow_once' || a.choice === 'reject_once')
  if (action === 'stop') return text(a.name) && text(a.attempt)
  if (typeof a.message !== 'string' || a.message.length > 4000) return false
  if (action === 'create') return text(a.agent) && text(a.message.replace(/[\t\n]/g, ' '))
  return action === 'decision'
    ? text(a.gate) && text(a.message)
    : text(a.name) && text(a.expected) && text(a.message.replace(/[\t\n]/g, ' '))
}
