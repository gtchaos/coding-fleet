import { once } from 'node:events'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import test from 'node:test'
import { testFolder } from './helpers.ts'
import { discover, terminalDirectory } from '../src/runtime/terminal/endpoint.ts'
import { terminal } from '../src/runtime/terminal/service.ts'
import type { Controller, Handle, TerminalCall } from '../src/runtime/terminal/protocol.ts'

function setup(t: test.TestContext) {
  const { tmp, cwd, env } = testFolder(t)
  const dir = terminalDirectory()
  const call = (a: TerminalCall) => terminal(cwd, a, { ...env, SHELL: '/bin/sh', FLEET_SECRET: 'forbidden' })
  const attach = async (target: Handle) => {
    const result = await call({ ...target, op: 'attach' })
    assert.equal(result.status, 'attached')
    const { controllerId, generation } = result
    return { ...target, controllerId, generation }
  }
  async function see(writer: Controller, text: string) {
    for (let i = 0; i < 150; i++) {
      const result = await call({ ...writer, op: 'read' })
      assert.equal(result.status, 'screen')
      if (result.lines.join('\n').includes(text)) return result
      await wait(30)
    }
    throw Error('Missing terminal output ' + text)
  }
  return { dir, call, attach, see, db: path.join(tmp, '.coding-fleet', 'orchestration.db') }
}

test('one detached daemon owns two independent shells without agents or a Run', async (t) => {
  const { dir, call, attach, see, db } = setup(t)
  assert.deepEqual(await call({ op: 'list' }), { status: 'list', items: [] })
  const requestId = randomUUID()
  assert.equal((await call({ op: 'lookup', requestId })).status, 'unknown')
  assert.equal(discover(dir), undefined)
  assert.throws(() => call({ op: 'create', requestId, command: 'surprise' } as TerminalCall), /Invalid terminal/)
  const [a, b, retry] = await Promise.all([
    call({ op: 'create', requestId }),
    call({ op: 'create', requestId: randomUUID() }),
    call({ op: 'create', requestId }),
  ])
  assert.equal(a.status, 'ready')
  assert.equal(b.status, 'ready')
  assert.deepEqual(a, retry)
  assert.deepEqual(await call({ op: 'lookup', requestId }), a)
  assert.notEqual(a.terminalId, b.terminalId)
  assert.notEqual(a.pid, b.pid)
  const owner = discover(dir)!
  assert.equal(a.daemonEpoch, owner.epoch)
  assert.equal(b.daemonEpoch, owner.epoch)
  const first = { terminalId: a.terminalId, daemonEpoch: a.daemonEpoch }
  const second = { terminalId: b.terminalId, daemonEpoch: b.daemonEpoch }
  try {
    const one = await attach(first)
    assert.equal((await call({ ...first, op: 'attach' })).status, 'busy')
    const two = await attach(second)
    const key = { ...two, op: 'input', sequence: 0, input: 'test -z "$FLEET_SECRET" && echo TOKEN-$$-clear\r' } as const
    assert.equal((await call(key)).status, 'accepted')
    assert.equal((await call(key)).status, 'accepted')
    await assert.rejects(async () => call({ ...key, input: 'other' }), /changed/)
    const view = await see(two, 'TOKEN-' + b.pid + '-clear')
    assert.equal(view.next, 1)
    assert.equal(
      (await call({ ...one, op: 'input', sequence: 0, input: 'yes noise | head -n 30000; echo FINISH-$$\r' })).status,
      'accepted',
    )
    await see(two, 'TOKEN-' + b.pid)
    const flooded = await see(one, 'FINISH-' + a.pid)
    assert.equal(flooded.lines.length, 26)
    assert.doesNotMatch(flooded.lines.join(''), /TOKEN-/)
    await call({ ...two, op: 'detach' })
    const next = await attach(second)
    assert.ok(next.generation > two.generation)
    await assert.rejects(async () => call({ ...two, op: 'resize', cols: 10, rows: 4 }), /Stale/)
    assert.equal((await call({ ...two, op: 'receipt', sequence: 0 })).status, 'accepted')
    const resized = await call({ ...next, op: 'resize', cols: 100, rows: 30 })
    assert.equal(resized.status, 'screen')
    assert.equal(resized.lines.length, 30)
    await assert.rejects(async () => call({ ...first, daemonEpoch: randomUUID(), op: 'stop' }), /lost/)
    await call({ ...first, op: 'stop' })
    for (let i = 0; i < 100; i++) {
      if ((await call({ ...first, op: 'stop' })).status === 'exited') break
      await wait(30)
    }
    assert.deepEqual(await call({ op: 'list' }), {
      status: 'list',
      items: [{ terminalId: b.terminalId, daemonEpoch: b.daemonEpoch, pid: b.pid, state: 'running' }],
    })
    await see(next, 'TOKEN-' + b.pid)
    assert.ok(!fs.existsSync(db))
  } finally {
    for (const target of [first, second]) await call({ ...target, op: 'stop' })
  }
})

