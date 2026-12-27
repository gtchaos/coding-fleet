import { need, text } from '../governance/git.ts'

export const capabilities = ['chat', 'decision', 'stop'] as const
export type Capability = (typeof capabilities)[number]
export function grants(value: string | undefined): Capability[] {
  if (value === undefined) return []
  const list = value.split(',')
  need(
    list.every((c) => capabilities.some((v) => v === c)) && new Set(list).size === list.length,
    'Use --allow chat,decision,stop or a subset',
  )
  return list as Capability[]
}

// One allowlist for HTTP routing and the Runtime's admission check.
export const methods = {
  chat: { permission: 'chat', fields: ['runId', 'requestId', 'name', 'expected', 'message'] },
  receipt: { permission: 'chat', fields: ['runId', 'requestId'] },
  decision: { permission: 'decision', fields: ['runId', 'gate', 'message'] },
  stop: { permission: 'stop', fields: ['runId', 'name', 'attempt'] },
} as const
export type Action = keyof typeof methods
export function isAction(value: string): value is Action {
  return Object.hasOwn(methods, value)
}
export function valid(action: Action, a: Record<string, unknown>) {
  const keys = methods[action].fields
  if (!a || typeof a !== 'object' || Object.keys(a).length !== keys.length || !keys.every((k) => Object.hasOwn(a, k)))
    return false
  if (!text(a.runId) || !/^run_[a-f0-9]{24}$/.test(a.runId)) return false
  if (action === 'chat' || action === 'receipt') {
    if (
      !text(a.requestId) ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(a.requestId)
    )
      return false
    if (action === 'receipt') return true
  }
  if (action === 'stop') return text(a.name) && text(a.attempt)
  if (typeof a.message !== 'string' || a.message.length > 4000) return false
  return action === 'decision'
    ? text(a.gate) && text(a.message)
    : text(a.name) && text(a.expected) && text(a.message.replace(/[\t\n]/g, ' '))
}
