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

test('push subscriptions accept only supported HTTPS services', async () => {
  const { subscription } = await import('../src/remote/push.ts')
  const keys = { auth: 'a'.repeat(22), p256dh: 'b'.repeat(87) }
  for (const endpoint of [
    'https://127.0.0.1/',
    'https://fcm.googleapis.com.evil.org',
    'http://web.push.apple.com',
    'https://fcm.googleapis.com:8443',
  ]) {
    assert.throws(() => subscription({ endpoint, keys }))
  }
  assert.equal(
    subscription({ endpoint: 'https://web.push.apple.com/test', keys }).endpoint,
    'https://web.push.apple.com/test',
  )
})

test('Remote repository only reads regular Git blobs at the displayed commit', async (t) => {
  const r = repo(t)
  const fs = await import('node:fs')
  const { repository } = await import('../src/orchestration/remote-code.ts')
  fs.writeFileSync(r.cwd + '/hello.txt', 'saved')
  fs.symlinkSync('/etc/passwd', r.cwd + '/outside')
  r.git(r.cwd, 'add', '.')
  r.git(r.cwd, 'commit', '-m', 'tracked files')
  const head = r.git(r.cwd, 'rev-parse', 'HEAD')
  fs.writeFileSync(r.cwd + '/hello.txt', 'changed')
  const report = repository(r.cwd, head, undefined, { kind: 'summary' })
  assert.match(report.diff!, /\+changed/)
  assert.equal(repository(r.cwd, head, undefined, { kind: 'file', head, path: 'hello.txt' }).body, 'saved')
  for (const path of ['outside', '../hello.txt', '.git/config', 'HEAD:hello.txt'])
    assert.throws(() => repository(r.cwd, head, undefined, { kind: 'file', head, path }))
  assert.throws(() => repository(r.cwd, head, undefined, { kind: 'file', head: 'other', path: 'hello.txt' }))
})

test('mobile worktrees are generated on the host and PTY input is fenced by device and sequence', async (t) => {
  const r = repo(t)
  const { workspace } = await import('../src/store/workspace.ts')
  const { projects } = await import('../src/remote/projects.ts')
  const { shells } = await import('../src/remote/terminal.ts')
  const ws = workspace(r.cwd)
  await assert.rejects(projects(ws, '../elsewhere', () => true))
  const { trees } = await projects(ws, 'docs', () => true)
  const tree = trees.find((x) => x.branch === 'mobile/docs')!
  assert.ok(tree)
  const pty = shells(ws)
  t.after(pty.close)
  const run = (op: string, fields: Fields = {}, device = 'phone') => pty.terminal(device, { op, ...fields }, () => true)
  const { id } = await run('open', { tree: tree.id })
  const fields = { id, input: 'echo FLEET_$((17+23))\r', seq: 0 }
  await assert.rejects(run('input', fields, 'other'))
  await run('input', fields)
  await assert.rejects(run('input', fields))
  let text = ''
  for (let i = 0; i < 60 && !text.includes('FLEET_40'); i++) {
    await delay(80)
    text = (await run('read', { id })).lines!.join('\n')
  }
  assert.match(text, /FLEET_40/)
  pty.stop('phone')
  assert.equal((await run('read')).status, 'closed')
})

test('agent commands are host-defined, single use and never expose raw account output', async (t) => {
  const r = repo(t)
  const { agentManager, previewOrigins } = await import('../src/remote/agents.ts')
  const { workspace } = await import('../src/store/workspace.ts')
  const ws = workspace(r.cwd)
  const original = process.env.PATH
  t.after(() => {
    process.env.PATH = original
  })
  process.env.PATH = r.env.PATH
  const fs = await import('node:fs')
  fs.writeFileSync(
    r.bin + '/codex',
    '#!/bin/sh\nif [ "$1" = "--version" ]; then echo 1.2.3; else echo "Logged in PRIVATE"; fi\n',
    { mode: 0o700 },
  )
  const manager = agentManager([
    {
      tool: 'codex',
      label: 'stable',
      action: 'update',
      program: process.execPath,
      args: ['-e', 'console.log("PRIVATE")'],
    },
  ])
  const state = await manager.list(ws)
  assert.equal(state.agents[0].auth, 'Signed in')
  assert.equal(state.agents[0].version, '1.2.3')
  assert.doesNotMatch(JSON.stringify(state), /PRIVATE|program/)
  const a = { id: state.agents[0].actions[0].id, revision: state.revision }
  await assert.rejects(manager.start(ws, a, () => false))
  assert.equal((await manager.start(ws, a, () => true)).status, 'requested')
  await assert.rejects(manager.start(ws, a, () => true))
  assert.throws(() => previewOrigins(['http://localhost:8080']))
  assert.throws(() => previewOrigins(['https://preview.example/?secret=1']))
  assert.deepEqual(previewOrigins(['https://preview.example']), ['https://preview.example'])
})