test('terminal receipts, attachments and parser failures stay bounded and isolated', async () => {
  const { inventory } = await import('../src/runtime/terminal/daemon/inventory.ts')
  const { leaseMs, maxShells, receiptMs } = await import('../src/runtime/terminal/protocol.ts')
  const epoch = randomUUID()
  const children: { send: (chunk: string) => void; close: () => void; keys: string[]; queue: { buffer: Buffer }[] }[] =
    []
  let at = 0
  const state = inventory(
    epoch,
    () => at,
    () => {
      const child = {
        send: (_data: string) => {},
        close: () => {},
        keys: [] as string[],
        queue: [] as { buffer: Buffer }[],
      }
      children.push(child)
      const exits: (() => void)[] = []
      child.close = () => {
        for (const fn of exits) fn()
      }
      return {
        pid: children.length,
        cols: 80,
        rows: 26,
        onData: (cb: typeof child.send) => {
          child.send = cb
        },
        onExit: (cb: () => void) => exits.push(cb),
        _writeStream: { _writeQueue: child.queue },
        write: (text: string) => child.keys.push(text),
        pause() {
          throw Error('broken parser input')
        },
        kill: child.close,
      } as unknown as import('@lydell/node-pty').IPty
    },
  )
  const launch = { cwd: '/', directory: 'test', shell: '/bin/sh', env: {} }
  const call = (call: TerminalCall) => state.execute({ owner: 'owner', call, launch })
  const requestId = randomUUID()
  const created = call({ op: 'create', requestId })
  assert.equal(created.status, 'ready')
  const target = { daemonEpoch: epoch, terminalId: created.terminalId }
  const device = { id: randomUUID(), revision: 1 }
  assert.throws(() => state.execute({ owner: 'owner', device, call: { op: 'list' } }), /Missing terminal root/)
  assert.deepEqual(state.execute({ owner: 'owner', device, rootId: 'new', call: { op: 'list' } }), {
    status: 'list',
    items: [],
  })
  const view = call({ ...target, op: 'attach' })
  assert.equal(view.status, 'attached')
  const stale = { ...target, controllerId: view.controllerId, generation: view.generation }
  assert.equal(call({ ...stale, op: 'input', sequence: 0, input: 'abc' }).status, 'accepted')
  assert.deepEqual(children[0].keys, ['abc'])
  at += leaseMs
  assert.throws(() => call({ ...stale, op: 'input', sequence: 0, input: 'abc' }), /Stale/)
  const next = call({ ...target, op: 'attach' })
  assert.equal(next.status, 'attached')
  const current = { ...target, controllerId: next.controllerId, generation: next.generation }
  assert.throws(() => call({ ...stale, op: 'detach' }), /Stale/)
  assert.throws(() => state.execute({ owner: 'other', call: { ...target, op: 'stop' } }), /unavailable/)
  children[0].queue.push({ buffer: Buffer.alloc(65536) })
  assert.equal(call({ ...current, op: 'input', sequence: 0, input: 'x' }).status, 'refused')
  assert.deepEqual(children[0].keys, ['abc'])
  const phone = (call: TerminalCall) => state.execute({ owner: 'owner', call, launch, device, rootId: 'new' })
  const remote = phone({ op: 'create', requestId })
  assert.equal(remote.status, 'ready')
  const attach = { op: 'attach' as const, daemonEpoch: epoch, terminalId: remote.terminalId }
  const mobile = phone(attach)
  assert.equal(mobile.status, 'attached')
  assert.equal(call(attach).status, 'busy')
  for (let i = 2; i < maxShells; i++) call({ op: 'create', requestId: randomUUID() })
  assert.deepEqual(call({ op: 'create', requestId }), created)
  assert.throws(
    () => state.execute({ owner: 'owner', call: { op: 'create', requestId }, launch: { ...launch, cwd: '/other' } }),
    /changed/,
  )
  assert.throws(() => call({ op: 'create', requestId: randomUUID() }), /limit/)
  children[2].send('noisy')
  const list = call({ op: 'list' })
  assert.equal(list.status, 'list')
  assert.equal(list.items.length, maxShells - 1)
  assert.equal(call({ ...current, op: 'read' }).status, 'screen')
  // With no more admitted remote requests, the lease lapses even while Runtime is down.
  at += leaseMs
  assert.equal(call(attach).status, 'attached')
  const late = state.execute({
    owner: 'owner',
    call: attach,
    device,
    rootId: 'new',
    releaseGeneration: mobile.generation,
  })
  assert.equal(late.status, 'busy')
  assert.throws(
    () =>
      phone({
        op: 'detach',
        terminalId: remote.terminalId,
        daemonEpoch: epoch,
        controllerId: mobile.controllerId,
        generation: mobile.generation,
      }),
    /Stale/,
  )
  children.forEach((c, i) => {
    if (i !== 2) c.close()
  })
  at += receiptMs
  assert.equal(state.sweep(), true)
  assert.equal(call({ op: 'lookup', requestId }).status, 'unknown')
})

