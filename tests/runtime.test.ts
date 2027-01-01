import { generateId } from '../src/store/db/generated-id.ts'
import { runId } from '../src/store/db/runs/run-store.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { once } from 'node:events'
import { spawn, execFile, fork } from 'node:child_process'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import { settings } from '../src/store/settings.ts'
import { databaseFile } from '../src/store/db/orchestration-connection.ts'
import { pathToFileURL } from 'node:url'
import { createConnection, createServer } from 'node:net'
import { pullRequest, followPR, readManaged, guardClient, cli, repo, until, root, task, sid } from './helpers.ts'
import { endpoint } from '../src/runtime/rpc/endpoint.ts'
import { attachRuntime, callRuntime, UncertainDelivery } from '../src/runtime/rpc/client.ts'
import { workspace } from '../src/store/workspace.ts'
import { acquire } from '../src/store/lock.ts'
import { managedLeader, edit, read, savedRuns } from '../src/store/store.ts'
import { unwatched } from '../src/runtime/orchestration/follow-pr.ts'
import { post } from '../src/runtime/orchestration/protocol.ts'

const createArgs = {
  permissions: 'auto',
  message: 'Ship it',
  agent: { tool: 'codex', provider: 'openai', vendor: 'openai' },
} as const

function owner(dir: string) {
  const owners = fs.readdirSync(path.join(dir, 'owner'))
  assert.equal(owners.length, 1)
  return Number(owners[0].split('.')[0])
}
test('ten CLI clients share one runtime, claim once and recover a killed owner without replay', async (t) => {
  const r = repo(t)
  r.init()
  const run = r.runDir()
  const ids = edit(run, (s) => Array.from({ length: 10 }, (_, i) => post(s, 'api', 'user', 'item ' + i).id))
  const { socket, dir } = endpoint()
  const pages = await Promise.all(
    ids.map(async () => {
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [cli, 'inbox', '--take', '--limit', '1', '--json'],
        { env: r.env, cwd: r.cwd },
      )
      return JSON.parse(stdout)[0].id
    }),
  )
  assert.deepEqual(pages.sort(), ids.sort())
  const pid = owner(dir)
  assert.equal(fs.statSync(dir).mode & 0o077, 0)
  assert.ok(fs.statSync(socket).isSocket())
  const receipts = r.call('ack', ...ids)
  assert.equal(owner(dir), pid)
  process.kill(pid, 'SIGKILL')
  await until(() => {
    try {
      process.kill(pid, 0)
      return false
    } catch {
      return true
    }
  }, 'dead runtime')
  assert.deepEqual(r.call('ack', ...ids), receipts)
  assert.notEqual(owner(dir), pid)
  assert.deepEqual(r.call('inbox', '--pending'), [])
  process.kill(owner(dir), 'SIGTERM')
  await until(() => !fs.existsSync(socket), 'socket cleanup')
})
test('two attached clients keep the runtime alive through its first request until the last disconnect', async (t) => {
  const r = repo(t)
  const { socket } = endpoint()
  const url = new URL('../src/runtime/runtime.ts', import.meta.url).href
  const runtime = spawn(
    process.execPath,
    ['--input-type=module', '-e', `import {serve} from ${JSON.stringify(url)};await serve(500)`],
    { env: r.env, cwd: r.cwd, stdio: 'ignore' },
  )
  t.after(() => {
    if (runtime.exitCode === null) runtime.kill()
  })
  await until(() => fs.existsSync(socket), 'runtime start')
  const a = await attachRuntime()
  const b = await attachRuntime()
  a.end()
  await delay(750)
  assert.equal(runtime.exitCode, null)
  assert.equal(owner(endpoint().dir), runtime.pid)
  assert.deepEqual(r.call('list'), [])
  assert.equal(owner(endpoint().dir), runtime.pid)
  const done = once(runtime, 'exit')
  b.end()
  assert.equal((await done)[0], 0)
  assert.ok(!fs.existsSync(socket))
})
test('shutdown does not admit a first conversation while its handler loads', async (t) => {
  const r = repo(t)
  const ws = workspace(r.cwd)
  const { socket } = endpoint()
  const entered = path.join(r.cwd, 'loading')
  const released = path.join(r.cwd, 'release')
  const loaded = path.join(r.cwd, 'loaded')
  const hook = path.join(r.tmp, 'pause-create.cjs')
  const pause = `
    const gateFS = await import('node:fs');
    gateFS.writeFileSync(${JSON.stringify(entered)}, '');
    while (!gateFS.existsSync(${JSON.stringify(released)})) await new Promise(resolve => setTimeout(resolve, 10));
    setImmediate(() => gateFS.writeFileSync(${JSON.stringify(loaded)}, ''));
  `
  fs.writeFileSync(
    hook,
    `require('node:module').registerHooks({
      load(url, context, next) {
        const result = next(url, context);
        if (url.endsWith('/methods/runs/dashboard.ts')) result.source += ${JSON.stringify(pause)};
        return result;
      }
    });`,
  )
  const runtime = spawn(process.execPath, ['--require', hook, path.join(root, 'src/runtime/runtime.ts')], {
    env: r.env,
    cwd: r.cwd,
    stdio: 'ignore',
  })
  t.after(() => runtime.kill())
  const done = once(runtime, 'exit')
  await until(() => fs.existsSync(socket), 'runtime start')
  // Hold the server open during shutdown, without keeping the request socket open.
  const lease = createConnection({ path: socket, allowHalfOpen: true })
  t.after(() => lease.destroy())
  await once(lease, 'connect')
  lease.write('attach\n')
  const drained = once(lease, 'end')
  const disconnected = assert.rejects(
    callRuntime({ method: 'create', workspace: ws, args: { ...createArgs, remember: true } }),
    /disconnected/,
  )
  await until(() => fs.existsSync(entered), 'first handler import')
  runtime.kill('SIGTERM')
  await drained
  await disconnected
  fs.writeFileSync(released, '')
  await until(() => fs.existsSync(loaded), 'handler loaded after shutdown')
  lease.end()
  assert.equal((await done)[0], 0)
  assert.deepEqual(savedRuns(ws).list, [])
  assert.equal(settings().chatPermissions, undefined)
})

