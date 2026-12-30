import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import fs from 'node:fs'
import { testFolder } from './helpers.ts'
import { grantRepository, permits, validScope } from '../src/store/grants/repository.ts'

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
  const dir = path.join(tmp, 'grants')
  let time = 1
  const store = grantRepository(dir, () => time)
  const offline = grantRepository(dir, () => time)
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
  const file = path.join(dir, 'grants.json')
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