test('Idle shell screens release cells without losing state, answering twice or replaying input', async () => {
  const { viewport } = await import('../src/runtime/terminal/daemon/pty.ts')
  let at = 0,
    failed = false
  let data!: (value: string) => void, exit!: () => void, resumed!: () => void
  const replies: string[] = []
  const child = {
    cols: 80,
    rows: 26,
    _writeStream: { _writeQueue: [] },
    onData(cb: typeof data) {
      data = cb
    },
    onExit(cb: typeof exit) {
      exit = cb
    },
    write(value: string) {
      replies.push(value)
    },
    resize() {},
    pause() {},
    resume() {
      resumed()
    },
  }
  const screen = viewport(
    child as unknown as import('@lydell/node-pty').IPty,
    () => {
      failed = true
    },
    () => at,
  )
  const send = (value: string) =>
    new Promise<void>((resolve) => {
      resumed = resolve
      data(value)
    })
  try {
    await send('hello 世界 e\u0301\x1b[6n')
    const visible = screen.snapshot()
    assert.match(visible.lines[0], /hello 世界/)
    assert.equal(replies.length, 1)
    at = 59999
    assert.equal(screen.compact(), 0)
    at++
    assert.ok(screen.compact() > 20000)
    assert.deepEqual(screen.snapshot(), visible)
    await send('\x1b[?1049h\x1b[2;1Halt\x1b[3;')
    at += 60000
    assert.ok(screen.compact() > 40000)
    await send('1Hafter')
    const alt = screen.snapshot()
    assert.equal(alt.lines[1], 'alt')
    assert.equal(alt.lines[2], 'after')
    await send('\x1b[?1049l')
    assert.deepEqual(screen.snapshot().lines, visible.lines)
    at += 60000
    assert.ok(screen.compact() > 0)
    screen.resize(85, 27)
    assert.equal(screen.snapshot().lines[0], visible.lines[0])
    assert.equal(replies.length, 1)
    assert.equal(failed, false)
    at += 60000
    assert.ok(screen.compact() > 0)
  } finally {
    exit()
  }
})

test('Workspace and profile loss require repeated confirmation before stopping a real shell', async (t) => {
  const { tmp, cwd, env } = testFolder(t)
  const { directory } = await import('../src/runtime/terminal/directory.ts')
  const { absenceMs } = await import('../src/runtime/terminal/daemon/lifetime.ts')
  const { inventory } = await import('../src/runtime/terminal/daemon/inventory.ts')
  const { until } = await import('./helpers.ts')
  let clock = 0
  const state = inventory(randomUUID(), () => clock)
  const profile = path.join(tmp, '.coding-fleet')
  const sibling = path.join(tmp, 'second')
  fs.mkdirSync(sibling)
  const create = (root: string) => {
    const launch = {
      cwd: fs.realpathSync(root),
      directory: directory(root),
      shell: '/bin/sh',
      env: { HOME: tmp, PATH: env.PATH! },
    }
    const result = state.execute({ owner: root, launch, call: { op: 'create', requestId: randomUUID() } })
    assert.equal(result.status, 'ready')
    const { terminalId, daemonEpoch } = result
    const call = (op: 'stop' | 'attach') => state.execute({ owner: root, call: { op, terminalId, daemonEpoch } })
    t.after(() => {
      const result = state.execute({ owner: root, call: { op: 'list' } })
      if (result.status === 'list' && result.items.some((s) => s.terminalId === terminalId)) call('stop')
    })
    return call
  }
  const a = create(cwd)
  clock += 2 * absenceMs
  await state.checkDirectories()
  assert.equal(a('attach').status, 'attached')
  fs.mkdirSync(profile)
  const b = create(sibling)
  await state.checkDirectories()
  fs.renameSync(cwd, cwd + '.saved')
  await state.checkDirectories()
  clock += absenceMs - 1
  await state.checkDirectories()
  assert.equal(a('attach').status, 'attached')
  fs.renameSync(cwd + '.saved', cwd)
  await state.checkDirectories()
  fs.renameSync(cwd, cwd + '.saved')
  fs.symlinkSync(cwd, cwd)
  clock += absenceMs
  await state.checkDirectories() // ELOOP provides no evidence of deletion.
  fs.unlinkSync(cwd)
  fs.mkdirSync(cwd)
  await state.checkDirectories()
  assert.equal(a('attach').status, 'attached')
  clock += absenceMs
  await state.checkDirectories()
  await until(() => a('attach').status === 'exited', 'original directory shell exit')
  assert.equal(b('attach').status, 'attached')
  fs.rmdirSync(profile)
  await state.checkDirectories()
  clock += absenceMs
  await state.checkDirectories()
  await until(() => b('attach').status === 'exited', 'removed profile shell exit')
})