test('a busy Run does not block another mailbox, and caller roles never leak between clients', async (t) => {
  const r = repo(t)
  r.init()
  const ws = workspace(r.cwd)
  const { dir } = endpoint()
  const lease = await attachRuntime()
  const release = acquire(r.runDir(), 'writing')!
  const read = { workspace: ws, run: 'demo', method: 'inbox' as const, args: {} }
  const waiting = callRuntime({ ...read, method: 'send', name: 'api', args: { message: 'queued' } })
  let completed = false
  void waiting.then(
    () => (completed = true),
    () => (completed = true),
  )
  try {
    await delay(80)
    await assert.rejects(callRuntime({ ...read, role: 'api', turn: 'stale' }), /Stale/)
    assert.deepEqual((await callRuntime(read)).value, [])
    assert.equal(completed, false)
  } finally {
    release()
  }
  await waiting
  assert.equal(r.call('inbox')[0].body, 'queued')
  lease.end()
  process.kill(owner(dir), 'SIGTERM')
})
test('an invalid or lost runtime reply never confirms or resends a mutation', async (t) => {
  const r = repo(t)
  const { socket, dir } = endpoint()
  const request = { method: 'ack' as const, workspace: workspace(r.cwd), args: { messageIds: ['a'] } }
  let calls = 0
  let reply: (id: string) => string | undefined
  const server = createServer((peer) =>
    peer.once('data', (data) => {
      calls++
      const response = reply(JSON.parse(data.toString()).id)
      if (response === undefined) peer.destroy()
      else peer.end(response)
    }),
  )
  server.listen(socket)
  await once(server, 'listening')
  try {
    const value = { id: 'a', from: 'user', to: 'api', body: 'do work', ack: { by: 'api', at: 'now' } }
    const invalid: ((id: string) => string | undefined)[] = [
      () => undefined,
      () => '{broken\n',
      () => JSON.stringify({ id: 'other', result: { value } }) + '\n',
      (id) => JSON.stringify({ id, result: {} }) + '\n',
      (id) => JSON.stringify({ id, result: true }) + '\n',
      (id) => JSON.stringify({ id, result: [] }) + '\n',
      (id) => JSON.stringify({ id, result: { value }, error: 'ambiguous' }) + '\n',
      (id) => JSON.stringify({ id, result: { value, notice: {} } }) + '\n',
      (id) => JSON.stringify({ id, result: { value, wake: 42 } }) + '\n',
      (id) => JSON.stringify({ id, result: { value: {} } }) + '\n',
      (id) => JSON.stringify({ id, result: { value: { ...value, id: 'b' } } }) + '\n',
      (id) => (JSON.stringify({ id, result: { value } }) + '\n').repeat(2),
    ]
    for (reply of invalid) await assert.rejects(callRuntime(request), UncertainDelivery)
    assert.equal(calls, invalid.length)
    reply = (id) => JSON.stringify({ id, result: { value } }) + '\n'
    assert.deepEqual((await callRuntime(request)).value, value)
    reply = (id) => JSON.stringify({ id, result: {} }) + '\n'
    const ws = request.workspace
    const create = { workspace: ws, method: 'create', args: createArgs } as const
    for (const mutation of [
      create,
      { workspace: ws, method: 'chat', name: 'api', args: { dir, expected: null, message: 'work' } },
      { workspace: ws, method: 'decision', args: { dir, id: 'gate', message: 'yes' } },
      { workspace: ws, method: 'send', name: 'api', args: { message: 'work' } },
    ] as const)
      await assert.rejects(callRuntime(mutation), UncertainDelivery)
    assert.equal(
      (await callRuntime({ workspace: ws, method: 'markRead', name: 'api', args: { dir, id: 'a' } })).value,
      undefined,
    )
    reply = (id) => JSON.stringify({ id, result: { value: { id: 'work', state: 'invented' } } }) + '\n'
    await assert.rejects(
      callRuntime({
        method: 'finishWorker',
        dir,
        pid: process.pid,
        name: 'api',
        attempt: 'work',
        result: { state: 'passed' },
      }),
      UncertainDelivery,
    )
    reply = (id) => JSON.stringify({ id, error: 'Rejected by host' }) + '\n'
    await assert.rejects(callRuntime(request), /Rejected by host/)
    reply = (id) => JSON.stringify({ id, result: { value } }) + '\n'
    await assert.rejects(
      callRuntime({ ...request, method: 'inbox', args: { take: true, ack: ['a'] } }),
      UncertainDelivery,
    )
    assert.deepEqual((await callRuntime({ ...request, method: 'inbox', args: { id: 'a' } })).value, value)
    const pathWithNewline = '/project\nname/demo'
    reply = (id) => JSON.stringify({ id, result: { value: pathWithNewline, runId: 'run' } }) + '\n'
    assert.equal((await callRuntime(create)).value, pathWithNewline)
    const lines: string[] = []
    reply = (id) => JSON.stringify({ id, line: 'one', result: { value: 'success' } }) + '\n'
    await assert.rejects(
      callRuntime(request, (line) => lines.push(line)),
      UncertainDelivery,
    )
    assert.equal(lines.length, 0)
    reply = (id) =>
      [
        { id, line: 'one' },
        { id, line: 'two' },
        { id, result: { value: 'done' } },
      ]
        .map((frame) => JSON.stringify(frame) + '\n')
        .join('')
    assert.equal(
      (
        await callRuntime(
          { workspace: ws, method: 'inspect', name: 'api', args: { op: 'logs', follow: true } },
          (line) => lines.push(line),
        )
      ).value,
      'done',
    )
    assert.deepEqual(lines, ['one', 'two'])
  } finally {
    server.close()
  }
  fs.chmodSync(dir, 0o755)
  assert.throws(() => endpoint(), /Unsafe/)
  fs.chmodSync(dir, 0o700)
  fs.rmdirSync(dir)
})

test('release switch keeps five existing clients usable and rejects a foreign schema', async (t) => {
  const r = repo(t)
  r.init()
  const current = path.join(r.tmp, 'current')
  fs.symlinkSync(root, current)
  const release = path.join(r.tmp, 'next')
  fs.mkdirSync(release)
  for (const folder of ['bin', 'src'])
    fs.cpSync(path.join(root, folder), path.join(release, folder), { recursive: true })
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(release, 'node_modules'))
  fs.writeFileSync(path.join(release, 'package.json'), JSON.stringify({ type: 'module', version: '999.0.0' }))
  const old = endpoint()
  const clients = await Promise.all(Array.from({ length: 5 }, () => attachRuntime()))
  const pid = owner(old.dir)
  const next = path.join(r.tmp, 'new-link')
  fs.symlinkSync(release, next)
  fs.renameSync(next, current)
  const newer = (await import(pathToFileURL(path.join(current, 'src/runtime/rpc/endpoint.ts')).href)).endpoint()
  assert.notEqual(old.socket, newer.socket)
  const run = (...args: string[]) =>
    promisify(execFile)(process.execPath, [path.join(current, 'bin/fleet.ts'), ...args, '--json'], {
      env: r.env,
      cwd: r.cwd,
    })
  await run('send', 'api', '--message', 'after update')
  assert.notEqual(owner(newer.dir), pid)
  for (const client of clients) {
    assert.equal(client.destroyed, false)
    assert.equal(r.call('inbox')[0].body, 'after update')
    assert.equal(owner(old.dir), pid)
    client.end()
  }
  const db = new DatabaseSync(databaseFile())
  try {
    db.exec('PRAGMA user_version=999')
    assert.match(r.fail('send', 'api', '--message', 'incompatible').message, /Unknown Fleet database version/)
    assert.equal(db.prepare('SELECT count(*) n FROM messages').get()?.n, 1)
  } finally {
    db.close()
    process.kill(pid, 'SIGTERM')
    process.kill(owner(newer.dir), 'SIGTERM')
  }
})

