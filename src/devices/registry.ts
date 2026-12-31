// Grants live outside Store snapshots. An offline reader never creates,
// repairs or revokes a record when the evidence cannot be read.
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { need } from '../governance/git.ts'
import { capabilities, type Capability } from '../shared/protocol/actions.ts'
import { locked } from '../store/lock.ts'
import { hash, remoteDirectory, deviceFile } from './location.ts'

export type Access = Capability
export interface AgentPolicy {
  mode: 'self' | 'workers'
  permissions: 'ask' | 'auto'
  vendors: string[]
}
export interface Target {
  host: string
  workspace: string
  origin: string
  page: string
}
export interface GrantRef extends Target {
  id: string
  revision: number
}
export interface Grant extends GrantRef {
  allow: Access[]
  policy?: AgentPolicy
  issued: number
  expires: number
  revoked?: number
}
type Stored = Grant & { digest?: string }
// The record format is unchanged. Older Daemons can only observe the previous path.
export const grantReaderVersion = 2
const grantVersion = 1
type Registry = { version: typeof grantVersion; host: string; devices: Stored[] }
const lifetime = 30 * 86400000
const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const digest = /^[0-9a-f]{64}$/

export function sameTarget(a: Target, b: Target) {
  return a.host === b.host && a.workspace === b.workspace && a.origin === b.origin && a.page === b.page
}
export function permits(grant: Pick<Grant, 'allow'>, access: Access) {
  return grant.allow.includes(access) || (access === 'read' && grant.allow.includes('chat'))
}

export function validScope(allow: Access[], policy?: AgentPolicy) {
  if (!Array.isArray(allow) || new Set(allow).size !== allow.length || !allow.every((c) => capabilities.includes(c)))
    return false
  if (allow.includes('create') && !allow.includes('chat')) return false
  if (allow.includes('publish') && !allow.includes('code')) return false
  if (allow.some((c) => c === 'approval' || c === 'decision' || c === 'stop') && !permits({ allow }, 'read'))
    return false
  if (policy === undefined) return true
  return (
    !!policy &&
    Object.keys(policy).length === 3 &&
    allow.includes('chat') &&
    allow.includes('create') &&
    ['self', 'workers'].includes(policy.mode) &&
    ['ask', 'auto'].includes(policy.permissions) &&
    Array.isArray(policy.vendors) &&
    policy.vendors.every((v) => typeof v === 'string' && !!v)
  )
}

function validRecord(record: Stored, host: string) {
  return (
    record.host === host &&
    typeof record.id === 'string' &&
    idPattern.test(record.id) &&
    typeof record.workspace === 'string' &&
    digest.test(record.workspace) &&
    typeof record.origin === 'string' &&
    new URL(record.origin).origin === record.origin &&
    (record.origin.startsWith('https://') || record.origin.startsWith('http://127.0.0.1:')) &&
    typeof record.page === 'string' &&
    new URL(record.page).origin === record.page &&
    (record.page === record.origin || record.page.startsWith('https://')) &&
    Number.isSafeInteger(record.revision) &&
    record.revision > 0 &&
    Number.isSafeInteger(record.issued) &&
    record.expires === record.issued + lifetime &&
    (record.revoked === undefined
      ? typeof record.digest === 'string' && digest.test(record.digest)
      : Number.isSafeInteger(record.revoked) && record.digest === undefined) &&
    validScope(record.allow, record.policy)
  )
}
function exposed({ digest: _, ...grant }: Stored): Grant {
  return grant
}
function active(record: Stored, now: number) {
  return record.revoked === undefined && now < record.expires
}
function matches(record: Stored, token: string) {
  return (
    !!record.digest &&
    /^[\w-]{43}$/.test(token) &&
    timingSafeEqual(Buffer.from(record.digest), Buffer.from(hash(token)))
  )
}
function revoke(record: Stored, now: number) {
  delete record.digest
  record.revoked = now
  record.revision++
}

function checkFolder(dir: string, privateDir: boolean) {
  const folder = fs.lstatSync(dir)
  need(
    folder.isDirectory() && folder.uid === process.getuid?.() && !(folder.mode & (privateDir ? 0o077 : 0o022)),
    privateDir ? 'Unsafe Fleet grants' : 'Use a ~/.coding-fleet directory you own without group or other write access',
  )
}