test('an incompatible endpoint cannot receive a launch or trigger a replacement', async (t) => {
  const { dir, call } = setup(t)
  const { acquire } = await import('../src/store/lock.ts')
  const { createServer } = await import('node:net')
  const release = acquire(dir, 'owner')!
  const owner = discover(dir)!
  const operations: string[] = []
  const server = createServer((peer) => {
    peer.once('data', (chunk) => {
      operations.push(JSON.parse(chunk.toString()).request.call.op)
      peer.end(JSON.stringify({ ...owner, version: 0, reply: { status: 'list', items: [] } }) + '\n')
    })
  })
  try {
    server.listen(owner.socket)
    await once(server, 'listening')
    fs.chmodSync(owner.socket, 0o600)
    await assert.rejects(call({ op: 'create', requestId: randomUUID() }), /Incompatible terminal daemon/)
    assert.deepEqual(operations, ['list'])
    assert.deepEqual(discover(dir), owner)
  } finally {
    server.close()
    release()
  }
})

test('a surviving protocol 4 Daemon without root evidence receives no Device operations', async (t) => {
  const { dir, call } = setup(t)
  const { acquire } = await import('../src/store/lock.ts')
  const { createServer } = await import('node:net')
  const { callDaemon } = await import('../src/runtime/terminal/client.ts')
  const release = acquire(dir, 'owner')!
  const owner = discover(dir)!
  const operations: string[] = []
  const server = createServer((peer) => {
    peer.once('data', (chunk) => {
      const { request } = JSON.parse(chunk.toString())
      operations.push(request.inventory ? 'inventory' : request.call.op)
      const reply = request.inventory ? { status: 'inventory', active: 1 } : { status: 'list', items: [] }
      peer.end(JSON.stringify({ ...owner, version: 4, reply }) + '\n')
    })
  })
  try {
    server.listen(owner.socket)
    await once(server, 'listening')
    fs.chmodSync(owner.socket, 0o600)
    await assert.rejects(
      callDaemon({
        owner: 'owner',
        rootId: 'new',
        device: { id: randomUUID(), revision: 1 },
        call: { op: 'stop', daemonEpoch: owner.epoch, terminalId: randomUUID() },
      }),
      /cannot verify the paired root/,
    )
    assert.deepEqual(await call({ op: 'list' }), { status: 'list', items: [] })
    assert.deepEqual(operations, ['inventory', 'list'])
    assert.deepEqual(discover(dir), owner)
  } finally {
    server.close()
    release()
  }
})

test('a new Git Device cannot take over a surviving folder shell after git init', async (t) => {
  const { cwd, env, git } = testFolder(t)
  const { scope } = await import('../src/devices/scope.ts')
  const { deviceRegistry } = await import('../src/devices/registry.ts')
  const { workspace } = await import('../src/store/workspace.ts')
  const local = (call: TerminalCall) => terminal(cwd, call, { ...env, SHELL: '/bin/sh' })
  const shell = await local({ op: 'create', requestId: randomUUID() })
  assert.equal(shell.status, 'ready')
  const handle = { terminalId: shell.terminalId, daemonEpoch: shell.daemonEpoch }
  try {
    git(cwd, 'init', '-q')
    const ws = workspace(cwd)
    const store = deviceRegistry(ws)
    const origin = 'https://example.test'
    const target = { origin, page: origin, host: store.initialize(), workspace: scope(ws, origin) }
    const { grant } = store.issue(target, ['terminal'])
    const device = (call: TerminalCall) => terminal(cwd, call, env, grant)
    assert.deepEqual(await device({ op: 'list' }), { status: 'list', items: [] })
    await assert.rejects(device({ op: 'attach', ...handle }), /unavailable/)
    await assert.rejects(device({ op: 'stop', ...handle }), /unavailable/)
    const list = await local({ op: 'list' })
    assert.equal(list.status, 'list')
    assert.deepEqual(list.items, [{ ...handle, pid: shell.pid, state: 'running' }])
  } finally {
    await local({ op: 'stop', ...handle })
  }
})