test('abandoned requests waiting for admission never mutate the Run', async (t) => {
  const r = repo(t)
  r.init()
  const lease = await attachRuntime()
  const ws = workspace(r.cwd)
  const { dir, socket } = endpoint()
  const release = acquire(r.runDir(), 'writing')!
  try {
    const peer = createConnection(socket)
    await once(peer, 'connect')
    peer.write(
      JSON.stringify({
        id: 'abandoned',
        request: { method: 'send', workspace: ws, run: 'demo', name: 'api', args: { message: 'gone' } },
      }) + '\n',
    )
    await delay(100)
    peer.destroy()
    await delay(120)
  } finally {
    release()
  }
  await delay(120)
  assert.deepEqual(r.call('inbox'), [])
  lease.end()
  process.kill(owner(dir), 'SIGTERM')
})

// Use the socket directly for payloads that the client types reject.
async function rawRequest(request: object) {
  const peer = createConnection(endpoint().socket)
  peer.setEncoding('utf8')
  peer.write(JSON.stringify({ id: 'test', request }) + '\n')
  let reply = ''
  for await (const chunk of peer) reply += chunk
  return JSON.parse(reply)
}

test('dashboard launches a ready worker with its native environment and an atomic instruction', async (t) => {
  const r = repo(t)
  r.stub(
    'codex',
    `console.log(JSON.stringify({type:'thread.started',thread_id:'${sid}'}));console.log(JSON.stringify({type:'turn.completed'}))`,
  )
  r.init({ tasks: [task('api', { tool: 'codex' })] })
  const old = process.env.PATH
  process.env.PATH = r.env.PATH
  try {
    const { runClient } = await import('../src/runtime/rpc/run.ts')
    const ws = workspace(r.cwd)
    const client = runClient(ws)
    const dir = r.runDir()
    const initial = await client.snapshot(dir)
    assert.equal(await client.snapshot(dir), initial)
    const before = read(dir)
    const malformed = await rawRequest({
      method: 'dispatch',
      workspace: ws,
      run: 'demo',
      name: 'api',
      args: {
        dir,
        pid: process.pid,
        dispatchId: 'invalid',
        timeout: 15,
        message: 'Do not send',
        assignment: { ...initial.tasks[0], attempts: [null] },
      },
    })
    assert.equal(malformed.error, 'Invalid worker instruction')
    assert.deepEqual(read(dir), before)
    const { entered, release } = pauseCheckout(r)
    const launch = client.send(dir, { task: 'api' }, 'Implement', initial.tasks[0], 15, [])
    try {
      await Promise.race([until(() => fs.existsSync(entered), 'worktree checkout', Boolean, 10000), launch])
      assert.equal(fs.existsSync(entered), true)
      assert.deepEqual((await callRuntime({ method: 'inbox', workspace: ws, run: 'demo', args: {} })).value, [])
      assert.equal(fs.existsSync(path.join(r.runDir(), 'writing')), true)
    } finally {
      fs.writeFileSync(release, '')
    }
    assert.equal(await launch, 'dispatching')
    await assert.rejects(
      client.send(dir, { task: 'api' }, 'duplicate', initial.tasks[0], 15, []),
      /Dispatch needs|assignment changed|Task .*ready/,
    )

    const done = await until(
      () => r.history().tasks[0],
      'worker started',
      (task) => task.attempts.length && task.state !== 'running',
      25000,
    )
    assert.equal(done.attempts.length, 1)
    const after = await client.snapshot(dir)
    assert.equal(after.mail.filter((m) => m.body === 'Implement').length, 1)
    assert.ok(!after.mail.some((m) => m.body === 'duplicate'))
    assert.equal(after.mail[0].turn, done.attempts[0].id)
  } finally {
    process.env.PATH = old
  }
})

test('a first Run draft stays in the selected folder when Git is initialized in an open dashboard', async (t) => {
  const r = repo(t)
  const { runClient } = await import('../src/runtime/rpc/run.ts')
  const folder = path.join(r.tmp, 'empty')
  fs.mkdirSync(folder)
  const original = workspace(folder)
  const draft = runClient(original)
  const agent = { tool: 'codex' as const, vendor: 'openai', provider: 'openai' }
  r.git(folder, 'init', '-q')
  await assert.rejects(draft.create('Hello', agent, { permissions: 'auto' }), /Workspace changed/)
  const checkout = workspace(folder)
  assert.equal(fs.existsSync(original.home), false)
  assert.equal(fs.existsSync(checkout.home), false)
  assert.equal(fs.existsSync(databaseFile()), false)

  const client = runClient(checkout)
  const dir = await client.create('Hello', agent, { permissions: 'auto' })
  assert.equal(path.dirname(dir), checkout.home)
  assert.equal((await client.snapshot(dir)).leader?.goal, 'Hello')
  assert.equal((await client.list()).length, 1)
})

function pauseCheckout(r: ReturnType<typeof repo>) {
  const entered = path.join(r.tmp, 'entered')
  const release = path.join(r.tmp, 'release')
  fs.writeFileSync(
    path.join(r.cwd, '.git/hooks/post-checkout'),
    `#!/bin/sh
touch "${entered}"
for i in 1 2 3 4 5 6 7 8 9 10; do
  test -f "${release}" && exit 0
  sleep 1
done
exit 1
`,
    { mode: 0o755 },
  )

  return { entered, release }
}

for (const lost of ['dashboard', 'host']) {
  test('losing the ' + lost + ' during worker checkout preserves the assignment', async (t) => {
    const r = repo(t)
    r.stub(
      'codex',
      `console.log(JSON.stringify({type:'thread.started',thread_id:'${sid}'}));console.log(JSON.stringify({type:'turn.completed'}))`,
    )
    r.init({ tasks: [task('api', { tool: 'codex' })] })
    const ws = workspace(r.cwd)
    const dir = r.runDir()
    if (lost === 'host')
      edit(dir, (s) => {
        s.leader = {
          id: 'leader',
          state: 'idle',
          goal: 'Handle failed starts',
          timeout: 15,
          attempts: [],
          agent: { tool: 'codex', vendor: 'openai', provider: 'openai', binary: path.join(r.bin, 'codex') },
        }
      })
    const { entered, release } = pauseCheckout(r)
    const host = fork(new URL('../src/runtime/orchestration/worker-host.ts', import.meta.url), [], {
      cwd: r.cwd,
      env: r.env,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    })
    const exited = once(host, 'exit')
    host.send({
      dir,
      name: 'api',
      workspace: ws,
      assignment: r.history().tasks[0],
      timeout: 15,
      message: 'Once',
      images: [],
    })
    try {
      await until(() => fs.existsSync(entered), 'checkout', Boolean, 10000)
      if (lost === 'dashboard') host.disconnect()
      else {
        host.kill('SIGKILL')
        await exited
      }
    } finally {
      fs.writeFileSync(release, '')
    }
    await exited
    const state = await until(
      () => r.history(),
      'settled dispatch',
      (s) => s.tasks[0].state !== 'pending',
    )
    const worker = state.tasks[0]
    assert.equal(state.mail.filter((m: { body: string }) => m.body === 'Once').length, 1)
    assert.ok(fs.existsSync(worker.worktree))
    assert.equal(worker.attempts.length, lost === 'host' ? 0 : 1)
    if (lost === 'host') {
      assert.equal(worker.state, 'dispatch_failed')
      const settled = await until(
        () => read(dir),
        'failure delivered to leader',
        (s) => managedLeader(s).attempts.length === 1 && managedLeader(s).state === 'idle',
      )
      assert.equal(settled.mail?.find((m) => m.kind === 'dispatch_failed')?.turn, managedLeader(settled).attempts[0].id)
    }
  })
}

