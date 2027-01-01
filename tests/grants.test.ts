import { once } from 'node:events'
import { workspace } from '../src/store/workspace.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import fs from 'node:fs'
import { registry } from '../src/server/devices.ts'
import { checkSource, sourceOf } from '../src/devices/source.ts'
import { devicePermissions, scope } from '../src/devices/scope.ts'
import { deviceFile } from '../src/devices/location.ts'
import { terminal } from '../src/runtime/terminal/service.ts'
import { repo as repository, testFolder } from './helpers.ts'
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
  const { tmp, cwd } = testFolder(t)
  const ws = workspace(cwd)
  let time = 1
  const store = deviceRegistry(ws, () => time)
  const offline = deviceRegistry(ws, () => time)
  const origin = 'https://test.example'
  const target = { origin, page: origin, workspace: scope(ws, origin), host: store.initialize() }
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
  const { tmp, cwd, invoke } = testFolder(t)
  const ws = workspace(cwd)
  const profile = path.join(tmp, '.coding-fleet')
  const previous = path.join(profile, 'remote', 'grants.json')
  const current = path.join(profile, 'fleet-devices.json')
  const origin = 'https://one.example'
  const repo = deviceRegistry(ws)
  const target = { origin, page: origin, workspace: scope(ws, origin), host: repo.initialize() }
  const a = repo.issue(target, ['chat', 'create', 'terminal'], { mode: 'self', permissions: 'auto', vendors: ['test'] })
  const b = repo.renew(a.grant, a.token)
  const lost = repo.issue(target, ['read'])
  fs.renameSync(current, previous)
  const revoked = invoke('pair', 'revoke', lost.grant.id)
  assert.equal(revoked.status, 0, revoked.stderr)
  assert.equal(fs.existsSync(current), false)
  const before = fs.readFileSync(previous)
  const devices = registry(ws, origin)
  assert.equal(devices.target.host, target.host)
  assert.equal(devices.identify(a.token), undefined)
  assert.equal(devices.identify(b.token), b.grant.id)
  assert.equal(devices.identify(lost.token), undefined)
  assert.equal(repo.evidence(lost.grant).state, 'denied')
  assert.deepEqual(fs.readFileSync(current), before)
  assert.equal(fs.statSync(current).mode & 0o777, 0o600)
  assert.ok(!fs.existsSync(previous))
  assert.ok(!fs.existsSync(path.join(profile, 'orchestration.db')))
  assert.equal(registry(ws, origin).identify(b.token), b.grant.id)
})

