import test from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { cli, repo } from './helpers.ts'
import type { Fields } from '../src/types.ts'
import { attachRuntime } from '../src/runtime/rpc/client.ts'

test('managed Remote restarts an idle Runtime once, preserves pairing and fences occupied clients', async (t) => {
  const r = repo(t)
  const probe = net.createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address() as net.AddressInfo
  probe.close()
  await once(probe, 'close')
  const origin = 'http://127.0.0.1:' + port
  const child = spawn(process.execPath, [cli, 'remote', 'serve', '--managed', '--port', String(port)], {
    cwd: r.cwd,
    env: r.env,
  })
  t.after(() => {
    child.kill()
  })
  const [ready] = await Promise.race([once(child.stdout, 'data'), once(child.stderr, 'data')])
  assert.match(String(ready), /Fleet Remote/)
  async function pair(...args: string[]) {
    const invite = r.invoke('remote', 'pair', ...args)
    assert.equal(invite.status, 0, invite.stderr)
    const res = await fetch(origin + '/pair', {
      method: 'POST',
      body: invite.stdout.trim().split(' ').at(-1),
      headers: { origin, 'content-type': 'text/plain' },
    })
    assert.ok(res.ok)
    const token = await res.text()
    return (name: string, input: Fields = {}) =>
      fetch(origin + '/actions/' + name, {
        method: 'POST',
        body: JSON.stringify(input),
        headers: { origin, 'content-type': 'application/json', authorization: 'Bearer ' + token },
      })
  }
  const chat = await pair('--allow-all')
  for (const route of ['status', 'maintenance', 'terminal', 'agents', 'repository', 'merge'])
    assert.ok([403, 404].includes((await chat(route)).status))
  const post = await pair('--allow', 'maintain')
  const status = async () => (await (await post('status')).json()) as Fields
  const before = await status()
  assert.equal(before.current, 'launcher')
  const lease = await attachRuntime()
  t.after(() => {
    lease.destroy()
  })
  assert.equal((await status()).occupied, true)
  const action = { action: 'restart', revision: before.revision, instance: before.instance, wait: true }
  assert.equal((await post('maintenance', { ...action, pid: 1 })).status, 409)
  assert.equal((await post('maintenance', action)).status, 200)
  assert.equal((await post('maintenance', action)).status, 409)
  assert.equal((await status()).instance, before.instance)
  lease.destroy()
  let after = await status()
  for (let i = 0; i < 50 && after.busy; i++) {
    await delay(160)
    after = await status()
  }
  assert.equal(after.message, 'Runtime restarted')
  assert.notEqual(after.instance, before.instance)
  assert.equal((await post('maintenance', action)).status, 409)
  const exited = once(child, 'exit')
  assert.equal(r.invoke('remote', 'stop').status, 0)
  assert.equal((await exited)[0], 0)
})