test('runtime coalesces concurrent wakes, releases the host and accepts the next turn', async (t) => {
  const r = repo(t)
  r.stub(
    'codex',
    `
    const fs=require('fs')
    fs.appendFileSync('owners',JSON.stringify([process.ppid,process.env.FLEET_ROLE,process.env.FLEET_TEST_LAUNCH])+'\\n')
    console.log(JSON.stringify({type:'thread.started',thread_id:'${sid}'}))
    console.log(JSON.stringify({type:'turn.completed'}))
  `,
  )
  const { runClient } = await import('../src/runtime/rpc/run.ts')
  const client = runClient(workspace(r.cwd))
  const dir = await client.create(
    'First',
    { tool: 'codex', vendor: 'openai', provider: 'openai', binary: path.join(r.bin, 'codex') },
    { permissions: 'auto', timeout: 20 },
  )
  const wake = (value: string) =>
    callRuntime({
      method: 'job',
      dir,
      job: { kind: 'wake' },
      env: { ...r.env, FLEET_TEST_LAUNCH: value, FLEET_ROLE: 'stale' },
    })
  const start = await Promise.all(Array.from({ length: 8 }, () => wake('first-shell')))
  const pids = new Set(start.map(({ value }) => (value as { pid?: number }).pid).filter(Boolean))
  assert.equal(pids.size, 1)
  const complete = async (count: number) =>
    until(
      () => readManaged(dir).leader,
      'leader settled',
      (leader) => leader.state === 'idle' && leader.attempts.length === count,
    )
  const initial = await complete(1)
  const previous = initial.attempts[0]
  const owner = previous.owner
  assert.ok(owner && pids.has(owner))
  await until(() => {
    try {
      process.kill(owner, 0)
      return false
    } catch {
      return true
    }
  }, 'previous host exited')
  assert.deepEqual((await wake('empty')).value, { skipped: true })
  await client.send(dir, { task: 'leader' }, 'Again', undefined, 20, [])
  await wake('second-shell')
  const final = await complete(2)
  const owners = fs
    .readFileSync(path.join(r.cwd, 'owners'), 'utf8')
    .trim()
    .split('\n')
    .map((s) => JSON.parse(s))
  assert.deepEqual(owners, [
    [previous.owner, 'leader', 'first-shell'],
    [final.attempts[1].owner, 'leader', 'second-shell'],
  ])
  assert.doesNotMatch(JSON.stringify(read(dir)), /FLEET_TEST_LAUNCH|first-shell|second-shell/)
  await assert.rejects(
    callRuntime({ method: 'job', dir, job: { kind: 'resume', name: 'leader', attempt: previous.id }, env: r.env }),
    /Attempt changed/,
  )
  await assert.rejects(
    callRuntime({ method: 'finishLeader', dir, pid: process.pid, attempt: { id: previous.id, state: 'passed' } }),
    /Leader changed/,
  )
  assert.equal(readManaged(dir).leader.attempts.length, 2)
})

test('malformed completion reports leave the reservation and Run untouched', async (t) => {
  const r = repo(t)
  r.init()
  const dir = r.runDir()
  const pid = process.pid
  edit(dir, (s) => {
    const worker = s.tasks[0]
    worker.state = 'running'
    worker.attempts.push({ id: 'work', state: 'running', owner: pid })
    s.leader = {
      id: 'leader',
      agent: worker.agent,
      goal: 'coordinate',
      state: 'running',
      attempts: [
        {
          id: 'turn',
          state: 'running',
          owner: pid,
          live: 'original',
          requested: 'pinned',
          session: 'pinned',
          resuming: true,
        },
      ],
    }
  })
  const before = read(dir)
  const lease = await attachRuntime()
  t.after(() => {
    lease.destroy()
  })
  const report = (request: object) => rawRequest({ dir, pid, ...request })
  for (const result of [
    null,
    { state: 'modified' },
    { state: 'passed', code: '0' },
    { state: 'failed', error: {} },
    { state: 'dispatch_failed' },
  ]) {
    const reply = await report({ method: 'finishWorker', name: 'api', attempt: 'work', result })
    assert.equal(reply.error, 'Invalid worker outcome')
  }
  const attempt = { id: 'turn', live: 'original', state: 'passed', session: 'pinned', evidence: 'confirmed' }
  for (const fields of [{ session: 'other' }, { evidence: 'mismatch' }]) {
    const reply = await report({ method: 'finishLeader', attempt: { ...attempt, ...fields } })
    assert.equal(reply.error, 'Leader session changed')
  }
  for (const fields of [
    { state: 'running' },
    { tokens: -1 },
    { success: 'yes' },
    { session: [] },
    { evidence: 'invalid' },
    { answer: {} },
    { failure: 'other' },
  ]) {
    const reply = await report({ method: 'finishLeader', attempt: { ...attempt, ...fields } })
    assert.equal(reply.error, 'Invalid leader outcome')
  }
  assert.deepEqual(read(dir), before)
  const valid = {
    method: 'finishLeader',
    attempt: { ...attempt, answer: 'saved once', owner: pid + 1, log: 'untrusted', agent: { tool: 'fake' } },
  }
  assert.equal((await report(valid)).result.value, true)
  assert.equal((await report(valid)).result.value, false)
  const state = readManaged(dir)
  const saved = state.leader.attempts[0]
  assert.equal(saved.owner, pid)
  assert.equal(saved.log, undefined)
  assert.equal(saved.agent, undefined)
  assert.deepEqual(
    state.mail.map((m) => m.body),
    ['saved once'],
  )
})

test('runtime rejects stale worker completion without changing the assignment', async (t) => {
  const r = repo(t)
  r.init()
  const dir = r.runDir()
  edit(dir, (s) => {
    s.tasks[0].state = 'running'
    s.tasks[0].attempts.push({ id: 'new', owner: process.pid, state: 'running' })
  })
  const request = {
    method: 'finishWorker' as const,
    dir,
    name: 'api',
    attempt: 'new',
    pid: process.pid,
    result: { state: 'passed' as const },
  }
  await assert.rejects(callRuntime({ ...request, attempt: 'old' }), /Attempt changed/)
  await assert.rejects(callRuntime({ ...request, pid: process.ppid }), /Worker changed/)
  const state = read(dir)
  assert.equal(state.tasks[0].state, 'running')
  assert.equal(state.mail.length, 0)
})

