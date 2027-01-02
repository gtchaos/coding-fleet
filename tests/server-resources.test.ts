import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { beginCatalogEdit } from '../src/store/db/workspaces/catalog.ts'
import { discoverWorkspace } from '../src/runtime/workspaces/discovery.ts'
import { saveWorkspace } from '../src/runtime/workspaces/catalog.ts'
import { databaseFile } from '../src/store/db/orchestration-connection.ts'
import { testFolder } from './helpers.ts'
import { workspace } from '../src/store/workspace.ts'
import { deviceRegistry } from '../src/devices/registry.ts'
import { scope } from '../src/devices/scope.ts'
import { resources } from '../src/server/resources.ts'
import { conversations } from '../src/store/db/conversations.ts'
import { endpoint } from '../src/runtime/rpc/endpoint.ts'
import fs from 'node:fs'

async function fixture(t: test.TestContext) {
  const { cwd } = testFolder(t)
  const ws = workspace(cwd)
  const repo = deviceRegistry(ws)
  const dispatch = resources(ws)
  const server = createServer((req, res) => {
    const token = req.headers.authorization?.slice(7) ?? ''
    const grant = repo.authenticate(target, token)
    if (!grant) return res.writeHead(401).end()
    void dispatch(req, res, grant, () => !!repo.authenticate(target, token))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const origin = 'http://127.0.0.1:' + address.port
  const target = { host: repo.initialize(), workspace: scope(ws, origin), origin, page: origin }
  const call = (token: string, path: string, body?: unknown) =>
    fetch(origin + path, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: 'Bearer ' + token, origin, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  return { target, ws, repo, call }
}
test('HTTP shells share one workspace, isolate receipts and require the exact writer', async (t) => {
  const { repo, target, call, ws } = await fixture(t)
  const a = repo.issue(target, ['terminal'])
  const b = repo.issue(target, ['terminal'])
  const read = repo.issue(target, ['read'])
  const path = '/terminals'
  const requestId = randomUUID()
  assert.equal((await call(read.token, path)).status, 403)
  assert.equal((await call(a.token, '/conversations')).status, 403)
  for (const key of ['command', 'cwd', 'env', 'owner', 'op'])
    assert.equal((await call(a.token, path, { requestId, [key]: 'no' })).status, 400)
  const create = async (requestId: string) => {
    const res = await call(a.token, path, { requestId })
    assert.equal(res.status, 200)
    const shell = await res.json()
    assert.equal(shell.status, 'ready')
    return shell
  }
  const one = await create(requestId)
  const two = await create(randomUUID())
  const url = path + '/' + one.terminalId
  const epoch = { daemonEpoch: one.daemonEpoch }
  try {
    assert.deepEqual(await create(requestId), one)
    assert.notEqual(one.pid, two.pid)
    assert.deepEqual(await (await call(a.token, path + '/receipts/' + requestId)).json(), one)
    assert.deepEqual(await (await call(b.token, path)).json(), await (await call(a.token, path)).json())
    assert.equal((await (await call(b.token, path + '/receipts/' + requestId)).json()).status, 'unknown')
    const writer = await (await call(a.token, url + '/attach', epoch)).json()
    assert.equal(writer.status, 'attached')
    assert.equal((await (await call(a.token, url + '/attach', epoch)).json()).status, 'busy')
    const lease = { ...epoch, controllerId: writer.controllerId, generation: writer.generation }
    const input = { ...lease, sequence: 0, input: 'echo fleet\r' }
    const busy = await (await call(b.token, url + '/attach', epoch)).json()
    assert.deepEqual(Object.keys(busy).sort(), ['retryMs', 'status'])
    assert.equal(busy.status, 'busy')
    assert.equal((await call(b.token, url + '/input', input)).status, 409)
    assert.equal((await (await call(a.token, url + '/input', input)).json()).status, 'accepted')
    assert.equal((await (await call(b.token, url + '/receipt', { ...lease, sequence: 0 })).json()).status, 'unknown')
    assert.equal((await (await call(a.token, url + '/detach', lease)).json()).status, 'detached')
    assert.equal(fs.existsSync(databaseFile()), false)
    saveWorkspace(
      { id: 'local-save', generation: beginCatalogEdit() },
      discoverWorkspace(ws.root, new Set()),
      new Set(),
    )
    assert.equal(fs.existsSync(databaseFile()), true)
    const list = await (await call(b.token, path)).json()
    assert.deepEqual(
      list.items.find((s: typeof one) => s.terminalId === one.terminalId),
      {
        ...epoch,
        terminalId: one.terminalId,
        pid: one.pid,
        state: 'running',
      },
    )
    assert.deepEqual(await create(requestId), one)
    const next = await (await call(b.token, url + '/attach', epoch)).json()
    assert.equal(next.status, 'attached')
    assert.equal((await call(a.token, url + '/input', { ...input, sequence: 1 })).status, 409)
    assert.equal((await call(b.token, url + '/input', { ...input, sequence: 1 })).status, 409)
    assert.equal((await (await call(a.token, url + '/receipt', { ...lease, sequence: 0 })).json()).status, 'accepted')
  } finally {
    for (const s of [one, two]) await call(a.token, path + '/' + s.terminalId + '/stop', { daemonEpoch: s.daemonEpoch })
  }
})

test('HTTP status has no history and an offline event subscription cannot start Runtime', async (t) => {
  const { repo, target, call, ws } = await fixture(t)
  const read = repo.issue(target, ['read'])
  const limited = repo.issue(target, [])
  const bytes = Uint8Array.from([255, 216, 255, 1])
  const store = conversations(ws, 'owner')
  const { conversation, input } = store.send({
    body: 'example',
    request: 'first',
    images: [{ index: 3, mimeType: 'image/jpeg', bytes }],
  })
  const other = store.send({ body: 'unrelated', request: 'other' })
  const path = '/conversations/' + conversation
  assert.equal((await call(limited.token, '/conversations')).status, 403)
  assert.equal((await call(limited.token, path + '/history')).status, 403)
  const events = await call(read.token, path + '/events')
  const reader = events.body!.getReader()
  assert.match(new TextDecoder().decode((await reader.read()).value), /event: stale/)
  await reader.cancel()
  assert.ok(!fs.existsSync(endpoint().socket))
  const result = await call(read.token, path + '/history')
  assert.equal(result.status, 200)
  const item = (await result.json()).items[0]
  assert.equal(item.body, 'example')
  assert.deepEqual(item.images, [3])
  const image = '/attachments/' + input + '/3'
  assert.equal((await call(limited.token, path + image)).status, 403)
  assert.equal((await call(read.token, '/conversations/' + other.conversation + image)).status, 404)
  assert.equal((await call(read.token, path + '/attachments/' + input + '/1')).status, 404)
  assert.deepEqual(await (await call(read.token, path + image)).json(), {
    mimeType: 'image/jpeg',
    data: Buffer.from(bytes).toString('base64'),
  })
  assert.equal(store.firstUnread(conversation), undefined)
  assert.equal((await call(read.token, path + '/messages', { requestId: randomUUID(), body: 'no' })).status, 403)
  const chat = repo.issue(target, ['read', 'chat'])
  const invalid = { requestId: randomUUID(), body: 'no', role: 'owner' }
  assert.equal((await call(read.token, path + '/messages', invalid)).status, 403)
  assert.equal((await call(chat.token, path + '/messages', invalid)).status, 400)
  assert.equal((await call(read.token, path + '/stop', { attempt: 'stale' })).status, 403)
})