export function deviceRegistry(now = () => Date.now()) {
  const dir = remoteDirectory()
  const current = deviceFile()
  const previous = path.join(dir, 'grants.json')
  function existing() {
    const old = fs.lstatSync(previous, { throwIfNoEntry: false })
    if (!fs.lstatSync(current, { throwIfNoEntry: false })) return old ? previous : undefined
    need(!old, 'Conflicting Fleet device files. Preserve both files and resolve the conflict before pairing.')
    return current
  }
  function load(file = existing() ?? current): Registry {
    checkFolder(path.dirname(current), false)
    if (file === previous) checkFolder(dir, true)
    const info = fs.lstatSync(file)
    need(info.isFile() && info.uid === process.getuid?.() && !(info.mode & 0o077), 'Unsafe Fleet grants')
    const data: Registry = JSON.parse(fs.readFileSync(file, 'utf8'))
    need(
      data.version === grantVersion &&
        typeof data.host === 'string' &&
        idPattern.test(data.host) &&
        Array.isArray(data.devices) &&
        data.devices.every((d) => validRecord(d, data.host)) &&
        new Set(data.devices.map((d) => d.id)).size === data.devices.length,
      'Unsupported Fleet grants',
    )
    return data
  }
  function save(file: string, data: Registry) {
    const tmp = file + '.' + randomUUID()
    try {
      fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600, flag: 'wx', flush: true })
      fs.renameSync(tmp, file)
    } finally {
      fs.rmSync(tmp, { force: true })
    }
  }
  function change<T>(edit: (data: Registry) => T) {
    checkFolder(path.dirname(current), false)
    checkFolder(dir, true)
    return locked(
      dir,
      () => {
        const file = existing() ?? current
        const data = load(file)
        const value = edit(data)
        save(file, data)
        return value
      },
      'grants.lock',
    )
  }
  return {
    initialize(fence?: () => (() => void) | undefined) {
      fs.mkdirSync(path.dirname(current), { recursive: true, mode: 0o700 })
      checkFolder(path.dirname(current), false)
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
      checkFolder(dir, true)
      return locked(
        dir,
        () => {
          const file = existing()
          if (file) {
            const { host } = load(file)
            // Keep one live file under the original lock while an old Daemon may be watching it.
            const release = file === previous && fence?.()
            if (release) {
              try {
                fs.renameSync(previous, current)
              } finally {
                release()
              }
            }
            return host
          }
          const host = randomUUID()
          save(current, { version: grantVersion, host, devices: [] })
          return host
        },
        'grants.lock',
      )
    },
    list({ allowMissing = false } = {}) {
      const file = existing()
      if (!file && allowMissing) return []
      return load(file)
        .devices.filter((d) => active(d, now()))
        .map(exposed)
    },
    issue(target: Target, allow: Access[], policy?: AgentPolicy, replace?: GrantRef) {
      return change((data) => {
        const issued = now()
        if (replace) {
          const old = data.devices.find((d) => d.id === replace.id)
          need(
            old &&
              sameTarget(old, target) &&
              sameTarget(old, replace) &&
              active(old, issued) &&
              old.revision === replace.revision,
            'Device changed',
          )
          revoke(old, issued)
        }
        const token = randomBytes(32).toString('base64url')
        const record: Stored = {
          host: target.host,
          origin: target.origin,
          page: target.page,
          workspace: target.workspace,
          id: randomUUID(),
          revision: 1,
          allow,
          policy,
          issued,
          expires: issued + lifetime,
          digest: hash(token),
        }
        need(validRecord(record, data.host), 'Invalid Device scope')
        data.devices.push(record)
        return { grant: exposed(record), token }
      })
    },
    authenticate(target: Target, token: string) {
      const record = load().devices.find((d) => active(d, now()) && sameTarget(d, target) && matches(d, token))
      if (record) return exposed(record)
    },
    renew(ref: GrantRef, token: string) {
      return change((data) => {
        const record = data.devices.find((d) => d.id === ref.id)
        const issued = now()
        need(
          record &&
            record.revision === ref.revision &&
            sameTarget(record, ref) &&
            active(record, issued) &&
            matches(record, token),
          'Device changed',
        )
        const next = randomBytes(32).toString('base64url')
        record.revision++
        record.issued = issued
        record.expires = issued + lifetime
        record.digest = hash(next)
        return { grant: exposed(record), token: next }
      })
    },
    revoke(id: string) {
      return change((data) => {
        const record = data.devices.find((d) => d.id === id)
        need(record, 'Unknown device')
        if (record.revoked === undefined) revoke(record, now())
        return exposed(record)
      })
    },
    evidence(ref: GrantRef) {
      try {
        const data = load()
        const record = data.devices.find((d) => d.id === ref.id)
        if (!record || !sameTarget(ref, record) || record.revision < ref.revision)
          return { state: 'unavailable' } as const
        const grant = exposed(record)
        if (!active(record, now())) return { state: 'denied', grant } as const
        return { state: 'allowed', grant } as const
      } catch {
        return { state: 'unavailable' } as const
      }
    },
  }
}
