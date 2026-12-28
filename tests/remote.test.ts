import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import net from 'node:net'
import { cli, repo, task } from './helpers.ts'
import { registry, scope } from '../src/remote/devices.ts'
import { workspace } from '../src/store/workspace.ts'
import { watched } from '../src/store/presence.ts'
import { openGate } from '../src/orchestration/protocol.ts'

test('remote invitations expire and credentials stay scoped to one workspace and origin', (t) => {
  const r = repo(t)
  const ws = workspace(r.cwd)
  const key = scope(ws, 'https://one')
  const store = registry(r.tmp, key)
  t.mock.timers.enable({ apis: ['Date'], now: 1 })
  const expired = store.invite()
  t.mock.timers.tick(300000)
  assert.equal(store.exchange(expired), undefined)
  const code = store.invite()
  const token = store.exchange(code)!
  assert.ok(token)
  assert.equal(store.exchange(code), undefined)
  assert.ok(!fs.readFileSync(r.tmp + '/' + key + '.json', 'utf8').includes(token))
  assert.equal(registry(r.tmp, key).identify(token), store.list()[0].id)
  assert.equal(registry(r.tmp, scope(ws, 'https://two')).identify(token), undefined)
  assert.equal(registry(r.tmp, scope(workspace(r.tmp), 'https://one')).identify(token), undefined)
  t.mock.timers.tick(30 * 86400000)
  assert.equal(store.identify(token), undefined)
  fs.symlinkSync(r.cwd, ws.home)
  assert.throws(() => scope(ws, 'https://one'), /Unsafe Run home/)
})

test('remote CLI pairs once, observes without presence, fences writes and cuts live streams on revoke', async (t) => {
  const r = repo(t)
  r.init({ tasks: [task(), task('docs')] })
  const dir = r.cwd + '/.git/fleet-node/demo'
  openGate(dir, 'api', 'Which format?', { option: ['JSON', 'CSV'] })
  openGate(dir, 'docs', 'sensitive approval', { approval: true })
  const before = r.history()
  const probe = net.createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address() as net.AddressInfo
  probe.close()
  await once(probe, 'close')
  const origin = 'http://127.0.0.1:' + port
  const host = spawn(process.execPath, [cli, 'remote', 'serve', '--workspace', r.cwd, '--port', String(port)], {
    env: r.env,
    cwd: r.cwd,
  })
  t.after(() => {
    host.kill()
  })
  const ready = await Promise.race([once(host.stdout, 'data'), once(host.stderr, 'data')])
  assert.match(String(ready[0]), /Fleet Remote/)
  const local = (...args: string[]) => {
    const reply = r.invoke('remote', ...args)
    assert.equal(reply.status, 0, reply.stderr)
    return reply.stdout.trim()
  }
  const get = (path: string, token = '') =>
    fetch(origin + path, { headers: { authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(10000) })
  assert.equal((await get('/events')).status, 401)
  const code = local('pair').split(' ').at(-1)!
  const pair = (from: string) =>
    fetch(origin + '/pair', { method: 'POST', headers: { origin: from, 'content-type': 'text/plain' }, body: code })
  assert.equal((await pair('https://other')).status, 403)
  const response = await pair(origin)
  assert.equal(response.status, 200)
  const token = await response.text()
  assert.equal(response.headers.get('set-cookie'), null)
  assert.equal((await pair(origin)).status, 401)
  assert.equal((await get('/events?dir=/tmp', token)).status, 404)
  assert.equal(
    (await fetch(origin + '/chat', { method: 'POST', headers: { authorization: 'Bearer ' + token } })).status,
    405,
  )
  const list = await get('/events', token)
  const read = async (res: Response) => {
    const reader = res.body!.getReader()
    const { value } = await reader.read()
    return { reader, frame: JSON.parse(new TextDecoder().decode(value).slice(6)) }
  }
  const { frame, reader } = await read(list)
  const run = frame.snapshot.runs[0]
  assert.equal(run.needs, 2)
  assert.ok(!JSON.stringify(frame).includes(r.cwd))
  await reader.cancel()
  const detail = await read(await get('/events/' + run.id, token))
  assert.deepEqual(detail.frame.snapshot.current.decisions, ['Which format?', 'Review on host'])
  assert.ok(!JSON.stringify(detail.frame).includes('sensitive approval'))
  assert.equal(watched(dir), false)
  assert.deepEqual(r.history(), before)
  r.call('send', 'api', '--message', 'Please check compatibility.')
  const update = await detail.reader.read()
  assert.match(new TextDecoder().decode(update.value), /Please check compatibility/)
  const updated = r.history()
  assert.ok(local('devices').includes(frame.device))
  local('revoke', frame.device)
  assert.match(new TextDecoder().decode((await detail.reader.read()).value), /expired/)
  assert.ok((await detail.reader.read()).done)
  assert.equal((await get('/events', token)).status, 401)
  const exit = once(host, 'exit')
  local('stop')
  assert.equal((await exit)[0], 0)
  assert.deepEqual(r.history(), updated)
})
