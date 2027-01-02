import { DatabaseSync } from 'node:sqlite'
import { databaseFile } from '../src/store/db/orchestration-connection.ts'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { gateway } from '../src/server/server.ts'
import { remoteDirectory, scope } from '../src/devices/scope.ts'
import type { Capability } from '../src/shared/protocol/actions.ts'
import type { Fields } from '../src/types.ts'
import { runId as identity } from '../src/store/db/runs/run-store.ts'
import { acquire } from '../src/store/lock.ts'
import { callRuntime, openRuntime } from '../src/runtime/rpc/client.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import net from 'node:net'
import { codexPolicy, workersPolicy, pullRequest, readManaged, cli, repo, task, until, sid } from './helpers.ts'
import { registry } from '../src/server/devices.ts'
import { workspace } from '../src/store/workspace.ts'
import { watched } from '../src/store/presence.ts'
import { observe } from '../src/runtime/rpc/methods/runs/observe.ts'
import { managedLeader, read as readRun, selectRuns as allRuns } from '../src/store/store.ts'
import { agentMessages, openGate } from '../src/runtime/orchestration/protocol.ts'
import { replyPreview } from '../src/runtime/orchestration/logs.ts'
import type { Attempt } from '../src/types.ts'

test('background Pi previews only current assistant text, not thinking or tool output', (t) => {
  const { tmp } = repo(t)
  const log = tmp + '/pi.jsonl'
  const attempt = { log, state: 'running', agent: { tool: 'pi' } } as Attempt
  const event = (value: object) => fs.appendFileSync(log, JSON.stringify(value) + '\n')
  const delta = (type: string, text: string) =>
    event({ type: 'message_update', assistantMessageEvent: { type, delta: text } })
  delta('thinking_delta', 'private reasoning')
  delta('toolcall_delta', 'private arguments')
  event({ type: 'tool_execution_end', result: { content: [{ type: 'text', text: 'private output' }] } })
  assert.equal(replyPreview(attempt), undefined)
  delta('text_delta', 'Hello')
  assert.equal(replyPreview(attempt), 'Hello')
  delta('text_delta', ' there')
  assert.equal(replyPreview(attempt), 'Hello there')
  event({ type: 'message_start', message: { role: 'assistant' } })
  delta('text_delta', 'Next')
  assert.equal(replyPreview(attempt), 'Next')
  assert.equal(replyPreview({ ...attempt, state: 'passed' }), undefined)
})

test('remote invitations expire and credentials stay scoped to one workspace and origin', async (t) => {
  const r = repo(t)
  const ws = workspace(r.cwd)
  const store = registry(ws, 'https://one')
  t.mock.timers.enable({ apis: ['Date'], now: 1 })
  const expired = store.invite()
  t.mock.timers.tick(300000)
  assert.equal(await store.exchange(expired), undefined)
  const code = store.invite()
  const token = (await store.exchange(code))!
  assert.ok(token)
  assert.equal(await store.exchange(code), undefined)
  assert.ok(!fs.readFileSync(r.tmp + '/.coding-fleet/fleet-devices.json', 'utf8').includes(token))
  assert.equal(registry(ws, 'https://one').identify(token), store.list()[0].id)
  assert.equal(registry(ws, 'https://two').identify(token), undefined)
  assert.equal(registry(workspace(r.tmp), 'https://one').identify(token), undefined)
  t.mock.timers.tick(30 * 86400000)
  assert.equal(store.identify(token), undefined)
  fs.symlinkSync(r.cwd, ws.home)
  assert.throws(() => scope(ws, 'https://one'), /Unsafe Run home/)
})

test('a shared directory lets one phone switch workspaces while grants, streams and revocation stay scoped', async (t) => {
  const r = repo(t)
  const home = workspace(r.cwd)
  const probe = net.createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address() as net.AddressInfo
  probe.close()
  await once(probe, 'close')
  const origin = new URL('http://127.0.0.1:' + port)
  const devices = registry(home, origin.origin)
  const token = (await devices.exchange(devices.invite(['chat', 'create', 'terminal', 'maintain'])))!
  const other = (await devices.exchange(devices.invite(['chat', 'create'])))!
  const owner = devices.identify(token)!
  const root = path.join(fs.realpathSync(r.tmp), 'Shared')
  fs.mkdirSync(root, { mode: 0o700 })
  const git = path.join(root, 'Git')
  fs.mkdirSync(git, { mode: 0o700 })
  r.git(git, 'init', '-q')
  fs.symlinkSync(r.cwd, path.join(root, 'link'))
  const { server, revoke } = gateway(home, origin, devices, undefined, undefined, [], {
    [owner]: root,
    [devices.identify(other)!]: root + '/missing',
  })
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  const key = devices.target.workspace
  function call(url: string, subject = key, input?: object, auth = token) {
    return fetch(origin.origin + url, {
      method: input ? 'POST' : 'GET',
      headers: {
        origin: origin.origin,
        authorization: 'Bearer ' + auth,
        'x-fleet-host': devices.target.host,
        'x-fleet-workspace': subject,
        'content-type': 'application/json',
      },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(8000),
    })
  }
  const list = async () => (await call('/workspaces')).json()
  const initial = await list()
  assert.deepEqual(
    initial.items.map((entry: Fields) => entry.name),
    ['repo', 'Git'],
  )
  const candidate = initial.items[1]
  assert.equal((await call('/workspaces', key, undefined, other)).status, 403)
  assert.equal((await call('/descriptor', candidate.key)).status, 403)
  for (const input of [{ name: '../other' }, { name: '.git' }, { pick: 'link' }, { name: 'Bad', extra: true }]) {
    assert.equal((await call('/workspaces', key, input)).status, 400)
  }
  const create = { name: '手机项目' }
  const result = await call('/workspaces', key, create)
  assert.equal(result.status, 200)
  const child = await result.json()
  assert.equal(child.workspaceName, create.name)
  assert.deepEqual(child.allow, ['chat', 'create'])
  assert.deepEqual(child.primary, { id: owner, workspace: key })
  assert.notEqual(child.id, owner)
  assert.equal((await call('/workspaces', key, create)).status, 409)
  assert.equal((await call('/descriptor', child.workspace, undefined, other)).status, 403)
  assert.equal((await call('/terminals', child.workspace)).status, 403)
  assert.deepEqual(await (await call('/conversations/inbox', child.workspace)).json(), { chats: [], bots: [] })
  const stream = await call('/events', child.workspace)
  const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader()
  let frame = ''
  while (!frame.includes('data: {')) {
    const chunk = await reader.read()
    assert.ok(!chunk.done)
    frame += chunk.value
  }
  const view = JSON.parse(frame.split('data: ')[1].split('\n')[0])
  assert.equal(view.device, child.id)
  assert.equal(view.target.workspace, child.workspace)
  await reader.cancel()
  const selected = await (await call('/workspaces', key, { pick: candidate.pick })).json()
  assert.equal(selected.workspaceName, 'Git')
  const items = (await list()).items
  assert.ok(items.every((entry: Fields) => entry.added))
  const pick = items.find((entry: Fields) => entry.key === child.workspace).pick
  assert.deepEqual(await (await call('/workspaces', key, { pick })).json(), child)
  assert.equal((await (await call('/workspaces', key, { pick: key })).json()).id, owner)
  const folder = path.join(root, create.name)
  fs.renameSync(folder, folder + '-old')
  fs.mkdirSync(folder, { mode: 0o700 })
  assert.equal((await call('/descriptor', child.workspace)).status, 403)
  assert.equal((await call('/workspaces', key, { pick })).status, 400)
  assert.equal((await call('/descriptor', selected.workspace)).status, 200)
  revoke(owner)
  assert.equal((await call('/descriptor', selected.workspace)).status, 403)
  assert.equal((await call('/workspaces')).status, 401)
})