test('Workspace shells survive revocation and transfer their exact writer to another Device or the local TUI', async (t) => {
  const { tmp, cwd, env } = testFolder(t)
  const { scope } = await import('../src/devices/scope.ts')
  const { deviceRegistry } = await import('../src/devices/registry.ts')
  const { workspace } = await import('../src/store/workspace.ts')
  const ws = workspace(cwd)
  const repo = deviceRegistry(ws)
  const origin = 'https://example.test'
  const target = { origin, page: origin, host: repo.initialize(), workspace: scope(workspace(cwd), origin) }
  const first = repo.issue(target, ['terminal'])
  const second = repo.issue(target, ['terminal'])
  const read = repo.issue(target, ['read'])
  const call = (a: TerminalCall, ref?: typeof first.grant) => terminal(cwd, a, { ...env, SHELL: '/bin/sh' }, ref)
  const create = { op: 'create' as const, requestId: randomUUID() }
  assert.throws(() => call(create, read.grant), /denied/)
  assert.throws(() => call(create, { ...first.grant, workspace: 'b'.repeat(64) }), /denied/)
  const { fenceTerminalSwitch } = await import('../src/runtime/terminal/maintenance.ts')
  const pending = repo.issue(target, ['terminal'])
  const release = fenceTerminalSwitch()
  const blocked = call(create, pending.grant)
  try {
    repo.revoke(pending.grant.id)
  } finally {
    release()
  }
  await assert.rejects(blocked, /denied/)
  assert.deepEqual(await call({ op: 'list' }), { status: 'list', items: [] })
  const a = await call(create, first.grant)
  const b = await call(create, second.grant)
  assert.equal(a.status, 'ready')
  assert.equal(b.status, 'ready')
  const local = async () => {
    const l = await call({ op: 'list' })
    assert.equal(l.status, 'list')
    return l.items.map((i) => i.pid)
  }
  const targetA = { terminalId: a.terminalId, daemonEpoch: a.daemonEpoch }
  const targetB = { terminalId: b.terminalId, daemonEpoch: b.daemonEpoch }
  const attach = { op: 'attach' as const, ...targetA }
  try {
    assert.notEqual(a.pid, b.pid)
    assert.deepEqual(await local(), [a.pid, b.pid])
    assert.deepEqual(await call({ op: 'list' }, second.grant), await call({ op: 'list' }))
    const other = path.join(tmp, 'other')
    fs.mkdirSync(other)
    assert.deepEqual(await terminal(other, { op: 'list' }, env), { status: 'list', items: [] })
    await assert.rejects(terminal(other, attach, env), /unavailable/)
    const writer = await call(attach, first.grant)
    assert.equal(writer.status, 'attached')
    const prior = { ...targetA, controllerId: writer.controllerId, generation: writer.generation }
    assert.equal((await call(attach)).status, 'busy')
    await assert.rejects(call({ ...prior, op: 'read' }), /Stale/)
    const rotated = repo.renew(first.grant, first.token)
    assert.throws(() => call(attach, first.grant), /denied/)
    assert.deepEqual(await call(create, rotated.grant), a)
    const live = await call(attach, rotated.grant)
    assert.equal(live.status, 'attached')
    await assert.rejects(call({ ...prior, op: 'read' }, rotated.grant), /Stale/)
    const controller = { ...targetA, controllerId: live.controllerId, generation: live.generation }
    // An upgrade while the Daemon is detached must keep using its live registry.
    const { registry } = await import('../src/server/devices.ts')
    const current = path.join(tmp, '.coding-fleet', 'fleet-devices.json')
    const file = path.join(tmp, '.coding-fleet', 'remote', 'grants.json')
    fs.renameSync(current, file)
    assert.equal(registry(ws, origin).identify(rotated.token), first.grant.id)
    assert.ok(!fs.existsSync(current))
    fs.renameSync(file, file + '.missing')
    try {
      assert.throws(() => call(attach, rotated.grant), /authorization unavailable/)
      assert.deepEqual(await local(), [a.pid, b.pid])
    } finally {
      fs.renameSync(file + '.missing', file)
    }
    await call({ ...controller, op: 'detach' }, rotated.grant)
    const localWriter = await call(attach)
    assert.equal(localWriter.status, 'attached')
    const host = { ...targetA, controllerId: localWriter.controllerId, generation: localWriter.generation }
    const renewed = repo.renew(rotated.grant, rotated.token)
    assert.equal((await call(attach, renewed.grant)).status, 'busy')
    await assert.rejects(call({ ...host, op: 'read' }, renewed.grant), /Stale/)
    repo.revoke(renewed.grant.id)
    assert.throws(() => call({ ...controller, op: 'input', sequence: 0, input: 'exit\n' }, renewed.grant), /denied/)
    assert.throws(() => call({ ...targetA, op: 'stop' }, renewed.grant), /denied/)
    const replacement = repo.issue(target, ['terminal'])
    assert.deepEqual(await call({ op: 'list' }, replacement.grant), await call({ op: 'list' }))
    assert.equal((await call(attach, replacement.grant)).status, 'busy')
    assert.equal((await call({ ...host, op: 'read' })).status, 'screen')
    assert.deepEqual(await local(), [a.pid, b.pid])
    const phone = await call({ ...targetB, op: 'attach' }, second.grant)
    assert.equal(phone.status, 'attached')
    repo.revoke(second.grant.id)
    assert.throws(
      () =>
        call({ ...targetB, op: 'read', generation: phone.generation, controllerId: phone.controllerId }, second.grant),
      /denied/,
    )
    const takeover = await call({ ...targetB, op: 'attach' }, replacement.grant)
    assert.equal(takeover.status, 'attached')
    assert.ok(takeover.generation > phone.generation)
    repo.revoke(replacement.grant.id)
    assert.equal((await call({ ...targetB, op: 'attach' })).status, 'attached')
    assert.deepEqual(await local(), [a.pid, b.pid])
  } finally {
    await Promise.allSettled([targetA, targetB].map((h) => call({ ...h, op: 'stop' })))
  }
})