test('unsafe or conflicting Device files cannot replace a current grant or start a new registry', (t) => {
  const { tmp, cwd } = testFolder(t)
  const ws = workspace(cwd)
  const profile = path.join(tmp, '.coding-fleet')
  const current = path.join(profile, 'fleet-devices.json')
  const previous = path.join(profile, 'remote', 'grants.json')
  const origin = 'https://test.example'
  const repo = deviceRegistry(ws)
  const target = { origin, page: origin, workspace: scope(ws, origin), host: repo.initialize() }
  const { grant } = repo.issue(target, ['read'])
  const before = fs.readFileSync(current)
  const start = () => registry(ws, origin)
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

function gitGrants(t: test.TestContext) {
  const r = repository(t)
  const origin = 'https://one.example'
  const linked = path.join(r.tmp, 'linked')
  r.git(r.cwd, 'worktree', 'add', '--detach', linked)
  function pair(root: string) {
    const ws = workspace(root)
    const store = deviceRegistry(ws)
    const target = { origin, page: origin, host: store.initialize(), workspace: scope(ws, origin) }
    const { grant, token } = store.issue(target, ['chat', 'create', 'terminal'], {
      mode: 'self',
      permissions: 'ask',
      vendors: ['test'],
    })
    return { ws, store, target, grant, token }
  }
  const main = pair(r.cwd)
  const other = pair(linked)
  const folder = pair(r.tmp)
  const file = deviceFile()
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8'))
  const data = read()
  assert.equal(data.version, 2)
  assert.equal(data.devices[1].scopeVersion, 2)
  assert.ok(data.devices[1].gitDir.identity)
  for (const d of data.devices) {
    delete d.gitDir
    delete d.scopeVersion
  }
  data.version = 1
  fs.writeFileSync(file, JSON.stringify(data))
  return { r, origin, main, other, folder, read, file }
}

test('only a valid credential upgrades its Git grant once without renewing it or changing saved sources', async (t) => {
  const { r, origin, main, other, folder, read, file } = gitGrants(t)
  const { ws, store, grant, token } = other
  const source = sourceOf(grant)
  const devices = registry(ws, origin)
  const before = read()
  assert.equal(checkSource(store, source), 'unavailable')
  assert.deepEqual(devicePermissions(ws, origin, grant.id), [])
  assert.equal(devices.active(grant.id), false)
  assert.throws(() => terminal(ws.root, { op: 'list' }, r.env, grant), /unavailable/)
  assert.throws(() => store.renew(grant, token), /changed/)
  assert.equal(await devices.authenticate(main.token), undefined)
  assert.equal(await devices.authenticate('wrong'), undefined)
  assert.deepEqual(folder.store.authenticate(folder.target, folder.token), folder.grant)
  assert.deepEqual(read(), before)
  const peer = registry(ws, origin)
  const rename = t.mock.method(fs, 'renameSync')
  const recovered = t.mock.fn()
  const results = await Promise.all([devices.authenticate(token, recovered), peer.authenticate(token, recovered)])
  assert.deepEqual(await devices.authenticate(token, recovered), grant)
  assert.equal(recovered.mock.callCount(), 1)
  assert.deepEqual(results, [grant, grant])
  assert.equal(rename.mock.calls.filter((call) => call.arguments[1] === file).length, 1)
  rename.mock.restore()
  const saved = read()
  assert.equal(saved.version, 2)
  const { gitDir, scopeVersion, ...preserved } = saved.devices[1]
  assert.equal(scopeVersion, 2)
  assert.equal(gitDir.path, fs.realpathSync(r.git(ws.root, 'rev-parse', '--absolute-git-dir')))
  assert.deepEqual(preserved, before.devices[1])
  assert.equal(checkSource(store, source), 'allowed')
  assert.deepEqual(devicePermissions(ws, origin, grant.id), grant.allow)
  assert.deepEqual(await terminal(ws.root, { op: 'list' }, r.env, grant), { status: 'list', items: [] })
  assert.equal(main.store.evidence(main.grant).state, 'unavailable')
  assert.deepEqual(folder.store.authenticate(folder.target, folder.token), folder.grant)
  assert.deepEqual(await registry(main.ws, origin).authenticate(main.token), main.grant)
  assert.equal(read().devices[0].gitDir.path, path.dirname(main.ws.home))
  assert.ok(!fs.existsSync(path.join(r.tmp, '.coding-fleet', 'orchestration.db')))
  const renewed = store.renew(grant, token)
  assert.equal(await devices.authenticate(token), undefined)
  assert.deepEqual(await devices.authenticate(renewed.token), renewed.grant)
  assert.equal(checkSource(store, source), 'allowed')
  assert.equal(checkSource(store, source, true), 'unavailable')
})

test('a changed linked Git directory blocks grants, Jobs and terminal access but permits local revocation', async (t) => {
  const { r, other, origin, read, file } = gitGrants(t)
  const { ws, grant, token, store } = other
  const devices = registry(ws, origin)
  assert.deepEqual(await devices.authenticate(token), grant)
  const saved = read()
  const invite = devices.invite(['terminal'])
  const original = saved.devices[1].gitDir.path
  fs.renameSync(original, original + '.offline')
  fs.cpSync(original + '.offline', original, { recursive: true })
  assert.equal(scope(workspace(ws.root), origin), grant.workspace)
  await assert.rejects(devices.exchange(invite), /workspace changed/)
  assert.equal(await devices.authenticate(token), undefined)
  assert.equal(devices.active(grant.id), false)
  assert.equal(checkSource(store, sourceOf(grant)), 'unavailable')
  assert.deepEqual(devicePermissions(ws, origin, grant.id), [])
  assert.throws(() => terminal(ws.root, { op: 'list' }, r.env, grant), /unavailable/)
  assert.throws(() => store.renew(grant, token), /changed/)
  assert.deepEqual(read(), saved)
  const malformed = read()
  delete malformed.devices[1].gitDir
  fs.writeFileSync(file, JSON.stringify(malformed))
  await assert.rejects(devices.authenticate(token), /Unsupported/)
  assert.deepEqual(read(), malformed)
  fs.writeFileSync(file, JSON.stringify(saved))
  fs.renameSync(original, original + '.replaced')
  assert.equal(deviceRegistry().revoke(grant.id).revision, 2)
  assert.equal(store.evidence(grant).state, 'denied')
})

test('failed upgrades leave the legacy file usable and never revive expired or revoked Devices', async (t) => {
  const { other, main, origin, file, read } = gitGrants(t)
  const devices = registry(other.ws, origin)
  const before = read()
  const rename = fs.renameSync
  const failure = t.mock.method(fs, 'renameSync', (from: string, to: string) => {
    if (to === file) throw Error('write failed')
    return rename(from, to)
  })
  await assert.rejects(devices.authenticate(other.token), /write failed/)
  failure.mock.restore()
  assert.deepEqual(read(), before)
  const expired = deviceRegistry(main.ws, () => main.grant.expires)
  assert.equal(await expired.admit(main.target, main.token, async (write) => write()), undefined)
  assert.equal(expired.evidence(main.grant).state, 'denied')
  const racing = other.store.admit(other.target, other.token, async (write) => {
    other.store.revoke(other.grant.id)
    return write()
  })
  await assert.rejects(racing, /Device changed/)
  assert.equal(await devices.authenticate(other.token), undefined)
  assert.equal(read().version, 1)
  const code = devices.invite(['read'])
  const fresh = await devices.exchange(code)
  assert.ok(fresh)
  assert.equal(read().version, 2)
  assert.equal(read().devices.at(-1).scopeVersion, 2)
  assert.equal(other.store.evidence(other.grant).state, 'denied')
  assert.equal(read().devices[0].scopeVersion, 1)
})

test('a protocol 3 Daemon prevents both conversion paths and leaves old grants untouched', async (t) => {
  const { main, origin, file } = gitGrants(t)
  const { acquire } = await import('../src/store/lock.ts')
  const { terminalDirectory, discover } = await import('../src/runtime/terminal/endpoint.ts')
  const { createServer } = await import('node:net')
  const devices = registry(main.ws, origin)
  const previous = fs.readFileSync(file)
  const dir = terminalDirectory()
  const release = acquire(dir, 'owner')!
  const owner = discover(dir)!
  const server = createServer((peer) => {
    peer.once('data', (frame) => {
      assert.equal(JSON.parse(frame.toString()).request.inventory, true)
      peer.end(JSON.stringify({ ...owner, version: 3, reply: { status: 'inventory', active: 1 } }) + '\n')
    })
  })
  try {
    server.listen(owner.socket)
    await once(server, 'listening')
    fs.chmodSync(owner.socket, 0o600)
    await assert.rejects(devices.authenticate(main.token), /Incompatible terminal daemon/)
    await assert.rejects(devices.exchange(devices.invite(['terminal'])), /Incompatible terminal daemon/)
    assert.deepEqual(fs.readFileSync(file), previous)
  } finally {
    server.close()
    release()
  }
  assert.deepEqual(await devices.authenticate(main.token), main.grant)
})