test('remote CLI pairs once, observes without presence, fences writes and cuts live streams on revoke', async (t) => {
  const r = repo(t)
  r.init({ tasks: [task(), task('docs')] })
  const dir = r.runDir()
  openGate(dir, 'api', 'Which format?', { option: ['JSON', 'CSV'] })
  openGate(dir, 'docs', 'sensitive approval', { approval: true })
  const { edit } = await import('../src/store/store.ts')
  const { post } = await import('../src/runtime/orchestration/protocol.ts')
  const long = 'x'.repeat(1999) + '🚀' + ' end of reply'
  edit(dir, (s) => {
    s.pr = pullRequest({
      repo: 'acme/example',
      number: 42,
      head: r.base,
      base: 'main',
      branch: 'integration',
      url: 'https://github.com/acme/example/pull/42',
    })
    for (let i = 0; i < 125; i++) post(s, 'user', 'api', i === 82 ? long : 'History ' + i)
    for (let i = 0; i < 123; i++) post(s, 'api', 'docs', 'Private note')
  })
  const before = r.history()
  const probe = net.createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address() as net.AddressInfo
  probe.close()
  await once(probe, 'close')
  const origin = 'http://127.0.0.1:' + port
  const system = r.tmp + '/.coding-fleet/settings.json'
  fs.writeFileSync(system, JSON.stringify({ remote: { port }, chatPermissions: 'auto' }))
  // The mode a umask of 002 leaves. Fleet names the fix and starts once it is applied.
  fs.chmodSync(system, 0o664)
  assert.match(r.invoke('serve', '--workspace', r.cwd).stderr, /Run chmod 600 ~\/\.coding-fleet\/settings\.json/)
  fs.chmodSync(system, 0o600)
  const host = spawn(process.execPath, [cli, 'serve', '--workspace', r.cwd], {
    env: r.env,
    cwd: r.cwd,
  })
  t.after(() => {
    host.kill()
  })
  const ready = await Promise.race([once(host.stdout, 'data'), once(host.stderr, 'data')])
  assert.match(String(ready[0]), /Fleet Server/)
  const local = (...args: string[]) => {
    const reply = r.invoke(...(args[0] === 'pair' ? args : ['pair', ...args]))
    assert.equal(reply.status, 0, reply.stderr)
    return reply.stdout.trim()
  }
  const get = (path: string, token = '') =>
    fetch(origin + path, { headers: { authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(10000) })
  const shell = await get('/')
  assert.equal(shell.headers.get('cache-control'), 'no-store')
  const html = await shell.text()
  const entries = Array.from(html.matchAll(/"(\/fleet-[a-f0-9]+\.(js|css))"/g))
  assert.deepEqual(
    entries.map((match) => match[2]),
    ['css', 'js'],
  )
  for (const [, path, extension] of entries) {
    const compressed = await fetch(origin + path, { headers: { 'accept-encoding': 'gzip' } })
    assert.equal(compressed.headers.get('content-encoding'), 'gzip')
    assert.match(compressed.headers.get('cache-control') ?? '', /immutable/)
    const plain = await fetch(origin + path, { headers: { 'accept-encoding': 'identity' } })
    assert.equal(plain.headers.get('content-encoding'), null)
    const text = await plain.text()
    assert.equal(await compressed.text(), text)
    if (extension === 'js') {
      assert.match(text, /fleetConnection/)
      assert.match(text, /fleetChats/)
    } else assert.match(text, /\.chat-row/)
  }
  assert.equal((await get('/fleet-000000000000000000000000.js')).status, 404)
  const touch = html.match(/rel="apple-touch-icon"[^>]*href="([^"]+)"/)?.[1]
  assert.ok(touch)
  const manifest = await (await get('/app.webmanifest')).json()
  assert.equal(manifest.display, 'standalone')
  assert.equal(manifest.start_url, '/')
  for (const size of [180, 192, 512]) {
    const path =
      size === 180 ? touch : manifest.icons.find((icon: { sizes: string }) => icon.sizes === size + 'x' + size)?.src
    assert.ok(path)
    const image = await get(path)
    assert.equal(image.headers.get('content-type'), 'image/png')
    const bytes = Buffer.from(await image.arrayBuffer())
    assert.equal(bytes.readUInt32BE(16), size)
    assert.equal(bytes.readUInt32BE(20), size)
  }
  assert.equal((await get('/events')).status, 401)
  const code = local('pair', '--allow', 'read').split(' ').at(-1)!
  const pair = (from: string, body = code) =>
    fetch(origin + '/pair', { method: 'POST', headers: { origin: from, 'content-type': 'text/plain' }, body })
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
  const descriptor = await get('/descriptor', token)
  assert.equal(descriptor.headers.get('cache-control'), 'no-store')
  const list = await get('/events', token)
  const read = async (res: Response) => {
    const reader = res.body!.getReader()
    const { value } = await reader.read()
    return { reader, frame: JSON.parse(new TextDecoder().decode(value).slice(6)) }
  }
  const { frame, reader } = await read(list)
  const run = frame.snapshot.runs[0]
  assert.equal(run.needs, 2)
  assert.equal(run.onHost, 1)
  assert.ok(!JSON.stringify(frame).includes(r.cwd))
  await reader.cancel()
  const detail = await read(await get('/events/' + run.id, token))
  assert.deepEqual(detail.frame.snapshot.current.decisions, ['Which format?', 'Review on host'])
  assert.deepEqual(
    detail.frame.snapshot.current.questions.map((q: Fields) => q.body),
    ['Which format?'],
  )
  assert.ok(!JSON.stringify(detail.frame).includes('sensitive approval'))
  assert.equal(detail.frame.snapshot.current.pr, undefined)
  const granted = await pair(origin, local('pair', '--allow', 'read,code,projects').split(' ').at(-1)!)
  const codeDetail = await read(await get('/events/' + run.id, await granted.text()))
  assert.deepEqual(codeDetail.frame.snapshot.current.pr, { repo: 'acme/example', number: 42 })
  assert.equal(codeDetail.frame.projects, undefined)
  await codeDetail.reader.cancel()
  const history = '/history/' + run.id
  const latest = detail.frame.snapshot.current
  assert.equal(latest.messages.length, 40)
  assert.equal(latest.messages[0].body, 'History 85')
  assert.equal(latest.hasMore, true)
  const earlier = history + '/before/' + latest.messages[0].id
  assert.equal((await get(earlier)).status, 401)
  assert.equal((await get(earlier + '?limit=500', token)).status, 404)
  const older = await (await get(earlier, token)).json()
  assert.equal(older.messages.length, 40)
  assert.equal(older.messages[0].body, 'History 45')
  assert.equal(older.messages.at(-1).body, 'History 84')
  const truncated = older.messages[37]
  assert.equal(truncated.truncated, true)
  assert.equal(truncated.body, 'x'.repeat(1999))
  const full = await (await get(history + '/message/' + truncated.id, token)).json()
  assert.equal(full.messages[0].body, long)
  assert.equal(full.messages[0].truncated, false)
  for (const privateMessage of before.mail
    .filter((m: Fields) => m.kind === 'decision_gate' || m.body === 'Private note')
    .slice(0, 3)) {
    assert.equal((await get(history + '/message/' + privateMessage.id, token)).status, 404)
  }
  const previous = await (await get(history + '/before/' + older.messages[0].id, token)).json()
  const oldest = await (await get(history + '/before/' + previous.messages[0].id, token)).json()
  assert.equal(oldest.hasMore, false)
  assert.equal(oldest.messages[0].body, 'History 0')
  assert.equal(oldest.messages.length, 5)
  assert.equal(watched(dir), false)
  assert.deepEqual(r.history(), before)
  r.call('send', 'api', '--message', 'Please check compatibility.')
  const update = await detail.reader.read()
  assert.match(new TextDecoder().decode(update.value), /Please check compatibility/)
  const updated = r.history()
  assert.ok(local('devices').includes(frame.device))
  local('revoke', frame.device)
  assert.equal((await get(earlier, token)).status, 401)
  assert.match(new TextDecoder().decode((await detail.reader.read()).value), /expired/)
  assert.ok((await detail.reader.read()).done)
  assert.equal((await get('/events', token)).status, 401)
  const exit = once(host, 'exit')
  host.kill('SIGTERM')
  assert.equal((await exit)[0], 0)
  assert.deepEqual(r.history(), updated)
})

test('a Device cannot commit a waiting decision after credential rotation or revocation', async (t) => {
  const { remoteRequest } = await import('../src/runtime/rpc/methods/runs/remote.ts')
  const { deviceRegistry } = await import('../src/devices/registry.ts')
  const r = repo(t)
  r.init({ tasks: [task()] })
  const ws = workspace(r.cwd)
  const dir = r.runDir()
  const runId = identity(dir)
  const gate = openGate(dir, 'api', 'Choose', { option: ['A', 'B'] })
  const store = deviceRegistry(ws)
  const origin = 'https://example.test'
  const target = { origin, page: origin, host: store.initialize(), workspace: scope(ws, origin) }
  let issued = store.issue(target, ['read', 'decision'])
  const request = () => ({
    method: 'remote.decision' as const,
    workspace: ws,
    runId,
    args: {
      origin,
      device: issued.grant.id,
      revision: issued.grant.revision,
      input: { runId, gate: gate.id, message: 'A' },
    },
  })
  const decide = () => remoteRequest(request(), new AbortController().signal)
  for (const change of ['rotate', 'revoke']) {
    const release = acquire(dir, 'writing')!
    // remoteRequest reaches the busy slot synchronously after admission.
    const waiting = decide()
    try {
      if (change === 'rotate') issued = store.renew(issued.grant, issued.token)
      else store.revoke(issued.grant.id)
    } finally {
      release()
    }
    await assert.rejects(waiting, /Access revoked/)
    assert.equal(readRun(dir).tasks[0].gate, gate.id)
  }
  issued = store.issue(target, ['read', 'decision'])
  // A separate Runtime can acquire the Run slot and still wait on SQLite.
  const writer = new DatabaseSync(databaseFile())
  writer.exec('BEGIN IMMEDIATE')
  const waiting = callRuntime(request())
  const denied = assert.rejects(waiting, /Access revoked/)
  try {
    await until(() => fs.existsSync(path.join(dir, 'writing')), 'Run write slot', Boolean, 5000)
    issued = store.renew(issued.grant, issued.token)
  } finally {
    writer.exec('ROLLBACK')
    writer.close()
  }
  await denied
  assert.equal(readRun(dir).tasks[0].gate, gate.id)
  assert.deepEqual((await decide()).value, { status: 'recorded', duplicate: false })
})