test('runtime protects a PR monitor from duplicate claims and stale release', async (t) => {
  const r = repo(t)
  r.init()
  const dir = r.runDir()
  edit(dir, (s) => {
    s.autoPublish = 'merge'
    s.pr = pullRequest()
    s.follow = followPR(s.pr)
  })
  const host = { method: 'prMonitor' as const, dir, pid: process.pid }
  const claim = () => callRuntime({ ...host, action: { op: 'claim', retry: false } })
  assert.equal(unwatched(read(dir)), true)
  await claim()
  assert.equal(unwatched(read(dir)), false)
  await assert.rejects(claim(), /already running/)
  await callRuntime({ ...host, action: { op: 'release', startedAt: 'previous', error: 'old failure' } })
  assert.equal(read(dir).follow?.pid, process.pid)
  assert.equal(read(dir).follow?.phase, 'review')
  await callRuntime({ ...host, action: { op: 'pause' } })
  assert.equal(read(dir).follow?.pid, undefined)
  assert.equal(read(dir).follow?.phase, 'paused')
  assert.equal(unwatched(read(dir)), false)
  await assert.rejects(claim(), /stopped/)
})

test('dashboard visits and read positions survive concurrent windows without acknowledging agent mail', async (t) => {
  const r = repo(t)
  r.init()
  const ws = workspace(r.cwd)
  const dir = r.runDir()
  const { runClient } = await import('../src/runtime/rpc/run.ts')
  const { unreadMail } = await import('../src/tui/thread.ts')
  const { watched } = await import('../src/store/presence.ts')
  const a = runClient(ws)
  const b = runClient(ws)
  const [older, latest, other, privateMail, decision] = edit(dir, (s) => [
    post(s, 'api', 'user', 'first'),
    post(s, 'api', 'user', 'second'),
    post(s, 'leader', 'user', 'third'),
    post(s, 'api', 'leader', 'question', undefined, 'question'),
    post(s, 'api', 'user', 'approval', undefined, 'decision_gate'),
  ])
  const initial = await a.snapshot(dir)
  const before = read(dir)
  const unread = () => unreadMail(initial.mail!, a.positions(dir))
  assert.deepEqual(
    [...unread()],
    [
      ['api', latest.id],
      ['leader', other.id],
    ],
  )
  const first = await a.watch(dir)
  const second = await b.watch(dir)
  assert.equal(second.since, undefined)
  await first.leave()
  await first.leave()
  assert.equal(watched(dir), true)
  await Promise.all([a.markRead(dir, 'api', latest.id), b.markRead(dir, 'leader', other.id)])
  await b.markRead(dir, 'api', older.id)
  for (const wrong of [other, privateMail, decision])
    await assert.rejects(a.markRead(dir, 'api', wrong.id), /Not a user message/)
  assert.equal(await a.snapshot(dir), initial)
  assert.equal(unread().size, 0)
  assert.deepEqual(read(dir), before)
  await second.leave()
  assert.equal(watched(dir), false)
  const reopened = runClient(ws)
  const visit = await reopened.watch(dir)
  assert.ok(visit.since)
  await reopened.snapshot(dir)
  assert.deepEqual(reopened.positions(dir), a.positions(dir))
  await visit.leave()
  assert.deepEqual(
    fs.readdirSync(dir).filter((file) => /^(read\.json|seen|viewer\.)/.test(file)),
    [],
  )
})

test('a lost dashboard connection releases notification suppression even without a watch reply', async (t) => {
  const r = repo(t)
  r.init()
  const ws = workspace(r.cwd)
  const dir = r.runDir()
  const { runClient } = await import('../src/runtime/rpc/run.ts')
  const { watched } = await import('../src/store/presence.ts')
  const client = runClient(ws)
  const db = new DatabaseSync(databaseFile())
  try {
    const state = await client.snapshot(dir)
    assert.equal(db.prepare('SELECT count(*) n FROM run_visits').get()?.n, 0)
    const connection = createConnection(endpoint().socket)
    t.after(() => connection.destroy())
    await once(connection, 'connect')
    connection.pause()
    connection.write(
      JSON.stringify({ id: 'lost', request: { method: 'watch', workspace: ws, run: 'demo', args: { dir } } }) + '\n',
    )
    await until(() => watched(dir), 'registered visit')
    connection.destroy()
    await until(() => !watched(dir), 'lost visit released')
    const visit = await client.watch(dir)
    assert.equal(await client.snapshot(dir), state)
    process.kill(owner(endpoint().dir), 'SIGKILL')
    await until(() => !visit.connected && !watched(dir), 'dead runtime no longer suppresses notifications')
    const next = await client.watch(dir)
    assert.equal(watched(dir), true)
    assert.equal(db.prepare('SELECT count(*) AS n FROM run_viewers').get()?.n, 1)
    await next.leave()
    assert.equal(watched(dir), false)
  } finally {
    db.close()
  }
})

test('dashboard refreshes log activity even when the conversation revision is unchanged', async (t) => {
  const r = repo(t)
  r.init()
  const dir = r.runDir()
  const log = path.join(r.tmp, 'activity.log')
  const line = (n: number) =>
    JSON.stringify({ type: 'turn.completed', usage: { input_tokens: n, output_tokens: 0 } }) + '\n'
  fs.writeFileSync(log, line(5))
  edit(dir, (s) => {
    const worker = s.tasks.find((t) => t.id === 'api')!
    worker.agent = { ...worker.agent, tool: 'codex' }
    worker.state = 'running'
    worker.attempts.push({
      id: 'attempt',
      agent: worker.agent,
      state: 'running',
      log,
      pid: process.pid,
    })
  })
  const { runClient, rowDetail } = await import('../src/runtime/rpc/run.ts')
  const client = runClient(workspace(r.cwd))
  const first = await client.screen(dir)
  fs.appendFileSync(log, line(7))
  const second = await client.screen(dir)
  assert.equal(second.state, first.state)
  const stats = (frame: typeof first) => rowDetail(frame.next.tasks.find((r) => r.task === 'api')!)?.current.stats
  assert.notDeepEqual(stats(first), stats(second))
  const observe = async () =>
    (
      await callRuntime({
        method: 'inspect',
        workspace: workspace(r.cwd),
        args: { op: 'observe', selected: client.runId(dir) },
      })
    ).value as Awaited<ReturnType<typeof import('../src/runtime/rpc/methods/runs/observe.ts').observe>>
  const item = { id: 'tool', type: 'command_execution', command: 'echo private-argument' }
  fs.appendFileSync(log, JSON.stringify({ type: 'item.started', item }) + '\n')
  assert.deepEqual((await observe()).current?.participants[0].recent, ['started'])
  fs.appendFileSync(
    log,
    JSON.stringify({ type: 'item.completed', item: { ...item, exit_code: 1, aggregated_output: 'private-output' } }) +
      '\n',
  )
  const snapshot = await observe()
  assert.deepEqual(snapshot.current?.participants[0].recent, ['exit 1'])
  assert.doesNotMatch(JSON.stringify(snapshot), /private-argument|private-output|activity.log/)
  edit(dir, (s) => post(s, 'api', 'user', 'new activity'))
  assert.equal((await client.screen(dir)).state.mail.at(-1)?.body, 'new activity')
})

