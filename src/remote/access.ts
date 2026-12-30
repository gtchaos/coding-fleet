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
// Every phone method must declare both its grant and its accepted fields.
// Only the conversation methods above can be forwarded as remote.* RPCs.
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
function exactFields(a: Record<string, unknown>, keys: readonly string[]) {
  return (
    !!a &&
    typeof a === 'object' &&
    !Array.isArray(a) &&
    Object.keys(a).length === keys.length &&
    keys.every((k) => Object.hasOwn(a, k))
  )
}
export function validHostFields(name: string, a: Record<string, unknown>) {
  if (name === 'repository' && a && Object.hasOwn(a, 'member'))
    return text(a.member) && exactFields(a, [...hostMethods.repository.slice(1), 'member'])
  return Object.hasOwn(hostMethods, name) && exactFields(a, hostMethods[name].slice(1))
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
interface Upload {
  name: string
  bytes: string
}
function validUploads(files: unknown): files is Upload[] {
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
    const bytes = Buffer.from(file.bytes, 'base64')
    size += bytes.length
    if (size > uploadLimit || bytes.toString('base64') !== file.bytes) return false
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