test('remote writes enforce scoped grants, replay chat receipts and fence stale attempts', async (t) => {
  const r = repo(t)
  r.init({ tasks: [task(), task('ready'), task('decision'), task('approval')] })
  const ws = workspace(r.cwd)
  const dir = r.runDir()
  const log = r.tmp + '/attempt.log'
  fs.writeFileSync(log, '')
  const setup = r.history()
  setup.tasks[0].state = 'running'
  setup.tasks[0].attempts = [{ id: 'first', state: 'running', owner: process.pid, log }]
  r.replaceState(setup)
  const question = openGate(dir, 'decision', 'Choose', { option: ['A', 'B'] })
  const approval = openGate(dir, 'approval', 'Approve?', { approval: true })
  const runId = identity(dir)
  const probe = net.createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address() as net.AddressInfo
  probe.close()
  await once(probe, 'close')
  const origin = new URL('http://127.0.0.1:' + port)
  fs.mkdirSync(remoteDirectory(), { mode: 0o700, recursive: true })
  const devices = registry(ws, origin.origin)
  const { server, revoke } = gateway(ws, origin, devices)
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  const grant = async (...access: Capability[]) => (await devices.exchange(devices.invite(access)))!
  const post = (token: string, action: string, input: object) =>
    fetch(origin.origin + '/actions/' + action, {
      method: 'POST',
      headers: { origin: origin.origin, 'content-type': 'application/json', authorization: 'Bearer ' + token },
      body: JSON.stringify({ runId, ...input }),
    })
  const chat = (await devices.exchange(devices.invite(['chat', 'create'], workersPolicy())))!
  const other = await grant('chat')
  const stop = await grant('read', 'stop')
  const decide = await grant('read', 'decision')
  const attachment = { name: 'notes.txt', bytes: Buffer.alloc(32000, 67).toString('base64') }
  const photo = {
    name: 'shot.png',
    bytes: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl4UAAAAASUVORK5CYII=',
  }
  const send = {
    attachments: [photo, attachment],
    requestId: randomUUID(),
    name: 'api',
    expected: 'first',
    message: 'Implement\nnow',
  }
  const query = { requestId: send.requestId }
  assert.equal((await post(await grant(), 'chat', send)).status, 403)
  assert.equal((await post(await grant('chat'), 'chat', send)).status, 403)
  assert.equal((await post(chat, 'stop', { name: 'api', attempt: 'first' })).status, 403)
  for (const extra of [{ env: {} }, { pid: 1 }, { dir }, { device: 'other' }, { role: 'leader' }, { images: [] }]) {
    assert.equal((await post(chat, 'chat', { ...send, ...extra })).status, 400)
  }
  assert.equal((await post(chat, 'chat', { ...send, name: 'ready' })).status, 422)
  assert.equal((await post(chat, 'chat', { ...send, runId: 'run_' + '1'.repeat(24) })).status, 422)
  for (const attachments of [
    [],
    [{ ...photo, path: dir }],
    [{ ...photo, name: '../file' }],
    [{ ...photo, bytes: 'ab==' }],
    Array(7).fill(photo),
  ]) {
    assert.equal((await post(chat, 'chat', { ...send, attachments })).status, 400)
  }
  const replies = await Promise.all([post(chat, 'chat', send), post(chat, 'chat', send)])
  assert.deepEqual(
    replies.map((r) => r.status),
    [200, 200],
  )
  const receipts = (await Promise.all(replies.map((r) => r.json()))) as Fields[]
  assert.equal(receipts[0].id, receipts[1].id)
  assert.equal(receipts.filter((r) => r.duplicate).length, 1)
  assert.deepEqual(await (await post(chat, 'receipt', query)).json(), { status: 'queued', id: receipts[0].id })
  assert.deepEqual(await (await post(other, 'receipt', query)).json(), { status: 'unknown' })
  const saved = readRun(dir).mail.find((m) => m.id === receipts[0].id)!
  const file = saved.files![0]
  assert.equal(file.name, attachment.name)
  assert.equal(file.path, dir + '/' + saved.id + '-2.attachment')
  assert.equal(fs.statSync(file.path).mode & 0o777, 0o600)
  assert.equal(fs.readFileSync(file.path).toString('base64'), attachment.bytes)
  assert.equal(fs.readFileSync(saved.images![0].path).toString('base64'), photo.bytes)
  assert.deepEqual(agentMessages([saved])[0].files, saved.files)
  const frame = await observe(allRuns(ws), runId, new AbortController().signal)
  assert.ok(!JSON.stringify(frame).includes(file.path))
  assert.ok(!JSON.stringify(frame).includes(photo.bytes))
  for (const patch of [
    { attachments: undefined },
    { attachments: [photo, { ...attachment, name: 'different.txt' }] },
    { attachments: [photo, { ...attachment, bytes: 'YQ==' }] },
    { message: 'different' },
    { expected: 'second' },
    { name: 'ready' },
  ])
    assert.equal((await post(chat, 'chat', { ...send, ...patch })).status, 409)
  assert.equal(r.history().mail.filter((m: Fields) => m.body === send.message).length, 1)
  for (const gate of [question.id, approval.id]) {
    assert.equal(
      (await post(await grant('read', 'approval'), 'approval', { gate, attempt: 'first', choice: 'allow_once' }))
        .status,
      422,
    )
  }
  assert.equal((await post(decide, 'decision', { gate: approval.id, message: 'approve' })).status, 422)
  assert.equal((await post(decide, 'decision', { gate: question.id, message: 'A' })).status, 200)
  assert.equal((await post(decide, 'decision', { gate: question.id, message: 'B' })).status, 422)
  assert.equal((await post(decide, 'decision', { gate: question.id, message: 'A' })).status, 200)
  const release = acquire(dir, 'writing')!
  const pending = post(other, 'chat', send)
  await new Promise((resolve) => setTimeout(resolve, 100))
  revoke(devices.identify(other)!)
  release()
  assert.ok([401, 403, 422].includes((await pending).status))
  assert.equal(r.history().mail.filter((m: Fields) => m.body === send.message).length, 1)
  assert.equal((await post(stop, 'stop', { name: 'api', attempt: 'other' })).status, 422)
  assert.equal(fs.existsSync(log + '.stop'), false)
  assert.equal((await post(stop, 'stop', { name: 'api', attempt: 'first' })).status, 200)
  assert.ok(fs.existsSync(log + '.stop'))
  assert.equal((await post(chat, 'chat', { ...send, requestId: randomUUID() })).status, 422)
  assert.equal((await post(chat, 'chat', send)).status, 200)
  const headers = { authorization: 'Bearer ' + chat }
  const live = await fetch(origin.origin + '/events', { headers })
  const reader = live.body!.getReader()
  await reader.read()
  const head = path.join(ws.root, '.git', 'HEAD')
  fs.renameSync(head, head + '.offline')
  try {
    assert.equal((await fetch(origin.origin + '/events', { headers })).status, 503)
    const next = await reader.read().catch(() => undefined)
    assert.doesNotMatch(new TextDecoder().decode(next?.value), /event: expired/)
  } finally {
    fs.renameSync(head + '.offline', head)
    await reader.cancel().catch(() => {})
  }
  assert.equal((await fetch(origin.origin + '/descriptor', { headers })).status, 200)
  fs.renameSync(ws.home, ws.home + '-original')
  fs.symlinkSync(ws.home + '-original', ws.home)
  const unsafe = await fetch(origin.origin + '/history/' + runId + '/message/' + question.id, {
    headers: { authorization: 'Bearer ' + chat },
  })
  assert.equal(unsafe.status, 403)
  assert.equal((await fetch(origin.origin + '/')).status, 200)
})

test('leader chat replays across state changes and cannot unpause a stopped leader', async (t) => {
  const r = repo(t)
  r.init()
  const ws = workspace(r.cwd)
  const dir = r.runDir()
  const leader = { id: 'leader', goal: 'goal', agent: r.history().tasks[0].agent, state: 'idle', attempts: [] }
  r.replaceState({ leader })
  const origin = 'https://host'
  fs.mkdirSync(remoteDirectory(), { mode: 0o700, recursive: true })
  const devices = registry(ws, origin)
  const device = devices.identify((await devices.exchange(devices.invite(['chat', 'create'], workersPolicy())))!)
  assert.ok(device)
  const runId = identity(dir)
  const input = { runId, name: 'leader', requestId: randomUUID(), message: 'Continue', expected: 'original' }
  const send = (patch = {}) =>
    callRuntime({
      workspace: ws,
      method: 'remote.chat',
      runId,
      args: { input: { ...input, ...patch }, device, origin },
    })
  const first = await send()
  r.replaceState({ leader: { ...leader, state: 'blocked', userStopped: true } })
  assert.deepEqual((await send()).value, { ...(first.value as Fields), duplicate: true })
  await assert.rejects(send({ requestId: randomUUID() }), /Recipient changed/)
  r.call('storage', 'archive', 'demo')
  await assert.rejects(send({ requestId: randomUUID() }), /Unknown Run/)
  r.call('storage', 'unarchive', 'demo')
  assert.equal(r.history().leader.userStopped, true)
  assert.equal(r.history().mail.length, 1)
})