test('CLI commands work with local SQLite access disabled in the client process', (t) => {
  const r = repo(t)
  guardClient(r)
  r.init()
  r.call('claim', 'api')
  assert.equal(r.call('history').tasks[0].state, 'claimed')
  assert.equal(r.call('status', 'api').tasks[0].state, 'claimed')
  assert.equal(r.call('list')[0].run, 'demo')
  r.stub('claude', 'process.exit(0)')
  const report = r.call('doctor', '--agent', 'claude')
  assert.equal(report.local, 'ok')
  assert.equal(report.workspaceUpgrade.roots[0].root, fs.realpathSync(r.cwd))
  assert.match(r.fail('gate').message, /Integrate every task/)
})

test('a foreground client lost while loading a command cannot change settings', async (t) => {
  const r = repo(t)
  const hook = path.join(r.tmp, 'disconnect.cjs')
  fs.writeFileSync(
    hook,
    `
    require('node:module').registerHooks({
      load(url, context, next) {
        if (url.endsWith('/notification-settings.ts')) {
          require('node:fs').writeFileSync('disconnected', '')
          process.disconnect()
        }
        return next(url, context)
      }
    })
  `,
  )
  const host = fork(new URL('../src/runtime/jobs/host.ts', import.meta.url), [], {
    cwd: r.cwd,
    env: r.env,
    execArgv: ['--require', hook],
  })
  const exited = once(host, 'exit')
  host.send({ operation: { op: 'notify', dir: '', args: { words: ['events', 'decision'] } } })
  await exited
  assert.ok(fs.existsSync(path.join(r.cwd, 'disconnected')))
  assert.equal(settings().notify, undefined)
})

test('foreground checkout rejects a stale turn and survives disconnect after admission', async (t) => {
  const r = repo(t)
  r.init()
  const dir = r.runDir()
  const env = { ...r.env, FLEET_ROLE: 'leader', FLEET_RUN: runId(dir), FLEET_TURN: 'stale' }
  await assert.rejects(
    promisify(execFile)(process.execPath, [cli, 'claim', 'api'], { cwd: r.cwd, env }),
    /Stale sender/,
  )
  assert.equal(read(dir).tasks[0].state, 'pending')
  const { entered, release } = pauseCheckout(r)
  const child = spawn(process.execPath, [cli, 'claim', 'api'], { cwd: r.cwd, env: r.env, stdio: 'ignore' })
  await until(() => fs.existsSync(entered), 'checkout started')
  const exited = once(child, 'exit')
  child.kill('SIGKILL')
  await exited
  fs.writeFileSync(release, '')
  await until(() => read(dir).tasks[0].state === 'claimed', 'checkout recorded after client exit')
  assert.ok(fs.existsSync(read(dir).tasks[0].worktree!))
})

test('a second dashboard cannot silently reuse a changed permission choice', async (t) => {
  const r = repo(t)
  const { update, chatPermissions } = await import('../src/store/settings.ts')
  const { runClient } = await import('../src/runtime/rpc/run.ts')
  const client = runClient(workspace(r.cwd))
  update((s) => {
    s.chatPermissions = 'auto'
  })
  const { permissions } = await client.catalog()
  assert.equal(permissions, 'auto')
  update((s) => {
    s.chatPermissions = 'ask'
  })
  await assert.rejects(
    callRuntime({
      method: 'create',
      workspace: workspace(r.cwd),
      args: { ...createArgs, permissions, defaultPermissions: true },
    }),
    /Permissions changed/,
  )
  assert.equal(chatPermissions(), 'ask')
  assert.deepEqual(await client.list(), [])
})

test('an expired leader cannot inspect, stop or recover a later turn', (t) => {
  const r = repo(t)
  r.init()
  const dir = r.runDir()
  const log = path.join(dir, 'current.log')
  edit(dir, (s) => {
    s.leader = {
      id: 'leader',
      goal: 'still running',
      state: 'running',
      agent: s.tasks[0].agent,
      attempts: [{ id: 'current', owner: process.pid, state: 'running', log }],
    }
  })
  Object.assign(r.env, { FLEET_ROLE: 'leader', FLEET_RUN: runId(dir), FLEET_TURN: 'expired' })
  for (const args of [['stop', 'leader'], ['recover', 'leader'], ['history']])
    assert.match(r.fail(...args).message, /Stale sender/)
  assert.equal(fs.existsSync(log + '.stop'), false)
  assert.ok(!readManaged(dir).leader.userStopped)
  r.env.FLEET_ROLE = 'api'
  assert.match(r.fail('status').message, /Stale sender/)
  assert.match(r.fail('diff', 'api').message, /Stale sender/)
  r.env.FLEET_ROLE = 'leader'
  r.env.FLEET_TURN = 'current'
  assert.equal(r.call('history').leader.state, 'running')
  r.call('stop', 'leader')
  assert.ok(fs.existsSync(log + '.stop'))
  assert.equal(readManaged(dir).leader.userStopped, true)
})

test('the runtime wakes a saved first message even when the dashboard never receives its reply', async (t) => {
  const r = repo(t)
  r.stub(
    'codex',
    `
  require('fs').appendFileSync('invocations','start\\n')
  console.log(JSON.stringify({type:'thread.started',thread_id:'${sid}'}))
  console.log(JSON.stringify({type:'turn.completed'}))
  `,
  )
  const ws = workspace(r.cwd)
  const { openRuntime } = await import('../src/runtime/rpc/client.ts')
  const peer = await openRuntime()
  const request = {
    method: 'create',
    workspace: ws,
    wakeEnv: r.env,
    args: {
      permissions: 'auto',
      message: 'start once',
      timeout: 20,
      agent: { tool: 'codex', vendor: 'openai', provider: 'openai', binary: path.join(r.bin, 'codex') },
    },
  }
  peer.on('error', () => {})
  peer.end(JSON.stringify({ id: 'first', request }) + '\n', () => peer.destroy())
  const dir = await until(() => savedRuns(ws).list[0], 'new Run')
  const leader = await until(
    () => readManaged(r.runDir(dir)).leader,
    'wake after disconnect',
    (leader) => ['idle', 'blocked'].includes(leader.state),
    15000,
  )
  assert.equal(leader.state, 'idle', leader.error)
  assert.equal(fs.readFileSync(path.join(r.cwd, 'invocations'), 'utf8'), 'start\n')
})