test('terminal maintenance fences creates across builds while writers and isolated stop keep working', async (t) => {
  const { call, attach, see, dir } = setup(t)
  const { terminalInventory } = await import('../src/runtime/terminal/client.ts')
  const { drainTerminals, fenceTerminalSwitch } = await import('../src/runtime/terminal/maintenance.ts')
  const { compatibleTerminals } = await import('../src/server/supervisor.ts')
  const { fileURLToPath } = await import('node:url')
  assert.equal(compatibleTerminals('launcher', fileURLToPath(new URL('../package.json', import.meta.url))), true)
  assert.equal(compatibleTerminals('launcher', path.join(dir, 'missing')), false)
  assert.deepEqual(await terminalInventory(), { active: 0, present: false })
  const create = () => call({ op: 'create', requestId: randomUUID() })
  const unlock = fenceTerminalSwitch()
  const first = create()
  await wait(100)
  assert.equal(discover(dir), undefined)
  unlock()
  const shell = await first
  assert.equal(shell.status, 'ready')
  const handle = { terminalId: shell.terminalId, daemonEpoch: shell.daemonEpoch }
  const resume = drainTerminals()
  try {
    await assert.rejects(create(), /maintenance/)
    assert.deepEqual(await terminalInventory(), { active: 1, present: true })
    assert.throws(fenceTerminalSwitch, /still active/)
    const writer = await attach(handle)
    assert.equal((await call({ ...writer, op: 'input', input: 'echo running-$$\r', sequence: 0 })).status, 'accepted')
    await see(writer, 'running-' + shell.pid)
  } finally {
    resume()
    await call({ ...handle, op: 'stop' })
  }
  const next = await create()
  assert.equal(next.status, 'ready')
  await call({ op: 'stop', terminalId: next.terminalId, daemonEpoch: next.daemonEpoch })
})

