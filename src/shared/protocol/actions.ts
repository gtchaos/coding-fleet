import { text } from '../text.ts'

export const capabilities = [
  'read',
  'chat',
  'create',
  'decision',
  'stop',
  'approval',
  'maintain',
  'code',
  'publish',
  'terminal',
  'agents',
  'projects',
] as const
export type Capability = (typeof capabilities)[number]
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
// Device conversation effects are closed over the paired target. A launch
// cannot carry a second target, a catalog edit or a native policy override.
export const conversationMethods = {
  usage: { permission: 'read', fields: [] },
  automations: { permission: 'read', fields: [] },
  list: { permission: 'read', fields: ['inbox'] },
  agents: { permission: 'create', fields: ['options', 'tool'] },
  editBot: {
    permission: 'create',
    fields: ['id', 'revision', 'expectedHome', 'name', 'role', 'agent', 'provider', 'execution', 'model'],
  },
  restartBot: { permission: 'create', fields: ['id', 'home'] },
  createBot: { permission: 'create', fields: ['id', 'name', 'role', 'agent', 'provider', 'execution', 'model'] },
  preview: { permission: 'read', fields: ['conversation'] },
  history: { permission: 'read', fields: ['conversation', 'before', 'limit'] },
  attachment: { permission: 'read', fields: ['conversation', 'item', 'marker'] },
  receipt: { permission: 'chat', fields: ['requestId'] },
  send: { permission: 'chat', fields: ['conversation', 'requestId', 'body', 'attachments'] },
  create: {
    permission: 'create',
    fields: ['requestId', 'body', 'agent', 'provider', 'execution', 'model', 'attachments', 'bot', 'botRevision'],
  },
  markRead: { permission: 'chat', fields: ['conversation', 'item'] },
  stop: { permission: 'stop', fields: ['conversation', 'attempt'] },
  answer: { permission: 'approval', fields: ['conversation', 'attempt', 'request', 'choice'] },
} as const satisfies Record<string, { permission: Capability; fields: readonly string[] }>

export function exactFields(a: Record<string, unknown>, keys: readonly string[]) {
  return (
    !!a &&
    typeof a === 'object' &&
    !Array.isArray(a) &&
    Object.keys(a).length === keys.length &&
    keys.every((k) => Object.hasOwn(a, k))
  )
}
export type Action = keyof typeof methods
export type RemoteMethod = `remote.${Action}`
export function remoteAction(method: string) {
  const action = method.startsWith('remote.') ? method.slice('remote.'.length) : ''
  return isAction(action) ? action : undefined
}
export function isAction(value: string): value is Action {
  return Object.hasOwn(methods, value)
}
export const uploadLimit = 8 * 1024 * 1024
export const uploadCount = 6
export interface Upload {
  name: string
  bytes: string
}
export function validUploads(files: unknown): files is Upload[] {
  if (!Array.isArray(files) || !files.length || files.length > uploadCount) return false
  let size = 0
  for (const file of files) {
    if (
      !exactFields(file, ['name', 'bytes']) ||
      !text(file.name) ||
      file.name.length > 255 ||
      file.name === '.' ||
      file.name === '..' ||
      /[\\/\u0080-\u009f\u2028-\u202e\u2066-\u2069]/u.test(file.name) ||
      typeof file.bytes !== 'string' ||
      !file.bytes ||
      file.bytes.length % 4 ||
      file.bytes.length > Math.ceil(uploadLimit / 3) * 4
    )
      return false
    try {
      const bytes = atob(file.bytes)
      size += bytes.length
      if (size > uploadLimit || btoa(bytes) !== file.bytes) return false
    } catch {
      return false
    }
  }
  return true
}
// The field allowlist also describes what a successful check has established.
type ActionRequest = {
  [K in Action]: {
    action: K
    input: Record<(typeof methods)[K]['fields'][number], string> &
      (K extends 'create' ? { members?: string; team?: string } : unknown) &
      (K extends 'create' | 'chat' ? { attachments?: Upload[] } : unknown)
  }
}[Action]

export function validRequest(request: {
  action: Action | undefined
  input: Record<string, unknown>
}): request is ActionRequest {
  return request.action !== undefined && valid(request.action, request.input)
}

export function valid(action: Action, a: Record<string, unknown>) {
  const keys = methods[action].fields
  const multi = action === 'create' && a && Object.hasOwn(a, 'members')
  if (multi && !text(a.members)) return false
  const team = action === 'create' && a && Object.hasOwn(a, 'team')
  if (team && (multi || !text(a.team) || !/^run_[a-f0-9]{24}$/.test(a.team))) return false
  const attached = (action === 'chat' || action === 'create') && a && Object.hasOwn(a, 'attachments')
  if (
    !exactFields(a, [
      ...keys,
      ...(team ? ['team'] : []),
      ...(multi ? ['members'] : []),
      ...(attached ? ['attachments'] : []),
    ])
  )
    return false
  if (attached && !validUploads(a.attachments)) return false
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