test('remote leader wakes after a lost socket reply and retry does not redeliver', async (t) => {
  const r = repo(t)
  r.stub(
    'codex',
    `require('fs').appendFileSync('invocations','start\\n')
console.log(JSON.stringify({type:'thread.started',thread_id:'${sid}'}))
console.log(JSON.stringify({type:'turn.completed'}))`,
  )
  const ws = workspace(r.cwd)
  const created = await callRuntime({
    method: 'create',
    workspace: ws,
    args: {
      permissions: 'auto',
      message: 'Initial goal',
      timeout: 30,
      agent: { tool: 'codex', vendor: 'openai', provider: 'openai', binary: r.bin + '/codex' },
    },
  })
  const dir = String(created.value)
  const origin = 'https://host'
  fs.mkdirSync(remoteDirectory(), { mode: 0o700, recursive: true })
  const devices = registry(ws, origin)
  const device = devices.identify((await devices.exchange(devices.invite(['chat', 'create'], workersPolicy())))!)
  assert.ok(device)
  const runId = identity(dir)
  const input = { runId, name: 'leader', requestId: randomUUID(), message: 'Continue', expected: 'original' }
  const { edit, read } = await import('../src/store/store.ts')
  edit(dir, (s) => {
    managedLeader(s).state = 'idle'
  })
  const request = {
    workspace: ws,
    method: 'remote.chat' as const,
    runId,
    wakeEnv: r.env,
    args: { input, device, origin },
  }
  const peer = await openRuntime()
  peer.on('error', () => {})
  peer.end(JSON.stringify({ id: 'lost', request }) + '\n', () => peer.destroy())
  const leader = await until(
    () => readManaged(dir).leader,
    'remote wake',
    (l) => l.attempts.length > 0 && ['idle', 'blocked'].includes(l.state),
    40000,
  )
  assert.equal(leader.state, 'idle', leader.error)
  assert.equal(((await callRuntime(request)).value as Fields).duplicate, true)
  assert.equal(read(dir).mail.filter((m) => m.body === 'Continue').length, 1)
  assert.equal(fs.readFileSync(r.cwd + '/invocations', 'utf8'), 'start\n')
})

test('two private proxies share a gateway but isolate hosts, invitations and browser grants', async (t) => {
  const r = repo(t)
  const reserve = async () => {
    const probe = net.createServer().listen(0, '127.0.0.1')
    await once(probe, 'listening')
    return probe
  }
  const probes = await Promise.all([reserve(), reserve()])
  const [primary, extra] = probes.map((p) => (p.address() as net.AddressInfo).port)
  await Promise.all(probes.map((p) => once(p.close(), 'close')))
  fs.mkdirSync(r.tmp + '/.coding-fleet', { recursive: true, mode: 0o700 })
  fs.writeFileSync(
    r.tmp + '/.coding-fleet/settings.json',
    JSON.stringify({ remote: { port: 1, origin: 'https://ignored.example' } }),
    { mode: 0o600 },
  )
  const a = 'https://mac.example.ts.net'
  const b = 'https://fleet.example.org'
  const args = [
    'serve',
    '--workspace',
    r.cwd,
    '--port',
    String(primary),
    '--origin',
    a,
    '--extra-port',
    String(extra),
    '--extra-origin',
  ]
  assert.notEqual(r.invoke(...args, a).status, 0)
  const host = spawn(process.execPath, [cli, ...args, b], { env: r.env, cwd: r.cwd })
  t.after(() => {
    host.kill()
  })
  const ready = await Promise.race([once(host.stdout, 'data'), once(host.stderr, 'data')])
  assert.ok(String(ready[0]).includes(b), String(ready[0]))
  const local = (...args: string[]) => {
    const reply = r.invoke(...(args[0] === 'pair' ? args : ['pair', ...args]))
    assert.equal(reply.status, 0, reply.stderr)
    return reply.stdout.trim()
  }
  const { request } = await import('node:http')
  function send(port: number, origin: string, code?: string, token?: string) {
    return new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = request(
        {
          hostname: '127.0.0.1',
          port,
          path: code ? '/pair' : '/events',
          method: code ? 'POST' : 'GET',
          headers: {
            host: new URL(origin).host,
            origin,
            'content-type': 'text/plain',
            ...(token ? { authorization: 'Bearer ' + token } : {}),
          },
        },
        (res) => {
          let body = ''
          res.on('data', (chunk) => {
            body += chunk
          })
          res.on('end', () => resolve({ status: res.statusCode!, body }))
        },
      )
      req.setTimeout(4000, () => req.destroy(Error('timeout')))
      req.on('error', reject)
      req.end(code)
    })
  }
  const first = local('pair').split(' ').at(-1)!
  const second = local('pair', '--origin', b, '--allow', 'chat').split(' ').at(-1)!
  assert.notEqual(r.invoke('pair', '--origin', 'https://other.example.org').status, 0)
  assert.equal((await send(extra, a, first)).status, 403)
  assert.equal((await send(extra, b, first)).status, 401)
  assert.equal((await send(primary, a, second)).status, 401)
  const left = await send(primary, a, first)
  const right = await send(extra, b, second)
  assert.equal(left.status, 200)
  assert.equal(right.status, 200)
  assert.equal((await send(extra, b, undefined, left.body)).status, 401)
  assert.equal((await send(primary, a, undefined, right.body)).status, 401)
  const line = local('devices')
    .split('\n')
    .find((l) => l.endsWith(b))!
  assert.match(line, /chat/)
  local('revoke', line.split(' ')[0])
  assert.ok(local('devices').endsWith(a))
  assert.equal((await send(extra, b, undefined, right.body)).status, 401)
  const exit = once(host, 'exit')
  host.kill('SIGTERM')
  assert.equal((await exit)[0], 0)
})

test('Run creation selects the first native Gemini model only for an authorized vendor', async (t) => {
  const r = repo(t)
  const { resolveRunAgent } = await import('../src/runtime/rpc/methods/worker/dispatch.ts')
  r.stub(
    'agy',
    "require('fs').writeFileSync('model-check', process.argv[2]);console.log('Gemini Flash');console.log('Gemini Pro')",
  )
  const file = r.cwd + '/model-check'
  assert.equal(await resolveRunAgent(r.cwd, 'agy', ['openai'], r.env), undefined)
  assert.equal(fs.existsSync(file), false)
  const selected = await resolveRunAgent(r.cwd, 'agy', ['google'], r.env)
  assert.equal(selected?.model, 'Gemini Flash')
  assert.equal(selected?.binary, r.bin + '/agy')
  assert.equal(fs.readFileSync(file, 'utf8'), 'models')
})

