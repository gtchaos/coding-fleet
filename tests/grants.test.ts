import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import fs from 'node:fs'
import { registry } from '../src/server/devices.ts'
import { testFolder } from './helpers.ts'
import { deviceRegistry, permits, validScope } from '../src/devices/registry.ts'

test('grant scope separates status, history, one-shot approval, shells and agent policy', () => {
  const policy = { mode: 'self', permissions: 'auto', vendors: ['test'] } as const
  assert.ok(validScope([]))
  assert.ok(!permits({ allow: [] }, 'read'))
  assert.ok(permits({ allow: ['chat'] }, 'read'))
  assert.ok(!permits({ allow: ['read'] }, 'chat'))
  for (const op of ['approval', 'decision', 'stop'] as const) {
    assert.ok(!validScope([op]))
    assert.ok(validScope(['read', op]))
  }
  assert.ok(validScope(['terminal']))
  assert.ok(!validScope(['chat'], { ...policy, vendors: [] }))
  assert.ok(validScope(['chat', 'create'], { ...policy, vendors: [] }))
})

test('offline grant readers distinguish rotation, replacement, expiry and unavailable evidence', (t) => {
  const { tmp } = testFolder(t)
  let time = 1
  const store = deviceRegistry(() => time)
  const offline = deviceRegistry(() => time)
  const origin = 'https://test.example'
  const target = { origin, page: origin, workspace: 'a'.repeat(64), host: store.initialize() }
  const first = store.issue(target, ['terminal'])
  const id = first.grant.id
  assert.equal(offline.initialize(), target.host)
  assert.equal(offline.authenticate(target, first.token)?.id, id)
  assert.equal(offline.authenticate({ ...target, page: 'https://other.example' }, first.token), undefined)
  assert.equal(offline.authenticate({ ...target, workspace: 'b'.repeat(64) }, first.token), undefined)
  assert.equal(offline.evidence(first.grant).state, 'allowed')
  time++
  const renewed = store.renew(first.grant, first.token)
  assert.equal(offline.authenticate(target, first.token), undefined)
  assert.equal(renewed.grant.id, id)
  assert.equal(renewed.grant.revision, 2)
  assert.throws(() => offline.renew(first.grant, first.token), /changed/)
  assert.throws(() => offline.issue(target, [], undefined, first.grant), /changed/)
  time = first.grant.expires
  assert.equal(offline.evidence(first.grant).state, 'allowed')
  const replacement = store.issue(target, [], undefined, renewed.grant)
  assert.notEqual(id, replacement.grant.id)
  assert.equal(offline.evidence(first.grant).state, 'denied')
  assert.equal(offline.authenticate(target, renewed.token), undefined)
  assert.equal(offline.revoke(replacement.grant.id).revision, 2)
  assert.throws(() => store.renew(replacement.grant, replacement.token), /changed/)
  assert.equal(store.evidence(replacement.grant).state, 'denied')
  const last = store.issue(target, ['read'])
  assert.ok(!JSON.stringify(offline.list()).includes('digest'))
  const file = path.join(tmp, '.coding-fleet', 'fleet-devices.json')
  const saved = fs.readFileSync(file, 'utf8')
  assert.ok(!saved.includes(last.token))
  fs.writeFileSync(file, JSON.stringify({ version: 2 }))
  assert.equal(offline.evidence(last.grant).state, 'unavailable')
  assert.throws(() => store.revoke(last.grant.id), /Unsupported/)
  assert.throws(() => store.initialize(), /Unsupported/)
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { version: 2 })
  fs.writeFileSync(file, saved)
  time = last.grant.expires
  assert.equal(offline.evidence(last.grant).state, 'denied')
  assert.deepEqual(store.list(), [])
})

test('Server moves the complete Device registry once and offline revocation survives the move', (t) => {
  const { tmp, invoke } = testFolder(t)
  const profile = path.join(tmp, '.coding-fleet')
  const previous = path.join(profile, 'remote', 'grants.json')
  const current = path.join(profile, 'fleet-devices.json')
  const origin = 'https://one.example'
  const repo = deviceRegistry()
  const target = { origin, page: origin, workspace: 'a'.repeat(64), host: repo.initialize() }
  const a = repo.issue(target, ['chat', 'create', 'terminal'], { mode: 'self', permissions: 'auto', vendors: ['test'] })
  const b = repo.renew(a.grant, a.token)
  const lost = repo.issue(target, ['read'])
  fs.renameSync(current, previous)
  const revoked = invoke('pair', 'revoke', lost.grant.id)
  assert.equal(revoked.status, 0, revoked.stderr)
  assert.equal(fs.existsSync(current), false)
  const before = fs.readFileSync(previous)
  const devices = registry(target.workspace, origin)
  assert.equal(devices.target.host, target.host)
  assert.equal(devices.identify(a.token), undefined)
  assert.equal(devices.identify(b.token), b.grant.id)
  assert.equal(devices.identify(lost.token), undefined)
  assert.equal(repo.evidence(lost.grant).state, 'denied')
  assert.deepEqual(fs.readFileSync(current), before)
  assert.equal(fs.statSync(current).mode & 0o777, 0o600)
  assert.ok(!fs.existsSync(previous))
  assert.ok(!fs.existsSync(path.join(profile, 'orchestration.db')))
  assert.equal(registry(target.workspace, origin).identify(b.token), b.grant.id)
})

test('unsafe or conflicting Device files cannot replace a current grant or start a new registry', (t) => {
  const { tmp } = testFolder(t)
  const profile = path.join(tmp, '.coding-fleet')
  const current = path.join(profile, 'fleet-devices.json')
  const previous = path.join(profile, 'remote', 'grants.json')
  const origin = 'https://test.example'
  const repo = deviceRegistry()
  const target = { origin, page: origin, workspace: 'a'.repeat(64), host: repo.initialize() }
  const { grant } = repo.issue(target, ['read'])
  const before = fs.readFileSync(current)
  const start = () => registry(target.workspace, origin)
  fs.writeFileSync(previous, '{}', { mode: 0o600 })
  assert.throws(start, /Conflicting/)
  assert.throws(() => repo.revoke(grant.id), /Conflicting/)
  assert.equal(repo.evidence(grant).state, 'unavailable')
  assert.deepEqual(fs.readFileSync(current), before)
  assert.equal(fs.readFileSync(previous, 'utf8'), '{}')
  fs.unlinkSync(previous)
  fs.chmodSync(current, 0o644)
  assert.throws(start, /Unsafe/)
  fs.renameSync(current, previous)
  assert.throws(start, /Unsafe/)
  assert.ok(!fs.existsSync(current))
  fs.chmodSync(previous, 0o600)
  fs.symlinkSync(previous, current)
  assert.throws(start, /Conflicting/)
  assert.deepEqual(fs.readFileSync(previous), before)
})