test('Native reservations share the shell Daemon but only a private controller can reach their child', async (t) => {
  const { cwd, tmp } = testFolder(t)
  const { nativeEpoch, callNative, terminalInventory } = await import('../src/runtime/terminal/client.ts')
  const { directory } = await import('../src/runtime/terminal/directory.ts')
  const { acquireAgentAccess } = await import('../src/runtime/agent-access.ts')
  const shell = (call: TerminalCall) => terminal(cwd, call, { HOME: tmp, SHELL: '/bin/sh' })
  const regular = await shell({ op: 'create', requestId: randomUUID() })
  assert.equal(regular.status, 'ready')
  const daemonEpoch = await nativeEpoch()
  assert.equal(daemonEpoch, regular.daemonEpoch)
  const bind = () => ({ terminalId: randomUUID(), reservationId: randomUUID(), daemonEpoch })
  const launch = {
    cwd: fs.realpathSync(cwd),
    directory: directory(cwd),
    argv: ['/bin/sh', '-c', 'read answer; echo "got:$answer"; read done; exit 7'],
    env: { HOME: tmp, PATH: '/bin:/usr/bin' },
    size: [80, 22, true] as [number, number, boolean],
  }
  const held = bind()
  const release = acquireAgentAccess('exclusive')
  try {
    assert.equal((await callNative({ ...held, op: 'launch', launch })).status, 'failed')
  } finally {
    release()
  }
  assert.equal((await callNative({ ...held, op: 'launch', launch })).status, 'failed')
  const a = bind(),
    b = bind()
  assert.equal((await callNative({ ...a, op: 'lookup' })).status, 'unknown')
  const run = () => callNative({ ...a, op: 'launch', launch })
  const [first, retry] = await Promise.all([run(), run()])
  assert.equal(first.status, 'running')
  assert.deepEqual(retry, first)
  await assert.rejects(callNative({ ...a, op: 'launch', launch: { ...launch, argv: ['/bin/false'] } }), /changed/)
  const second = await callNative({ ...b, op: 'launch', launch })
  assert.equal(second.status, 'running')
  assert.notEqual(first.pid, second.pid)
  assert.equal((await terminalInventory()).active, 3)
  assert.deepEqual(await shell({ op: 'list' }), {
    status: 'list',
    items: [{ terminalId: regular.terminalId, daemonEpoch, pid: regular.pid, state: 'running' }],
  })
  await assert.rejects(shell({ op: 'attach', terminalId: a.terminalId, daemonEpoch }))
  const attach = async (target: typeof a) => {
    const res = await callNative({ ...target, op: 'attach' })
    assert.equal(res.status, 'attached')
    return { ...target, controllerId: res.controllerId, generation: res.generation }
  }
  const original = await attach(a)
  assert.equal((await callNative({ ...a, op: 'attach' })).status, 'busy')
  await callNative({ ...original, op: 'detach' })
  assert.throws(() => acquireAgentAccess('exclusive'), /Runtime busy/)
  const writer = await attach(a)
  assert.notEqual(writer.controllerId, original.controllerId)
  await assert.rejects(callNative({ ...original, op: 'command', sequence: 0, command: { stop: true } }), /Stale/)
  await assert.rejects(callNative({ ...a, op: 'lookup', daemonEpoch: randomUUID() }), /unavailable/)
  await assert.rejects(callNative({ ...a, op: 'lookup', terminalId: b.terminalId }), /changed/)
  const input = () => callNative({ ...writer, op: 'command', sequence: 0, command: { input: 'first\r' } })
  assert.equal((await input()).status, 'accepted')
  await assert.rejects(input(), /Unexpected/)
  await callNative({ ...writer, op: 'command', sequence: 1, command: { size: [61, 12, true] } })
  for (let i = 0; ; i++) {
    const view = await callNative({ ...writer, op: 'read' })
    assert.equal(view.status, 'frame')
    assert.equal(view.cols, 61)
    if (view.lines.join('\n').includes('got:first')) break
    assert.ok(i < 100)
    await wait(20)
  }
  await callNative({ ...writer, op: 'command', sequence: 2, command: { input: 'ok\r' } })
  async function exited(target: typeof a) {
    for (let i = 0; i < 100; i++) {
      const reply = await callNative({ ...target, op: 'lookup' })
      if (reply.status === 'exited') {
        assert.deepEqual(await callNative({ ...target, op: 'settled' }), reply)
        return reply
      }
      await wait(25)
    }
    throw Error('Missing exit')
  }
  const exit = await exited(a)
  assert.equal(exit.pid, first.pid)
  assert.equal(exit.exitCode, 7)
  assert.deepEqual(await run(), exit)
  assert.throws(() => acquireAgentAccess('exclusive'), /Runtime busy/)
  await callNative({ ...(await attach(b)), op: 'command', sequence: 0, command: { stop: true } })
  assert.equal((await exited(b)).pid, second.pid)
  acquireAgentAccess('exclusive')()
  await shell({ op: 'stop', terminalId: regular.terminalId, daemonEpoch })
  assert.equal(fs.existsSync(path.join(tmp, '.coding-fleet', 'orchestration.db')), false)
})