test('an open dashboard never sends a draft or a wake to a replacement Run with the same name', async (t) => {
  const r = repo(t)
  const ws = workspace(r.cwd)
  const dir = path.join(ws.home, generateId('run'))
  const { runClient } = await import('../src/runtime/rpc/run.ts')
  const { save } = await import('../src/store/store.ts')
  const { emptyRun } = await import('./helpers.ts')
  fs.mkdirSync(ws.home, { recursive: true })
  save(dir, emptyRun(ws.root, 'demo'))
  edit(dir, (s) => {
    s.leader = {
      id: 'leader',
      goal: 'original',
      state: 'idle',
      agent: { tool: 'codex', vendor: 'openai', provider: 'openai' },
      attempts: [],
    }
  })
  const old = runClient(ws)
  const { state, next } = await old.screen(dir)
  const row = next.tasks.find((t) => t.task === 'leader')!
  const original = old.runId(dir)
  assert.ok(original)
  fs.renameSync(ws.home, ws.home + '.old')
  fs.mkdirSync(ws.home)
  assert.ok(state.leader)
  const replacement = path.join(ws.home, generateId('run'))
  const { transaction } = await import('../src/store/db/orchestration-connection.ts')
  transaction((db) => db.prepare('DELETE FROM runs WHERE id=?').run(original))
  save(replacement, { ...state, leader: { ...state.leader, goal: 'different' } })
  await assert.rejects(
    old.send(dir, row, 'wrong recipient', undefined, 20, []),
    /Unknown fleet|Unknown Run|Unknown or replaced Run/,
  )
  await assert.rejects(old.rename(dir, 'wrong title'), /Unknown fleet|Unknown Run|Unknown or replaced Run/)
  await assert.rejects(old.snapshot(dir), /Unknown fleet|Unknown Run|Unknown or replaced Run/)
  await assert.rejects(old.screen(dir), /Unknown fleet|Unknown Run|Unknown or replaced Run/)
  await assert.rejects(
    callRuntime({ method: 'job', dir, job: { kind: 'wake' }, env: r.env, runId: original }),
    /Unknown fleet|Unknown Run|Unknown or replaced Run/,
  )
  const fresh = runClient(ws)
  const current = await fresh.screen(replacement)
  assert.notEqual(fresh.runId(replacement), original)
  assert.equal(managedLeader(current.state).goal, 'different')
  assert.equal(current.state.mail.length, 0)
})

test('independent shells survive Runtime retirement during agent maintenance without opening a Run', async (t) => {
  const { testFolder } = await import('./helpers.ts')
  const { independentTerminal } = await import('../src/runtime/rpc/client.ts')
  const { acquireAgentAccess } = await import('../src/runtime/agent-access.ts')
  const { cwd, env } = testFolder(t)
  const ws = workspace(cwd)
  env.SHELL = '/bin/sh'
  const call = (a: import('../src/runtime/terminal/protocol.ts').TerminalCall) => independentTerminal(ws, a, env)
  const unlock = acquireAgentAccess('exclusive')
  try {
    const requestId = crypto.randomUUID()
    await assert.rejects(
      callRuntime({
        method: 'shell',
        workspace: ws,
        role: 'leader',
        args: { op: 'create', requestId },
        wakeEnv: env,
      }),
      /Only a user/,
    )
    await assert.rejects(
      callRuntime({
        method: 'shell',
        workspace: ws,
        args: { op: 'create', requestId },
        wakeEnv: { ...env, FLEET_ROLE: 'worker' },
      }),
      /user environment/,
    )
    assert.deepEqual(await call({ op: 'list' }), { status: 'list', items: [] })
    const [a, b] = await Promise.all([
      call({ op: 'create', requestId }),
      call({ op: 'create', requestId: crypto.randomUUID() }),
    ])
    assert.equal(a.status, 'ready')
    assert.equal(b.status, 'ready')
    assert.equal(a.daemonEpoch, b.daemonEpoch)
    const targets = [a, b].map(({ terminalId, daemonEpoch }) => ({ terminalId, daemonEpoch }))
    try {
      const views = await Promise.all(targets.map((target) => call({ ...target, op: 'attach' })))
      for (const view of views) {
        assert.equal(view.status, 'attached')
        const { controllerId, generation, terminalId, daemonEpoch } = view
        await call({ op: 'detach', controllerId, generation, terminalId, daemonEpoch })
      }
      const { dir, socket } = endpoint()
      const original = owner(dir)
      const status = async () =>
        (await callRuntime({ method: 'runtimeStatus', workspace: ws, args: {} })).value as {
          instance: string
          busy: boolean
        }
      const before = await status()
      assert.equal(before.busy, false)
      const retired = await callRuntime({ method: 'restartIdle', workspace: ws, args: { instance: before.instance } })
      assert.equal((retired.value as { retiring: boolean }).retiring, true)
      await until(() => !fs.existsSync(socket), 'retirement')
      const list = await call({ op: 'list' })
      assert.equal(list.status, 'list')
      assert.deepEqual(list.items.map((x) => x.pid).sort(), [a.pid, b.pid].sort())
      assert.notEqual(owner(dir), original)
      for (const target of targets) assert.equal((await call({ ...target, op: 'attach' })).status, 'attached')
      assert.ok(!fs.existsSync(databaseFile()))
      assert.deepEqual((await callRuntime({ method: 'conversation', workspace: ws, args: { op: 'list' } })).value, {
        conversations: [],
        held: [],
      })
      await assert.rejects(
        callRuntime({
          method: 'conversation',
          workspace: ws,
          args: { op: 'resume', conversation: 'missing', storage: 'other' },
        }),
        /Agent maintenance/,
      )
    } finally {
      for (const target of targets) await call({ ...target, op: 'stop' })
    }
  } finally {
    unlock()
  }
})

test('maintenance blocks daemon election and retirement drains an admitted shell create', async (t) => {
  const { testFolder } = await import('./helpers.ts')
  const { independentTerminal } = await import('../src/runtime/rpc/client.ts')
  const { terminalDirectory, discover } = await import('../src/runtime/terminal/endpoint.ts')
  const { cwd, env } = testFolder(t)
  const ws = workspace(cwd)
  env.SHELL = '/bin/sh'
  const dir = terminalDirectory()
  const release = acquire(dir, 'election')!
  const { socket } = endpoint()
  const status = async () =>
    (await callRuntime({ method: 'runtimeStatus', workspace: ws, args: {} })).value as {
      instance: string
      busy: boolean
    }
  // Load the handler before racing admission. Shutdown during a cold import
  // is covered separately and may reject the request before election.
  await independentTerminal(ws, { op: 'list' }, env)
  const { instance } = await status()
  const requestId = crypto.randomUUID()
  const started = independentTerminal(ws, { op: 'create', requestId }, env).catch((e) => e)
  try {
    for (let i = 0; i < 100 && !(await status()).busy; i++) await delay(10)
    const result = await callRuntime({ method: 'restartIdle', workspace: ws, args: { instance } })
    assert.deepEqual(result.value, { instance, busy: true, retiring: false })
    assert.equal(discover(dir), undefined)
    process.kill(owner(endpoint().dir), 'SIGTERM')
    await until(() => !fs.existsSync(socket), 'Runtime stopped listening')
  } finally {
    release()
  }
  await started
  const receipt = await independentTerminal(ws, { op: 'lookup', requestId }, env)
  assert.equal(receipt.status, 'ready')
  await independentTerminal(ws, { op: 'stop', terminalId: receipt.terminalId, daemonEpoch: receipt.daemonEpoch }, env)
})