test('mobile creation requires an explicit grant and atomically starts one ask-mode conversation', async (t) => {
  const r = repo(t)
  r.stub(
    'codex',
    `require('fs').appendFileSync('invocations','start\\n')
console.log(JSON.stringify({type:'thread.started',thread_id:'${sid}'}))
console.log(JSON.stringify({type:'turn.completed'}))`,
  )
  const previous = process.env.PATH
  process.env.PATH = r.env.PATH
  t.after(() => {
    process.env.PATH = previous
  })
  const ws = workspace(r.cwd)
  fs.mkdirSync(remoteDirectory(), { recursive: true, mode: 0o700 })
  const probe = net.createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const port = (probe.address() as net.AddressInfo).port
  await once(probe.close(), 'close')
  const origin = new URL('http://127.0.0.1:' + port)
  const devices = registry(ws, origin.origin)
  const { server } = gateway(ws, origin, devices)
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  const grant = async (...allow: Capability[]) => (await devices.exchange(devices.invite(allow)))!
  const post = (token: string, action: string, input: object) =>
    fetch(origin.origin + '/actions/' + action, {
      method: 'POST',
      headers: { origin: origin.origin, 'content-type': 'application/json', authorization: 'Bearer ' + token },
      body: JSON.stringify(input),
    })
  const requestId = randomUUID()
  const input = {
    attachments: [{ name: 'notes.txt', bytes: 'YQ==' }],
    agent: 'codex',
    message: 'Explain\nthis project',
    requestId,
  }
  const original = await grant('read')
  const previousId = devices.identify(original)!
  // Unknown methods and device management are never available over HTTP.
  for (const name of ['pairing.revokeDevice', 'terminal', '__proto__', 'constructor', 'restartIdle'])
    assert.equal((await post(original, name, {})).status, 404)
  for (const name of ['maintenance', 'projects', 'agentAction', 'publish', 'merge', 'repository'])
    assert.equal((await post(original, name, {})).status, 403)
  assert.equal((await post(original, 'pushKey', [])).status, 409)
  assert.equal((await post(original, 'pushKey', {})).status, 200)
  const subscription = {
    endpoint: 'https://web.push.apple.com/test',
    keys: { auth: 'a'.repeat(22), p256dh: 'b'.repeat(87) },
  }
  assert.equal((await post(original, 'push', { subscription })).status, 200)
  const stored = () => fs.readFileSync(remoteDirectory() + '/' + scope(ws, origin.origin) + '.push.json', 'utf8')
  assert.ok(stored().includes(previousId))
  const exchange = (code: string) =>
    fetch(origin.origin + '/pair', {
      method: 'POST',
      headers: { origin: origin.origin, 'content-type': 'text/plain', authorization: 'Bearer ' + original },
      body: code,
    })
  const invite = devices.invite(['chat', 'create'], workersPolicy())
  assert.equal((await exchange('0'.repeat(16))).status, 401)
  assert.ok(devices.identify(original))
  const token = await (await exchange(invite)).text()
  assert.equal(devices.identify(original), undefined)
  assert.ok(!stored().includes(previousId))
  assert.equal((await post(original, 'pushKey', {})).status, 401)
  assert.equal(devices.list().length, 1)
  assert.deepEqual(await (await post(token, 'created', { requestId })).json(), { status: 'unknown' })
  // A passive view lists installed tools without starting their CLIs. On
  // explicit creation only Runtime may query the native catalog.
  r.stub('agy', "require('fs').writeFileSync('catalog-probe',JSON.stringify([process.ppid, ...process.argv.slice(2)]))")
  const probeFile = r.cwd + '/catalog-probe'
  const stream = await fetch(origin.origin + '/events', { headers: { authorization: 'Bearer ' + token } })
  const reader = stream.body!.getReader()
  const { value } = await reader.read()
  await reader.cancel()
  const frame = JSON.parse(new TextDecoder().decode(value).slice(6))
  assert.ok(frame.agents.includes('agy'))
  assert.equal(frame.snapshot.agents, undefined)
  const agy = { ...input, agent: 'agy', requestId: randomUUID() }
  assert.equal((await post(await grant('chat', 'create'), 'create', agy)).status, 403)
  assert.equal(fs.existsSync(probeFile), false)
  assert.equal((await post(token, 'create', agy)).status, 422)
  const [parent, ...args] = JSON.parse(fs.readFileSync(probeFile, 'utf8'))
  assert.notEqual(parent, process.pid)
  assert.deepEqual(args, ['models'])
  assert.equal((await post(await grant('chat'), 'create', input)).status, 403)
  assert.equal((await post(await grant('chat', 'create'), 'create', input)).status, 403)
  assert.equal((await post(token, 'create', { ...input, permissions: 'auto' })).status, 400)
  assert.equal((await post(token, 'create', { ...input, agent: '/bin/sh' })).status, 422)
  const [a, b] = await Promise.all([post(token, 'create', input), post(token, 'create', input)])
  assert.equal(a.status, 200)
  assert.equal(b.status, 200)
  const first = await a.json(),
    second = await b.json()
  assert.equal(first.runId, second.runId)
  assert.notEqual(first.duplicate, second.duplicate)
  assert.deepEqual(await (await post(token, 'created', { requestId })).json(), { status: 'queued', runId: first.runId })
  assert.equal((await post(token, 'create', { ...input, message: 'changed' })).status, 409)
  assert.deepEqual(await (await post(await grant('chat', 'create'), 'created', { requestId })).json(), {
    status: 'unknown',
  })
  const { read, selectRuns } = await import('../src/store/store.ts')
  const runs = selectRuns(ws)
  assert.equal(runs.list.length, 1)
  const dir = runs.runDir(runs.list[0])
  const release = acquire(ws.home, '.starting')!
  try {
    assert.equal((await post(token, 'create', input)).status, 503)
  } finally {
    release()
  }
  assert.equal(path.basename(dir), first.runId)
  assert.equal(identity(dir), first.runId)
  assert.equal(read(dir).permissions, 'ask')
  assert.equal(read(dir).mail.filter((m) => m.body === input.message).length, 1)
  const leader = await until(
    () => readManaged(dir).leader,
    'mobile start',
    (l) => l.attempts.length > 0 && ['idle', 'blocked'].includes(l.state),
    30000,
  )
  assert.equal(leader.state, 'idle', leader.error)
  r.stub('codex', '', "require('fs').writeFileSync('sandbox-probe','called');process.exit(1)")
  assert.equal((await (await post(token, 'create', input)).json()).runId, first.runId)
  assert.equal(fs.existsSync(r.cwd + '/sandbox-probe'), false)
  assert.equal((await post(token, 'create', { ...input, requestId: randomUUID() })).status, 422)
  assert.equal(fs.readFileSync(r.cwd + '/invocations', 'utf8'), 'start\n')
  assert.equal((await post(token, 'create', { ...input, attachments: undefined })).status, 409)
  assert.equal(read(dir).mail[0].files?.[0].name, 'notes.txt')
  r.stub(
    'claude',
    "console.log(JSON.stringify({type:'result',session_id:process.argv[process.argv.indexOf('--session-id')+1],is_error:false,result:'ack'}))",
  )
  const join = {
    team: first.runId,
    agent: 'claude',
    requestId: randomUUID(),
    message: 'Only Claude',
    attachments: [{ name: 'review.md', bytes: 'Yg==' }],
  }
  assert.equal((await post(await grant('chat'), 'create', join)).status, 403)
  assert.equal((await post(token, 'create', { ...join, members: 'web' })).status, 400)
  assert.equal((await post(token, 'create', { ...join, team: 'run_' + '1'.repeat(24) })).status, 422)
  const response = await post(token, 'create', join)
  assert.equal(response.status, 200)
  const member = await response.json()
  assert.notEqual(member.runId, first.runId)
  assert.equal((await (await post(token, 'create', join)).json()).runId, member.runId)
  assert.equal((await post(token, 'create', { ...join, requestId: randomUUID() })).status, 422)
  const group = selectRuns(ws)
  const child = group.runDir(group.list.find((name) => group.runDir(name) !== dir)!)
  await until(
    () => readManaged(child).leader,
    'joined agent',
    (l) => l.attempts.length > 0 && ['idle', 'blocked'].includes(l.state),
    30000,
  )
  assert.equal(read(child).remoteTeam, first.runId)
  assert.ok(!read(child).mail.some((m) => m.body === input.message))
  assert.ok(!read(dir).mail.some((m) => m.body === join.message))
  const snapshot = await observe(group, first.runId, new AbortController().signal)
  const peers = (snapshot.current as Fields).peers
  assert.equal(peers.length, 1)
  assert.equal(peers[0].messages[0].body, join.message)
  assert.deepEqual(peers[0].messages[0].attachments, ['review.md'])
  assert.ok(!JSON.stringify(peers).includes(child))
})

