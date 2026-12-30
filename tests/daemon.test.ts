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
  for (let i = 1; i < maxShells; i++) call({ op: 'create', requestId: randomUUID() })
  assert.deepEqual(call({ op: 'create', requestId }), created)
  assert.throws(
    () => state.execute({ owner: 'owner', call: { op: 'create', requestId }, launch: { ...launch, cwd: '/other' } }),
    /changed/,
  )
  assert.throws(() => call({ op: 'create', requestId: randomUUID() }), /limit/)
  children[1].send('noisy')
  const list = call({ op: 'list' })
  assert.equal(list.status, 'list')
  assert.equal(list.items.length, maxShells - 1)
  assert.equal(call({ ...current, op: 'read' }).status, 'screen')
  children.forEach((c, i) => {
    if (i !== 1) c.close()
  })
  at += receiptMs
  assert.equal(state.sweep(), true)
  assert.equal(call({ op: 'lookup', requestId }).status, 'unknown')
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

test('offline grant checks isolate real shells through renewal, lost evidence and revocation', async (t) => {
  const { cwd, env } = testFolder(t)
  const { scope, deviceDirectory } = await import('../src/store/grants/devices.ts')
  const { grantRepository } = await import('../src/store/grants/repository.ts')
  const { workspace } = await import('../src/store/workspace.ts')
  const { callDaemon } = await import('../src/runtime/terminal/client.ts')
  const { directory } = await import('../src/runtime/terminal/directory.ts')
  const repo = grantRepository()
  const origin = 'https://example.test'
  const target = { origin, page: origin, host: repo.initialize(), workspace: scope(workspace(cwd), origin) }
  const first = repo.issue(target, ['terminal'])
  const second = repo.issue(target, ['terminal'])
  const read = repo.issue(target, ['read'])
  const call = (a: TerminalCall, ref?: typeof first.grant) => terminal(cwd, a, { ...env, SHELL: '/bin/sh' }, ref)
  const create = { op: 'create' as const, requestId: randomUUID() }
  assert.throws(() => call(create, read.grant), /denied/)
  assert.throws(() => call(create, { ...first.grant, workspace: 'b'.repeat(64) }), /denied/)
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
  const direct = (grant: typeof first.grant) =>
    callDaemon({ owner: JSON.stringify(['local', cwd, directory(cwd)]), grant, call: attach })
  try {
    assert.notEqual(a.pid, b.pid)
    assert.deepEqual(await local(), [a.pid, b.pid])
    await assert.rejects(call(attach), /unavailable/)
    await assert.rejects(call(attach, second.grant), /unavailable/)
    const writer = await call(attach, first.grant)
    assert.equal(writer.status, 'attached')
    const rotated = repo.renew(first.grant, first.token)
    assert.throws(() => call(attach, first.grant), /denied/)
    await assert.rejects(direct(first.grant), /denied/)
    assert.deepEqual(await call(create, rotated.grant), a)
    assert.equal((await call(attach, rotated.grant)).status, 'attached')
    const file = path.join(deviceDirectory(), 'grants.json')
    fs.renameSync(file, file + '.missing')
    try {
      await assert.rejects(direct(rotated.grant), /authorization unavailable/)
      await wait(2200)
      assert.deepEqual(await local(), [a.pid, b.pid])
    } finally {
      fs.renameSync(file + '.missing', file)
    }
    repo.revoke(rotated.grant.id)
    await wait(2750)
    assert.deepEqual(await local(), [b.pid])
    await assert.rejects(direct(rotated.grant), /denied/)
    assert.equal((await call({ ...targetB, op: 'attach' }, second.grant)).status, 'attached')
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