test('A native lease can expire independently of an unreconciled exit receipt', async (t) => {
  const { tmp, cwd } = testFolder(t)
  const { nativePanes } = await import('../src/runtime/terminal/daemon/native.ts')
  const { directory } = await import('../src/runtime/terminal/directory.ts')
  const { receiptMs, leaseMs } = await import('../src/runtime/terminal/protocol.ts')
  let clock = 0
  const binding = { daemonEpoch: randomUUID(), terminalId: randomUUID(), reservationId: randomUUID() }
  const panes = nativePanes(binding.daemonEpoch, () => clock)
  const target = {
    ...binding,
    op: 'launch' as const,
    launch: {
      cwd: fs.realpathSync(cwd),
      directory: directory(cwd),
      argv: ['/bin/sh', '-c', 'read line'],
      env: { HOME: tmp },
      size: [80, 22, true] as [number, number, boolean],
    },
  }
  const first = panes.execute(target)
  assert.equal(first.status, 'running')
  function attach() {
    const result = panes.execute({ ...binding, op: 'attach' })
    assert.equal(result.status, 'attached')
    return { ...binding, controllerId: result.controllerId, generation: result.generation }
  }
  const before = attach()
  clock += leaseMs
  const after = attach()
  assert.throws(() => panes.execute({ ...before, op: 'detach' }), /Stale/)
  assert.deepEqual(panes.execute({ ...binding, op: 'lookup' }), first)
  panes.execute({ ...after, op: 'command', command: { stop: true }, sequence: 0 })
  for (let i = 0; panes.count() && i < 100; i++) await wait(25)
  assert.equal(panes.count(), 0)
  clock += receiptMs * 2
  assert.equal(panes.sweep(), false)
  const receipt = panes.execute({ ...binding, op: 'lookup' })
  assert.equal(receipt.status, 'exited')
  assert.deepEqual(panes.execute({ ...binding, op: 'settled' }), receipt)
  clock += receiptMs
  assert.equal(panes.sweep(), true)
  assert.equal(panes.execute(target).status, 'unknown')
  assert.equal(panes.count(), 0)
})

test('A standalone reservation without Daemon evidence blocks relaunch and maintenance without a provider Session', async (t) => {
  const { stub, cwd, env, tmp } = testFolder(t)
  stub('codex', "throw Error('must never spawn')")
  const { reservePane, openPane, reconcilePanes, paneList } = await import('../src/runtime/orchestration/panes.ts')
  const { acquireAgentAccess } = await import('../src/runtime/agent-access.ts')
  const target = { cwd, name: 'codex' }
  const handle = { daemonEpoch: randomUUID(), terminalId: randomUUID(), reservationId: randomUUID() }
  const { owner } = reservePane(target, env, handle)
  assert.equal(owner.pane.session, undefined)
  await reconcilePanes()
  await assert.rejects(openPane(target, env, [80, 24, true]), /owner unavailable/)
  assert.throws(() => acquireAgentAccess('exclusive'), /Resolve native reservations/)
  assert.equal(paneList(cwd)[0]?.id, handle.reservationId)
  assert.equal(discover(terminalDirectory()), undefined)
  assert.equal(fs.existsSync(path.join(tmp, '.coding-fleet', 'orchestration.db')), false)
})

test('A legacy standalone pane must close before the same checkout starts a shared Daemon pane', async (t) => {
  const { cwd, env, stub } = testFolder(t)
  stub('codex', "throw Error('must never spawn')")
  const { reservePane } = await import('../src/runtime/orchestration/panes.ts')
  const { createHash } = await import('node:crypto')
  const { createServer } = await import('node:net')
  const root = fs.realpathSync(cwd)
  const { dev, ino } = fs.statSync(root)
  const prefix = createHash('sha256')
    .update(JSON.stringify([root, dev, ino, 'codex']))
    .digest('hex')
    .slice(0, 32)
  const home = '/tmp/fleet-panes-' + process.getuid!()
  fs.mkdirSync(home, { recursive: true, mode: 0o700 })
  const socket = path.join(home, prefix + '.' + process.pid)
  const server = createServer()
  server.listen(socket)
  await once(server, 'listening')
  const handle = { daemonEpoch: randomUUID(), terminalId: randomUUID(), reservationId: randomUUID() }
  const reserve = () => reservePane({ cwd, name: 'codex' }, env, handle)
  try {
    assert.throws(reserve, /previous Fleet version/)
    assert.equal(fs.lstatSync(socket).isSocket(), true)
  } finally {
    server.close()
    await once(server, 'close')
  }
  assert.equal(reserve().owner.pane.binding.reservationId, handle.reservationId)
})