test('passive Device previews never start Runtime, acquire agent access or postpone retirement', async (t) => {
  const r = repo(t)
  const { previewConversation, previewRuns } = await import('../src/runtime/rpc/client.ts')
  const { scope } = await import('../src/devices/scope.ts')
  const { deviceRegistry } = await import('../src/devices/registry.ts')
  const { conversations } = await import('../src/store/db/conversations.ts')
  const ws = workspace(r.cwd)
  const repoGrants = deviceRegistry(ws)
  const origin = 'https://example.test'
  const { grant } = repoGrants.issue(
    { origin, page: origin, host: repoGrants.initialize(), workspace: scope(ws, origin) },
    ['read'],
  )
  const store = conversations(ws, 'owner')
  const { conversation, input } = store.send({ request: 'local', body: 'Local draft' })
  const peek = () => previewConversation(ws, grant, conversation)
  const runs = () =>
    previewRuns(ws, { op: 'observe', approval: { device: grant.id, origin, revision: grant.revision } })
  const { socket } = endpoint()
  await assert.rejects(peek())
  await assert.rejects(runs())
  assert.ok(!fs.existsSync(socket))
  const url = new URL('../src/runtime/runtime.ts', import.meta.url).href
  const runtime = spawn(
    process.execPath,
    ['--input-type=module', '-e', `import {serve} from ${JSON.stringify(url)};await serve(1000)`],
    { env: r.env, cwd: r.cwd, stdio: 'ignore' },
  )
  t.after(() => {
    if (runtime.exitCode === null) runtime.kill()
  })
  await until(() => fs.existsSync(socket), 'private socket')
  const { acquireAgentAccess } = await import('../src/runtime/agent-access.ts')
  const release = acquireAgentAccess('exclusive')
  try {
    // Let a passive request straddle the idle deadline, between accept and classification.
    const pending = createConnection(socket)
    t.after(() => pending.destroy())
    await once(pending, 'connect')
    const request = {
      method: 'conversation',
      workspace: ws,
      args: { op: 'device', grant, action: { op: 'preview', conversation } },
    }
    pending.write(JSON.stringify({ id: 'late', request }))
    const first = (await peek()) as { instance: string; snapshot: { last: string; state: string } }
    assert.equal(first.snapshot.last, input)
    assert.equal(first.snapshot.state, 'queued')
    assert.deepEqual(((await runs()).value as { runs: unknown[] }).runs, [])
    const deadline = performance.now() + 1100
    while (performance.now() < deadline) {
      await delay(60)
      await Promise.all([peek(), runs()])
    }
    // Once the last pending request proves passive, retire before serving it.
    pending.write('\n')
    for await (const _ of pending) assert.fail('late preview renewed the idle interval')
    await until(() => runtime.exitCode !== null, 'idle Runtime exit', Boolean, 2500)
    assert.equal(runtime.exitCode, 0)
    await assert.rejects(peek())
    await assert.rejects(runs())
    assert.ok(!fs.existsSync(socket))
    assert.equal(store.list()[0].state, 'queued')
  } finally {
    release()
  }
})

test('a native stream detaches during resize and reopens the exact reservation after Runtime retirement', {
  timeout: 20000,
}, async (t) => {
  const { testFolder } = await import('./helpers.ts')
  const { sessionChannel } = await import('../src/runtime/rpc/session.ts')
  const { cwd, env, stub } = testFolder(t)
  const ws = workspace(cwd)
  const { socket } = endpoint()
  stub(
    'codex',
    `
 const fs=require('fs')
 fs.appendFileSync('starts',process.pid+'\\n')
 process.stdout.write('running '+process.pid+'\\r\\n')
 process.stdin.setRawMode(true)
 process.stdin.on('data',chunk=>process.stdout.write(chunk))
 `,
  )
  const target = { cwd, name: 'codex' }
  const list = async () =>
    (await callRuntime({ method: 'paneList', root: cwd, dir: '', env })).value as { name: string; id: string }[]
  function connect(expected?: string) {
    const frames: string[] = []
    const stream = sessionChannel({ method: 'paneStream', target, env, expected, size: [80, 20, true] }, (event) => {
      assert.equal(event.controllerId, undefined)
      assert.equal(event.daemonEpoch, undefined)
      frames.push(event.closed ?? event.lines.join('\n'))
    })
    t.after(() => stream.detach())
    return { stream, frames }
  }
  const first = connect()
  await until(() => first.frames.some((row) => row.includes('running ')), 'native startup')
  const pid = fs.readFileSync(path.join(cwd, 'starts'), 'utf8').trim()
  const [item] = await list()
  assert.equal(fs.existsSync(databaseFile()), false)
  assert.equal(item.name, 'codex')
  for (const input of ['x', 'x', 'y']) first.stream.send(JSON.stringify({ input }))
  await until(() => first.frames.some((row) => row.includes('xxy')), 'ordered keys')
  first.stream.send(JSON.stringify({ size: [92, 17, true] }))
  first.stream.detach()
  await first.stream.done
  const status = async () =>
    (await callRuntime({ method: 'runtimeStatus', workspace: ws, args: {} })).value as {
      busy: boolean
      instance: string
    }
  for (let i = 0; i < 100 && (await status()).busy; i++) await delay(20)
  const previous = await status()
  assert.equal(previous.busy, false)
  const retired = await callRuntime({ method: 'restartIdle', workspace: ws, args: { instance: previous.instance } })
  assert.equal((retired.value as { retiring: boolean }).retiring, true)
  await until(() => !fs.existsSync(socket), 'Runtime exit')
  assert.deepEqual(await list(), [item])
  assert.notEqual((await status()).instance, previous.instance)
  const next = connect(item.id)
  await until(
    () => next.frames.some((row) => row.includes('running ' + pid) && row.includes('xxy')),
    'same native screen',
  )
  next.stream.send(JSON.stringify({ stop: true }))
  await next.stream.done
  assert.match(next.frames.at(-1)!, /native terminal closed/)
  assert.deepEqual(await list(), [])
  await assert.rejects(connect(item.id).stream.done, /already closed/)
  assert.equal(fs.readFileSync(path.join(cwd, 'starts'), 'utf8'), pid + '\n')
})