test('an approval-capable phone starts a live leader, reconnects and answers only that native request', {
  timeout: 55000,
}, async (t) => {
  const r = repo(t)
  r.stub(
    'codex',
    String.raw`
 const send=m=>console.log(JSON.stringify(m))
 const ask=(id,extra={})=>send({id,method:'item/commandExecution/requestApproval',params:{threadId:'${sid}',turnId:'t1',command:'npm test -- '+id,reason:'Needs network access',...extra}})
 require('readline').createInterface({input:process.stdin}).on('line',line=>{
 const msg=JSON.parse(line)
 if(msg.method==='initialize') return send({id:msg.id,result:{}})
 if(msg.method==='thread/start') return send({id:msg.id,result:{${codexPolicy()},thread:{id:'${sid}'}}})
 if(msg.method==='turn/start'){
 send({id:msg.id,result:{turn:{id:'t1'}}})
 send({method:'turn/started',params:{turn:{id:'t1'}}})
 ask('old-thread',{threadId:'other'})
 ask('old-turn',{turnId:'t0'})
 return ask('first')
 }
 if(msg.id==='old-thread'||msg.id==='old-turn')require('fs').appendFileSync('stale',msg.result.decision+'\n')
 if(msg.id==='first'||msg.id==='second'){
 require('fs').appendFileSync('answers',msg.result.decision+'\n')
 if(msg.id==='first')return ask('second')
 send({method:'item/agentMessage/delta',params:{delta:'Do'}})
 const wait=setInterval(()=>{
 if(!require('fs').existsSync('allow-final'))return
 clearInterval(wait)
 send({method:'item/agentMessage/delta',params:{delta:'ne'}})
 send({method:'turn/completed',params:{turn:{id:'t1',status:'completed'}}})
 },20)
 }
 })`,
  )
  const previous = process.env.PATH
  process.env.PATH = r.env.PATH
  t.after(() => {
    process.env.PATH = previous
  })
  const ws = workspace(r.cwd)
  const probe = net.createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const port = (probe.address() as net.AddressInfo).port
  await once(probe.close(), 'close')
  const origin = new URL('http://127.0.0.1:' + port)
  fs.mkdirSync(remoteDirectory(), { recursive: true, mode: 0o700 })
  const devices = registry(ws, origin.origin)
  const { server, revoke } = gateway(ws, origin, devices)
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  const grant = async (...allow: Capability[]) => (await devices.exchange(devices.invite(allow)))!
  const post = (token: string, action: string, input: object) =>
    fetch(origin.origin + '/actions/' + action, {
      method: 'POST',
      headers: { origin: origin.origin, 'content-type': 'application/json', authorization: 'Bearer ' + token },
      body: JSON.stringify(input),
    })
  const phone = (await devices.exchange(devices.invite(['chat', 'create', 'approval', 'decision'], workersPolicy())))!
  const other = await grant('chat', 'decision')
  const { runId } = await (
    await post(phone, 'create', { agent: 'codex', message: 'Start', requestId: randomUUID() })
  ).json()
  assert.ok(runId)
  const { read, selectRuns } = await import('../src/store/store.ts')
  const runs = selectRuns(ws)
  const dir = runs.runDir(runs.list[0])
  const snapshot = async (token: string) => {
    const res = await fetch(origin.origin + '/events/' + runId, {
      headers: { authorization: 'Bearer ' + token },
      signal: AbortSignal.timeout(8000),
    })
    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader()
    let frame = ''
    while (!frame.includes('\n\n')) {
      const { value, done } = await reader.read()
      assert.ok(!done)
      frame += value
    }
    await reader.cancel()
    return JSON.parse(frame.slice(6)).snapshot
  }
  const first = await until(() => readManaged(dir).leader.gate, 'first tool request', Boolean, 16000)
  assert.doesNotMatch(JSON.stringify(await snapshot(other)), /npm test|Needs network access/)
  const view = await snapshot(phone)
  assert.equal(view.runs[0].tools, 1)
  const tool = view.current.approvals[0]
  assert.match(tool.body, /npm test -- first/)
  assert.equal(tool.reason, 'Needs network access')
  assert.equal(tool.gate, first)
  const input = { runId, gate: first, attempt: tool.attempt, choice: 'allow_once' }
  assert.equal((await post(other, 'approval', input)).status, 403)
  assert.equal((await post(phone, 'decision', { runId, gate: first, message: 'Allow once' })).status, 422)
  assert.equal((await post(phone, 'approval', { ...input, choice: 'allow_always' })).status, 400)
  assert.equal((await post(phone, 'approval', { ...input, attempt: 'old' })).status, 422)
  const device = devices.identify(other)
  assert.ok(device)
  const rpc = {
    method: 'remote.approval' as const,
    workspace: ws,
    runId,
    args: { input, device, origin: origin.origin },
  }
  await assert.rejects(callRuntime(rpc), /Access revoked/)
  await assert.rejects(callRuntime({ ...rpc, method: 'remote.chat' }), /Invalid remote request/)
  // @ts-expect-error A forged action must also be rejected by the Runtime.
  await assert.rejects(callRuntime({ ...rpc, args: { ...rpc.args, action: 'chat' } }), /Invalid remote request/)
  const disposable = await grant('read', 'approval')
  const release = acquire(dir, 'writing')!
  const pending = post(disposable, 'approval', input)
  await new Promise((resolve) => setTimeout(resolve, 100))
  revoke(devices.identify(disposable)!)
  release()
  assert.ok([401, 403, 422].includes((await pending).status))
  assert.equal((await post(phone, 'approval', input)).status, 200)
  const second = await until(
    () => readManaged(dir).leader.gate,
    'second request',
    (v) => v && v !== first,
    10000,
  )
  assert.equal((await (await post(phone, 'approval', input)).json()).duplicate, true)
  assert.equal((await post(phone, 'approval', { ...input, choice: 'reject_once' })).status, 422)
  assert.equal(readManaged(dir).leader.gate, second)
  assert.equal((await post(phone, 'approval', { ...input, gate: second, choice: 'reject_once' })).status, 200)
  const streaming = await fetch(origin.origin + '/events/' + runId, {
    headers: { authorization: 'Bearer ' + other },
    signal: AbortSignal.timeout(10000),
  })
  const reader = streaming.body!.pipeThrough(new TextDecoderStream()).getReader()
  let frame = ''
  let preview
  while (!preview) {
    const { done, value } = await reader.read()
    assert.equal(done, false)
    frame += value
    for (const record of frame.split('\n\n').slice(0, -1)) {
      if (record.startsWith('data: ')) preview ??= JSON.parse(record.slice(6)).preview
      if (record.startsWith('event: reply\ndata: ')) preview ??= JSON.parse(record.slice('event: reply\ndata: '.length))
    }
  }
  await reader.cancel()
  assert.equal(preview.body, 'Do')
  assert.doesNotMatch(frame, /npm test|Needs network access/)
  assert.equal(readManaged(dir).leader.state, 'running')
  fs.writeFileSync(r.cwd + '/allow-final', '')
  await until(
    () => readManaged(dir).leader.state,
    'idle',
    (v) => v === 'idle',
    10000,
  )
  assert.equal(fs.readFileSync(r.cwd + '/answers', 'utf8'), 'accept\ndecline\n')
  assert.equal(fs.readFileSync(r.cwd + '/stale', 'utf8'), 'decline\ndecline\n')
  assert.equal(read(dir).mail.filter((m) => m.answeredByDevice === devices.identify(phone)).length, 2)
  assert.equal(readManaged(dir).leader.attempts.length, 1)
  const finished = await snapshot(other)
  assert.deepEqual(
    finished.current.messages.map((m: { body: string }) => m.body),
    ['Start', 'Done'],
  )
})

