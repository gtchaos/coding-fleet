import { isDeepStrictEqual } from 'node:util'
import { createHash } from 'node:crypto'
import { need } from '../../governance/git.ts'
import {
  type grantRepository,
  type Grant,
  type GrantRef,
  type AgentPolicy,
  type Access,
  validScope,
  sameTarget,
} from './repository.ts'

export interface RemoteSource extends GrantRef {
  version: 1
  base?: string
  allow: Access[]
  policy?: AgentPolicy
}
const prefix = 'remote:v1:'
export function proposalKey(owner: string, scope: string, conversation: string, input: string) {
  return (
    prefix +
    createHash('sha256')
      .update(JSON.stringify([owner, scope, conversation, input]))
      .digest('hex')
  )
}
export function requestKey(grant: GrantRef, clientId: string) {
  need(
    typeof clientId === 'string' &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(clientId),
    'Invalid request ID',
  )
  const { host, workspace, origin, page, id } = grant
  return (
    prefix +
    createHash('sha256')
      .update(JSON.stringify([host, workspace, origin, page, id, clientId]))
      .digest('hex')
  )
}

// Rebuild from an explicit field list. Credentials and connection state never enter a receipt.
export function sourceOf(grant: Grant | RemoteSource): RemoteSource {
  const { host, workspace, origin, page, id, revision, allow, policy } = grant
  need(
    typeof host === 'string' &&
      typeof workspace === 'string' &&
      typeof origin === 'string' &&
      typeof page === 'string' &&
      typeof id === 'string' &&
      Number.isSafeInteger(revision) &&
      revision > 0 &&
      validScope(allow, policy) &&
      allow.includes('chat'),
    'Invalid remote source',
  )
  const base = 'base' in grant ? grant.base : undefined
  need(
    base === undefined ||
      (policy?.mode === 'workers' && typeof base === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base)),
    'Invalid remote work base',
  )
  return {
    version: 1,
    ...(base ? { base } : {}),
    host,
    workspace,
    origin,
    page,
    id,
    revision,
    allow,
    ...(policy ? { policy } : {}),
  }
}
export function encodedSource(request: string, source?: RemoteSource) {
  if (!source) {
    need(!request.startsWith(prefix), 'Missing remote source')
    return null
  }
  need(source.version === 1 && request.startsWith(prefix), 'Invalid remote source')
  return JSON.stringify(sourceOf(source))
}
export function readSource(request: unknown, value: unknown) {
  if (value === null) {
    need(typeof request !== 'string' || !request.startsWith(prefix), 'Missing remote source')
    return
  }
  need(typeof value === 'string' && typeof request === 'string' && request.startsWith(prefix), 'Invalid remote source')
  const source = JSON.parse(value)
  need(source?.version === 1, 'Invalid remote source')
  return sourceOf(source)
}

export function sameGrant(previous: RemoteSource | undefined, current: RemoteSource | undefined) {
  return previous && current
    ? sameTarget(previous, current) &&
        previous.id === current.id &&
        previous.revision <= current.revision &&
        isDeepStrictEqual(previous.allow, current.allow) &&
        isDeepStrictEqual(previous.policy, current.policy)
    : !previous && !current
}

export function checkSource(repository: ReturnType<typeof grantRepository>, source: RemoteSource, exact = false) {
  const evidence = repository.evidence(source)
  if (evidence.state !== 'allowed') return evidence.state
  if (exact && evidence.grant.revision !== source.revision) return 'unavailable'
  if (!evidence.grant.allow.includes('chat') || !sameGrant(source, sourceOf(evidence.grant))) return 'unavailable'
  return 'allowed'
}