test('Server cutover separates status, renews the same Device and reattaches surviving shells', async (t) => {
  const r = repo(t)
  r.stub(
    'claude',
    `const args=process.argv,send=x=>console.log(JSON.stringify(x))
  if(args.includes('auth')){
    const signedOut=require('node:fs').existsSync('signed-out')
    send({loggedIn:!signedOut})
    process.exit(signedOut?1:0)
  }
  const session_id=args[args.indexOf(args.includes('--resume')?'--resume':'--session-id')+1]
  require('readline').createInterface({input:process.stdin}).on('line',line=>{
   const m=JSON.parse(line)
   if(m.type==='control_request')return send({type:'control_response',response:{subtype:'success'}})
   send({type:'system',subtype:'init',session_id})
   if(line.includes('hold the turn'))return send({type:'stream_event',session_id,event:{type:'content_block_delta',delta:{type:'text_delta',text:'working'}}})
   if(line.includes('Mode probe')) return send({type:'result',session_id,result:args[args.indexOf('--permission-mode')+1]})
   if(line.includes('You are Lin.')){
    const correct=args[args.indexOf('--model')+1]==='sonnet' && line.includes('image/jpeg')
    send({type:'stream_event',session_id,event:{type:'content_block_delta',delta:{type:'text_delta',text:'Checking git log'}}})
    return setTimeout(()=>send({type:'result',session_id,result:correct?'Bot received image':'Incorrect Bot target'}),750)
   }
   send({type:'result',session_id,result:'Hello from a stub'})
  })`,
  )
  for (const args of [
    ['remote', 'serve'],
    ['serve', 'stop'],
    ['pair', '--allow-all', '--agent-policy'],
    ['pair', '--allow', 'approval'],
    ['pair', '--allow', 'chat', '--agent-policy'],
  ])
    assert.notEqual(r.invoke(...args).status, 0)
  const probe = net.createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address() as net.AddressInfo
  probe.close()
  await once(probe, 'close')
  const origin = 'http://127.0.0.1:' + port
  async function start() {
    const host = spawn(process.execPath, [cli, 'serve', '--port', String(port)], { env: r.env, cwd: r.cwd })
    t.after(() => {
      host.kill()
    })
    const ready = await Promise.race([once(host.stdout, 'data'), once(host.stderr, 'data')])
    assert.match(String(ready[0]), /Fleet Server/)
    assert.doesNotMatch(String(ready[0]), /Code \(5 min\)/)
    return async () => {
      const exit = once(host, 'exit')
      host.kill('SIGTERM')
      assert.equal((await exit)[0], 0)
    }
  }
  const stop = await start()
  function pair(...args: string[]) {
    const res = r.invoke('pair', ...args)
    assert.equal(res.status, 0, res.stderr)
    return res.stdout.trim()
  }
  const exchange = (invitation: string, token?: string) =>
    fetch(origin + '/pair', {
      method: 'POST',
      headers: { origin, 'content-type': 'text/plain', ...(token ? { authorization: 'Bearer ' + token } : {}) },
      body: invitation.split(' ').at(-1),
    })
  const call = (token: string, path: string, body?: unknown) =>
    fetch(origin + path, {
      method: body ? 'POST' : 'GET',
      headers: { origin, authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    })
  const value = async (token: string, path: string, body?: unknown) => {
    const res = await call(token, path, body)
    assert.equal(res.status, 200, path + ' ' + (await res.clone().text()))
    return res.json()
  }
  const status = await (await exchange(pair())).text()
  assert.deepEqual((await value(status, '/descriptor')).allow, [])
  for (const path of [
    '/events',
    '/conversations',
    '/conversations/usage',
    '/conversations/automations',
    '/terminals',
    '/runs',
    '/actions/pushKey',
  ])
    assert.equal((await call(status, path, path.startsWith('/actions') ? {} : undefined)).status, 403, path)
  const invitation = pair('--allow', 'read,chat,create,decision,stop')
  assert.match(invitation, /Full OS account access/)
  assert.match(invitation, /YOLO/)
  const limited = await (await exchange(invitation)).text()
  const descriptor = await value(limited, '/descriptor')
  assert.deepEqual(descriptor.allow, ['read', 'chat', 'create', 'decision', 'stop'])
  assert.equal(descriptor.policy, undefined)
  const { endpoint } = await import('../src/runtime/rpc/endpoint.ts')
  const subscription = (await call(limited, '/events')).body!.pipeThrough(new TextDecoderStream()).getReader()
  assert.match((await subscription.read()).value!, /event: stale/)
  assert.ok(!fs.existsSync(endpoint().socket))
  await value(limited, '/runs')
  let frame = ''
  for (let i = 0; i < 5 && !frame.includes('data: {'); i++) frame += (await subscription.read()).value
  assert.match(frame, /"runs":\[\]/)
  await subscription.cancel()
  const scoped = await (await exchange(pair('--allow', 'chat,create', '--agent-policy'))).text()
  const explicit = await value(scoped, '/descriptor')
  assert.deepEqual(explicit.allow, ['chat', 'create'])
  assert.deepEqual(explicit.policy, { mode: 'self', permissions: 'ask', vendors: [] })
  const offer = pair('--allow-all')
  assert.match(offer, /Full OS account access.*127\.0\.0\.1/)
  assert.match(offer, /Agent policy .*vendors/)
  const original = await (await exchange(offer)).text()
  const grant = await value(original, '/descriptor')
  assert.deepEqual(grant.allow, [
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
  ])
  assert.deepEqual(grant.policy, explicit.policy)
  const renew = pair('--renew', grant.id)
  assert.match(renew, /Full OS account access/)
  assert.equal((await exchange(renew)).status, 401)
  const token = await (await exchange(renew, original)).text()
  assert.equal((await call(original, '/descriptor')).status, 401)
  const fresh = await value(token, '/descriptor')
  assert.equal(fresh.id, grant.id)
  assert.equal(fresh.revision, grant.revision + 1)
  assert.deepEqual(fresh.allow, grant.allow)
  assert.deepEqual(fresh.policy, grant.policy)
  assert.deepEqual(await value(limited, '/descriptor'), descriptor)
  assert.equal((await call(limited, '/terminals')).status, 403)
  assert.deepEqual(await value(limited, '/conversations/agents'), ['claude'])
  const options = await value(limited, '/conversations/options')
  assert.deepEqual(options.agents, [
    { tool: 'claude', models: ['sonnet', 'opus', 'haiku'], images: true, modes: ['ask', 'edit', 'auto'], locked: [] },
  ])
  const bot = { id: randomUUID(), name: 'Lin', role: 'Check code.', agent: 'claude', model: 'sonnet' }
  const bots = '/conversations/bots'
  assert.equal((await call(status, bots, bot)).status, 403)
  assert.deepEqual(await value(limited, bots, bot), { id: bot.id })
  assert.deepEqual(await value(limited, bots, bot), { id: bot.id })
  assert.equal((await call(limited, bots, { ...bot, role: 'Other role' })).status, 409)
  assert.deepEqual(await value(limited, '/conversations'), [])
  assert.deepEqual((await value(scoped, '/conversations/inbox')).bots, [])
  const photo = { name: 'photo.jpg', bytes: '/9j/AQ==' }
  const opening = {
    requestId: randomUUID(),
    bot: bot.id,
    agent: 'claude',
    model: 'sonnet',
    body: 'Check image',
    attachments: [photo],
  }
  assert.equal((await call(scoped, '/conversations', opening)).status, 409)
  assert.equal((await call(limited, '/conversations', { ...opening, model: 'arbitrary' })).status, 400)
  assert.equal((await call(limited, '/conversations', { ...opening, model: 'opus' })).status, 409)
  for (const attachments of [[{ ...photo, bytes: 'YWJj' }], Array(7).fill(photo), [{ ...photo, path: '/tmp/other' }]]) {
    assert.equal((await call(limited, '/conversations', { ...opening, attachments })).status, 400)
  }
  const signedOut = r.cwd + '/signed-out'
  fs.writeFileSync(signedOut, '')
  assert.equal((await call(limited, '/conversations', opening)).status, 422)
  fs.unlinkSync(signedOut)
  assert.deepEqual(await value(limited, '/conversations'), [])
  const home = await value(limited, '/conversations', opening)
  assert.deepEqual(await value(limited, '/conversations', opening), home)
  assert.equal((await call(limited, '/conversations', { ...opening, requestId: randomUUID() })).status, 409)
  const inbox = await value(limited, '/conversations/inbox')
  assert.equal(inbox.bots[0].home, home.conversation)
  const base = '/conversations/' + home.conversation
  assert.deepEqual(await value(limited, base + '/attachments/' + home.input + '/1'), {
    mimeType: 'image/jpeg',
    data: photo.bytes,
  })
  assert.equal(
    (await call(limited, base + '/messages', { body: 'next', requestId: randomUUID(), model: 'opus' })).status,
    400,
  )
  let sawBotReplying = false
  for (let i = 0; ; i++) {
    const history = await value(limited, base + '/history')
    assert.equal(history.agent.model, 'sonnet')
    if (history.stream?.streaming) {
      sawBotReplying = true
      assert.deepEqual(history.stream, { streaming: true, turnId: history.stream.turnId })
    }
    assert.doesNotMatch(JSON.stringify(history), /Checking git log/)
    if (history.items.at(-1).body === 'Bot received image') break
    assert.ok(i < 100, JSON.stringify(history))
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  assert.ok(sawBotReplying)
  assert.deepEqual(await value(limited, '/conversations/automations'), [])
  const usage = await value(limited, '/conversations/usage')
  assert.deepEqual(usage, [{ tool: 'claude', chats: 1, turns: 1, reported: 0, tokens: 0 }])
  const restart = bots + '/' + bot.id + '/restart'
  const expected = { home: home.conversation }
  assert.equal((await call(status, restart, expected)).status, 403)
  assert.equal((await call(scoped, restart, expected)).status, 409)
  assert.equal((await call(limited, restart, { ...expected, agent: 'other' })).status, 400)
  assert.deepEqual(await value(limited, restart, expected), { previous: home.conversation })
  assert.deepEqual(await value(limited, restart, expected), { previous: home.conversation })
  const archived = await value(limited, base + '/history')
  assert.equal(archived.bot.id, bot.id)
  assert.equal(archived.archived, true)
  assert.equal(archived.send, false)
  assert.equal(archived.items.at(-1).body, 'Bot received image')
  assert.equal((await call(limited, base + '/messages', { requestId: randomUUID(), body: 'Late' })).status, 409)
  assert.deepEqual(await value(limited, '/conversations', opening), home)
  const reset = await value(limited, '/conversations/inbox')
  assert.deepEqual(reset.bots[0].previous, [home.conversation])
  assert.equal(reset.bots[0].home, undefined)
  assert.equal(reset.chats[0].archived, true)
  const nextHome = await value(limited, '/conversations', { ...opening, requestId: randomUUID() })
  assert.notEqual(nextHome.conversation, home.conversation)
  assert.equal((await call(limited, restart, expected)).status, 409)
  assert.equal((await value(limited, '/conversations/inbox')).bots[0].home, nextHome.conversation)
  const autoBot = { ...bot, id: randomUUID(), name: 'Automatic', execution: 'auto' }
  await value(limited, bots, autoBot)
  const profiles = await value(limited, '/conversations/options')
  assert.equal(profiles.bots.find((b: { id: string }) => b.id === autoBot.id).agent.execution, 'auto')
  for (const [execution, expected] of [
    ['auto', 'bypassPermissions'],
    ['edit', 'acceptEdits'],
    [undefined, 'default'],
  ]) {
    const probe = {
      agent: 'claude',
      model: 'sonnet',
      body: 'Mode probe',
      requestId: randomUUID(),
      execution,
      bot: execution === 'auto' ? autoBot.id : undefined,
    }
    const receipt = await value(limited, '/conversations', probe)
    const path = '/conversations/' + receipt.conversation
    for (let i = 0; ; i++) {
      const history = await value(limited, path + '/history')
      assert.equal(history.agent.execution, execution ?? 'ask')
      if (history.items.at(-1).body === expected) break
      assert.ok(i < 100, JSON.stringify(history))
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  }
  const autoProfile = profiles.bots.find((b: { id: string }) => b.id === autoBot.id)
  const editPath = bots + '/' + autoBot.id + '/edit'
  const edit = {
    revision: autoProfile.revision,
    expectedHome: (await value(limited, '/conversations/inbox')).bots.find((b: { id: string }) => b.id === autoBot.id)
      .home,
    name: 'Helper',
    role: 'Help me',
    agent: 'claude',
    model: 'opus',
    execution: 'ask',
  }
  assert.equal((await call(status, editPath, edit)).status, 403)
  assert.equal((await call(scoped, editPath, edit)).status, 409)
  assert.equal((await call(limited, editPath, { ...edit, model: 'not-a-model' })).status, 400)
  assert.equal((await call(limited, editPath, { ...edit, execution: 'read' })).status, 409)
  assert.equal((await call(limited, editPath, { ...edit, storage: 'other' })).status, 400)
  const savedBot = await value(limited, editPath, edit)
  assert.deepEqual(await value(limited, editPath, edit), savedBot)
  assert.equal((await call(limited, editPath, { ...edit, role: 'Stale' })).status, 409)
  const past = await value(limited, '/conversations/' + edit.expectedHome + '/history')
  assert.equal(past.bot.name, 'Automatic')
  assert.deepEqual(past.bot.agent, past.agent)
  assert.equal(past.bot.revision, undefined)
  assert.equal(past.agent.execution, 'auto')
  assert.equal(past.agent.model, 'sonnet')
  assert.equal(past.send, false)
  const edited = (await value(limited, '/conversations/inbox')).bots.find((b: { id: string }) => b.id === autoBot.id)
  assert.equal(edited.home, undefined)
  assert.equal(edited.name, 'Helper')
  assert.equal(edited.agent.model, 'opus')
  assert.equal(edited.agent.execution, 'ask')
  const nextMessage = {
    agent: 'claude',
    model: 'opus',
    execution: 'ask',
    requestId: randomUUID(),
    bot: autoBot.id,
    body: 'Mode probe',
  }
  assert.equal((await call(limited, '/conversations', nextMessage)).status, 409)
  const nextChat = await value(limited, '/conversations', { ...nextMessage, botRevision: savedBot.revision })
  assert.notEqual(nextChat.conversation, edit.expectedHome)
  assert.equal((await value(limited, '/conversations/' + nextChat.conversation + '/history')).agent.model, 'opus')
  const unchanged = await (await exchange(pair('--allow', 'chat,create', '--agent-policy'))).text()
  assert.equal((await value(unchanged, '/descriptor')).policy.permissions, 'ask')
  r.stub('codex', '')
  r.stub('agy', "console.log('gemini-test')")
  r.stub(
    'pi',
    `const args = process.argv.slice(2)
    const flags = ['--no-tools','--no-extensions','--no-mcp','--no-skills','--no-prompt-templates','--no-themes','--no-context-files','--no-approve']
    if (args.includes('--help')) {
      for (const flag of [...flags,'--list-models','--session-id','--tools']) console.log(flag+'  help')
      process.exit(0)
    }
    if (!flags.every(flag=>args.includes(flag))) process.exit(1)
    if (args.includes('--list-models')) {
      console.log('provider model context max-out thinking images')
      console.log('alpha one 100 10 yes no')
      console.log('beta two 200 20 no yes')
      process.exit(0)
    }
    const old=args.includes('--session')
    const fs=require('node:fs')
    const images=args.filter(a=>a.startsWith('@'))
    if(images.length!==1 || fs.readFileSync(images[0].slice(1)).toString('base64')!=='/9j/AQ==')process.exit(1)
    if(old && args.at(-1)!==' @not-a-path')process.exit(1)
    fs.writeFileSync('image-location',images[0].slice(1))
    const id=args[args.indexOf(old?'--session':'--session-id')+1]
    console.log(JSON.stringify({type:'session',id}))
    console.log(JSON.stringify({type:'message_end',message:{role:'assistant',provider:args[args.indexOf('--provider')+1],
      model:args[args.indexOf('--model')+1],stopReason:'stop',content:[{type:'text',text:old?'Continued':'First'}]}}))`,
  )
  assert.equal((await call(status, '/conversations/tools')).status, 403)
  assert.equal((await call(status, '/conversations/options/claude')).status, 403)
  assert.equal((await call(limited, '/conversations/options/unknown')).status, 400)
  assert.deepEqual(
    await value(limited, '/conversations/tools'),
    ['codex', 'claude', 'pi', 'agy'].map((tool) => ({ tool, installed: true })),
  )
  const single = await value(limited, '/conversations/options/claude')
  assert.deepEqual(single, { agents: options.agents, blocked: [] })
  const catalog = await value(limited, '/conversations/options')
  assert.deepEqual(catalog.blocked, [])
  assert.deepEqual(await value(limited, '/conversations/agents'), ['codex', 'claude', 'agy', 'pi'])
  assert.deepEqual(
    catalog.agents
      .filter((a: { tool: string }) => a.tool === 'pi')
      .map((a: { provider: string; models: string[] }) => [a.provider, a.models]),
    [
      ['alpha', ['one']],
      ['beta', ['two']],
    ],
  )
  const piBot = {
    id: randomUUID(),
    name: 'Pi bot',
    role: 'Summarize',
    agent: 'pi',
    provider: 'beta',
    model: 'two',
    execution: 'text',
  }
  assert.equal((await call(limited, bots, { ...piBot, provider: 'alpha' })).status, 400)
  assert.equal((await call(limited, bots, { ...piBot, agent: 'claude' })).status, 400)
  assert.deepEqual(await value(limited, bots, piBot), { id: piBot.id })
  const piStart = {
    requestId: randomUUID(),
    agent: 'pi',
    provider: 'beta',
    model: 'two',
    execution: 'text',
    bot: piBot.id,
    body: 'Hello',
    attachments: [photo],
  }
  const unsupported = { ...piStart, bot: undefined, provider: 'alpha', model: 'one' }
  assert.equal((await call(limited, '/conversations', unsupported)).status, 400)
  assert.equal(
    (await call(limited, '/conversations', { ...piStart, attachments: undefined, provider: 'alpha', model: 'one' }))
      .status,
    409,
  )
  assert.equal((await call(limited, '/conversations', { ...piStart, execution: 'auto' })).status, 409)
  const piHome = await value(limited, '/conversations', piStart)
  const piPath = '/conversations/' + piHome.conversation
  for (const expected of ['First', 'Continued']) {
    if (expected === 'Continued')
      await value(limited, piPath + '/messages', {
        requestId: randomUUID(),
        body: '@not-a-path',
        attachments: [photo],
      })
    for (let i = 0; ; i++) {
      const history = await value(limited, piPath + '/history')
      assert.equal(history.agent.provider, 'beta')
      if (history.items.at(-1).body === expected) break
      assert.ok(i < 80, JSON.stringify(history))
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  }
  assert.equal(fs.existsSync(fs.readFileSync(path.join(r.cwd, 'image-location'), 'utf8')), false)
  r.stub('pi', "console.log('Older version')")
  const stalePi = await value(limited, '/conversations/options')
  assert.ok(
    stalePi.blocked.some((row: { tool: string; reason: string }) => row.tool === 'pi' && row.reason === 'unsupported'),
  )
  assert.equal((await call(limited, piPath + '/messages', { requestId: randomUUID(), body: 'Decline' })).status, 409)
  const requestId = randomUUID()
  const receipt = await value(limited, '/conversations', { requestId, agent: 'claude', body: 'Hi' })
  assert.deepEqual(await value(limited, '/conversations/receipts/' + requestId), receipt)
  const historyPath = '/conversations/' + receipt.conversation + '/history'
  assert.equal((await value(limited, historyPath)).send, true)
  for (let i = 0; ; i++) {
    const history = await value(limited, historyPath)
    if (history.items.some((item: { body: string }) => item.body === 'Hello from a stub')) break
    assert.ok(i < 100, JSON.stringify(history))
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  assert.deepEqual(await value(limited, '/runs'), [])
  const a = await value(token, '/terminals', { requestId: randomUUID() })
  const b = await value(token, '/terminals', { requestId: randomUUID() })
  assert.notEqual(a.pid, b.pid)
  const first = '/conversations/' + receipt.conversation
  const unread = (await value(limited, historyPath)).unread
  assert.ok(unread)
  assert.equal(await value(limited, first + '/read', { item: unread }), true)
  assert.equal((await value(limited, historyPath)).unread, undefined)
  const sibling =
    '/conversations/' +
    (await value(limited, '/conversations', { requestId: randomUUID(), agent: 'claude', body: 'hold the turn' }))
      .conversation
  async function running(chat: string, previous?: string): Promise<string> {
    for (let i = 0; i < 120; i++) {
      const { stream } = await value(limited, chat + '/history')
      if (stream?.text === 'working' && stream.turnId && stream.turnId !== previous) return stream.turnId
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    throw Error('Expected a streaming attempt in ' + chat)
  }
  const message = () => value(limited, first + '/messages', { requestId: randomUUID(), body: 'hold the turn' })
  await message()
  const attempt = await running(first)
  const other = await running(sibling)
  await message()
  assert.equal(await value(limited, first + '/stop', { attempt }), true)
  const next = await running(first, attempt)
  assert.equal(await value(limited, first + '/stop', { attempt }), false)
  assert.equal(await running(first), next)
  assert.equal(await running(sibling), other)
  assert.deepEqual(await value(limited, '/runs'), [])
  await stop()
  const again = await start()
  assert.equal(await running(first), next)
  assert.equal(await running(sibling), other)
  assert.equal(await value(limited, first + '/stop', { attempt: next }), true)
  assert.equal(await value(limited, sibling + '/stop', { attempt: other }), true)
  const list = await value(token, '/terminals')
  for (const s of [a, b]) {
    assert.ok(
      list.items.some(
        (i: typeof a) => i.terminalId === s.terminalId && i.pid === s.pid && i.daemonEpoch === s.daemonEpoch,
      ),
    )
    await value(token, '/terminals/' + s.terminalId + '/stop', { daemonEpoch: s.daemonEpoch })
  }
  await again()
  const listing = pair('devices')
  assert.match(listing, /Fleet Server offline/)
  assert.doesNotMatch(listing, /PID/)
  assert.ok(listing.includes(grant.id))
  assert.match(pair('revoke', grant.id), /revoked.*Shells keep running.*\/ps/)
  assert.ok(!pair('devices').includes(grant.id))
})

test('offline administration waits for Server handover and never starts a listener', async (t) => {
  const r = repo(t)
  const origin = 'https://offline.example'
  fs.mkdirSync(remoteDirectory(), { recursive: true, mode: 0o700 })
  const devices = registry(workspace(r.cwd), origin)
  const token = (await devices.exchange(devices.invite(['terminal'])))!
  const id = devices.identify(token)!
  const release = acquire(remoteDirectory(), 'serving', false)!
  const child = spawn(process.execPath, [cli, 'pair', 'revoke', id], { cwd: r.cwd, env: r.env })
  const closed = once(child, 'close')
  t.after(() => {
    child.kill()
  })
  try {
    await new Promise((resolve) => setTimeout(resolve, 600))
    assert.equal(devices.identify(token), id)
    assert.equal(child.exitCode, null)
  } finally {
    release()
  }
  assert.equal((await closed)[0], 0)
  assert.equal(devices.identify(token), undefined)
  assert.match(r.invoke('pair', 'devices').stdout, /Fleet Server offline/)
})
