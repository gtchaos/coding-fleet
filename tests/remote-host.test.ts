import test from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { pathToFileURL } from 'node:url'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { cli, repo, root } from './helpers.ts'
import type { Fields } from '../src/types.ts'
import { attachRuntime, callRuntime, releaseRuntime } from '../src/runtime/rpc/client.ts'

const createArgs = {
  permissions: 'ask',
  message: 'test',
  agent: { tool: 'codex', provider: 'openai', vendor: 'openai' },
} as const

test('restart confirmation survives a missing Runtime directory during handover', async (t) => {
  const { default: fs } = await import('node:fs')
  const { maintenance } = await import('../src/server/maintenance.ts')
  const { workspace } = await import('../src/store/workspace.ts')
  const { endpoint } = await import('../src/runtime/rpc/endpoint.ts')
  const r = repo(t)
  const host = maintenance(workspace(r.cwd), undefined, () => {}, new AbortController().signal)
  const before = await host.status()
  // The retiring process can remove the empty socket directory between
  // a client's failed connect and its attempt to start the successor.
  const { dir } = endpoint()
  const mkdir = fs.mkdirSync
  let interrupted = false
  t.mock.method(fs, 'mkdirSync', (path: string, options: number) => {
    if (!interrupted && path.startsWith(dir + '/starting.')) {
      interrupted = true
      throw Object.assign(Error('directory gone'), { code: 'ENOENT' })
    }
    return mkdir(path, options)
  })
  host.start('restart', before.revision, before.instance, false, () => true)
  for (let i = 0; i < 100 && host.busy(); i++) await delay(80)
  assert.ok(interrupted)
  const after = await host.status()
  assert.equal(after.message, 'Runtime restarted')
  assert.notEqual(after.instance, before.instance)
})

test('managed Remote restarts an idle Runtime once, preserves pairing and fences occupied clients', async (t) => {
  const r = repo(t)
  const fs = await import('node:fs')
  // A moved historical Run must not prevent startup or rollback for other Runs.
  r.init()
  fs.renameSync(r.cwd + '/.git/fleet-node/demo', r.tmp + '/moved')
  // Offline upstream. The candidate runs an actual independent copy of the gateway and Runtime.
  const revision = 'a'.repeat(40)
  const broken = 'b'.repeat(40)
  const fixture = r.tmp + '/branch'
  fs.writeFileSync(fixture, revision)
  r.stub(
    'git',
    [
      "const fs=require('node:fs'),arg=process.argv[2],head=fs.readFileSync(" +
        JSON.stringify(fixture) +
        ",'utf8'),root=" +
        JSON.stringify(root),
      "if(arg==='ls-remote')return console.log(head+'\\trefs/heads/main')",
      "if(arg==='clone'){",
      "fs.cpSync(root+'src','src',{recursive:true});fs.copyFileSync(root+'package.json','package.json');fs.symlinkSync(root+'node_modules','node_modules')",
      "if(head.startsWith('b'))fs.writeFileSync('src/server/managed-child.ts','process.exit(1)')",
      'return}',
      "if(arg==='rev-parse' && process.argv[3]==='HEAD')return console.log(head)",
      "process.exit(require('child_process').spawnSync('/usr/bin/git',process.argv.slice(2),{stdio:'inherit'}).status)",
    ].join('\n'),
  )
  r.stub('codex', "console.log(process.argv[2]==='--version'?'1.2.3':'Logged in')")
  const finish = r.tmp + '/finish'
  const command = {
    tool: 'codex',
    action: 'switch',
    label: 'Test',
    program: process.execPath,
    args: [
      '-e',
      "setInterval(()=>{if(require('fs').existsSync(process.argv[1]))process.exit(0)},40);setTimeout(()=>process.exit(1),30000)",
      finish,
    ],
  }
  fs.writeFileSync(r.tmp + '/.coding-fleet/settings.json', JSON.stringify({ remote: { agentCommands: [command] } }), {
    mode: 0o600,
  })
  r.env.NODE_ENV = 'production'
  r.stub('npm', "if(process.argv[2]==='ci'&&!process.argv.includes('--include=dev')) process.exit(1)")
  const probe = net.createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address() as net.AddressInfo
  probe.close()
  await once(probe, 'close')
  const origin = 'http://127.0.0.1:' + port
  const child = spawn(process.execPath, [cli, 'serve', '--managed', '--port', String(port)], {
    cwd: r.cwd,
    env: r.env,
  })
  t.after(() => {
    child.kill()
  })
  const [ready] = await Promise.race([once(child.stdout, 'data'), once(child.stderr, 'data')])
  assert.match(String(ready), /Fleet Server/)
  async function pair(...args: string[]) {
    const invite = r.invoke('pair', ...args)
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
  const chat = await pair('--allow', 'read,chat,create,decision,stop')
  assert.equal((await chat('terminal')).status, 404)
  for (const route of [
    'status',
    'maintenance',

    'projects',
    'agents',
    'agentAction',
    'repository',
    'publish',
    'merge',
  ])
    assert.equal((await chat(route)).status, 403)
  const review = await pair('--allow', 'code')
  fs.writeFileSync(r.cwd + '/private-untracked-note', 'private content')
  const state = await review('repository', { kind: 'summary', runId: '', head: '', path: '' })
  assert.equal(state.status, 200)
  const checkout = (await state.json()) as Fields
  assert.equal(checkout.workspaceBranch, 'integration')
  assert.equal(checkout.untrackedCount, 1)
  assert.doesNotMatch(JSON.stringify(checkout), /private-untracked-note|private content/)
  const post = await pair('--allow', 'maintain,agents')
  const status = async (retries = 0): Promise<Fields> => {
    const result = await post('status')
    // As in the phone client, only retry the read while the Runtime socket changes hands.
    if (result.status === 409 && retries > 0) {
      await delay(160)
      return status(retries - 1)
    }
    assert.equal(result.status, 200, 'Expected a host status snapshot')
    return (await result.json()) as Fields
  }
  const { terminal } = await import('../src/runtime/terminal/service.ts')
  const runShell = () =>
    terminal(r.cwd, { op: 'create', requestId: crypto.randomUUID() }, { ...r.env, SHELL: '/bin/sh' })
  const originalShell = await runShell()
  assert.equal(originalShell.status, 'ready')
  const handle = { terminalId: originalShell.terminalId, daemonEpoch: originalShell.daemonEpoch }
  try {
    const before = await status()
    assert.equal(before.terminals, 1)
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
    let after = await status(4)
    for (let i = 0; i < 50 && after.busy; i++) {
      await delay(160)
      after = await status(4)
    }
    assert.equal(after.message, 'Runtime restarted')
    assert.notEqual(after.instance, before.instance)
    assert.equal((await post('maintenance', action)).status, 409)
    const change = async (action: string, ready: (state: Fields) => boolean) => {
      const { revision, instance } = await status()
      assert.equal((await post('maintenance', { revision, instance, action, wait: true })).status, 200)
      for (let i = 0; i < 150; i++) {
        await delay(160)
        const now = await status().catch(() => undefined)
        if (now && !now.busy && ready(now)) return now
      }
      assert.fail('Did not finish ' + action + ' ' + JSON.stringify(await status()))
    }
    await change('check', (s) => s.latest === revision)
    const installed = await change('update', (s) => s.current === revision)
    assert.equal(installed.terminals, 1)
    assert.equal(installed.previous, 'launcher')
    // The user can still have the original CLI open after a managed update.
    // Both installations must agree before changing a shared CLI or account.
    const { workspace } = await import('../src/store/workspace.ts')
    const ws = workspace(r.cwd)
    const candidate = await import(
      pathToFileURL(r.tmp + '/.coding-fleet/remote/build-' + revision + '/src/runtime/rpc/client.ts').href
    )
    const listAgents = async () => (await (await post('agents')).json()) as Fields
    const account = await listAgents()
    const switchAccount = () => post('agentAction', { id: account.agents[0].actions[0].id, revision: account.revision })
    const original = await attachRuntime()
    await callRuntime({ method: 'runtimeStatus', workspace: ws, args: {} })
    assert.equal((await switchAccount()).status, 409)
    await releaseRuntime(original)
    assert.equal((await switchAccount()).status, 200)
    try {
      // The update job keeps the lock through managed Runtime retirement.
      const retired = await candidate.callRuntime({
        method: 'restartIdle',
        workspace: ws,
        args: { instance: installed.instance },
      })
      assert.equal(retired.value.retiring, true)
      await assert.rejects(candidate.callRuntime({ method: 'create', workspace: ws, args: createArgs }), /maintenance/)
      await assert.rejects(callRuntime({ method: 'create', workspace: ws, args: createArgs }), /maintenance/)
      assert.ok((await callRuntime({ method: 'inspect', workspace: ws, args: { op: 'observe' } })).value)
    } finally {
      fs.writeFileSync(finish, '')
    }
    for (let i = 0; i < 100 && (await listAgents()).busy; i++) await delay(80)
    assert.ok(await callRuntime({ method: 'list', workspace: ws, args: {} }))
    await change('rollback', (s) => s.current === 'launcher')
    fs.writeFileSync(fixture, broken)
    await change('check', (s) => s.latest === broken)
    const recovered = await change('update', (s) => s.message?.includes('Restored'))
    assert.equal(recovered.current, 'launcher')
    assert.equal(recovered.terminals, 1)
    assert.deepEqual(await terminal(r.cwd, { op: 'list' }, r.env), {
      status: 'list',
      items: [{ ...handle, pid: originalShell.pid, state: 'running' }],
    })
  } finally {
    await terminal(r.cwd, { op: 'stop', ...handle }, r.env)
  }
  const exited = once(child, 'exit')
  assert.match(r.invoke('pair', 'devices').stdout, new RegExp('supervisor PID ' + child.pid))
  child.kill('SIGTERM')
  assert.equal((await exited)[0], 0)
})

test('push subscriptions accept only supported HTTPS services', async () => {
  const { subscription } = await import('../src/server/push.ts')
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
  const { repository } = await import('../src/runtime/orchestration/remote-code.ts')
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

test('mobile worktrees are generated on the host', async (t) => {
  const r = repo(t)
  const { workspace } = await import('../src/store/workspace.ts')
  const { deviceOperation } = await import('../src/runtime/rpc/client.ts')
  const { grantRepository } = await import('../src/store/grants/repository.ts')
  const { scope } = await import('../src/store/grants/devices.ts')
  const ws = workspace(r.cwd)
  const origin = 'https://example.test'
  const repoGrants = grantRepository()
  const target = { host: repoGrants.initialize(), workspace: scope(ws, origin), origin, page: origin }
  const grant = repoGrants.issue(target, ['projects']).grant
  const list = (branch: string, device = grant.id) =>
    deviceOperation({ op: 'remoteProjects', args: { device, origin, ws, branch, revision: grant.revision } })
  await assert.rejects(list('../elsewhere'), /Invalid branch/)
  await assert.rejects(list('hidden', repoGrants.issue(target, ['read']).grant.id), /Access revoked/)
  const { trees } = await list('docs')
  const tree = trees.find((x: Fields) => x.branch === 'mobile/docs')!
  repoGrants.revoke(grant.id)
  await assert.rejects(list('denied'), /Access revoked/)
  assert.equal(r.git(r.cwd, 'branch', '--list', 'mobile/denied', 'mobile/hidden'), '')
  assert.ok(tree)
  assert.match(tree.id, /^[a-f0-9]{64}$/)
  assert.ok(!('root' in tree))
  // Device and writer fences now run through server-resources.test.ts and daemon.test.ts.
})

test('agent commands are host-defined, single use and never expose raw account output', async (t) => {
  const r = repo(t)
  const { previewOrigins } = await import('../src/server/agents.ts')
  const { agentManager } = await import('../src/runtime/rpc/client.ts')
  const { scope } = await import('../src/store/grants/devices.ts')
  const { grantRepository } = await import('../src/store/grants/repository.ts')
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
  const grants = grantRepository()
  const origin = 'https://example.test'
  const target = { origin, page: origin, workspace: scope(ws, origin), host: grants.initialize() }
  const { id, revision } = grants.issue(target, ['agents']).grant
  const access = { origin, device: id, revision }
  const manager = agentManager([
    {
      tool: 'codex',
      label: 'stable',
      action: 'update',
      program: process.execPath,
      args: ['-e', 'setTimeout(()=>console.log("PRIVATE"),1200)'],
    },
  ])
  const state = await manager.list(ws, access)
  assert.equal(state.agents[0].auth, 'Signed in')
  assert.equal(state.agents[0].version, '1.2.3')
  assert.doesNotMatch(JSON.stringify(state), /PRIVATE|program/)
  const a = { id: state.agents[0].actions[0].id, revision: state.revision }
  await assert.rejects(manager.start(ws, a, () => false, access))
  let active = true
  const acquiring = manager.start(ws, a, () => active, access)
  active = false
  await assert.rejects(acquiring, /Stale request/)
  assert.equal(manager.busy(), false)
  assert.equal((await manager.start(ws, a, () => true, access)).status, 'requested')
  assert.deepEqual((await manager.list(ws, access)).agents, [])
  await assert.rejects(manager.start(ws, a, () => true, access))
  await assert.rejects(callRuntime({ method: 'create', workspace: ws, args: createArgs }), /maintenance/)
  for (let i = 0; i < 100 && manager.busy(); i++) await delay(100)
  assert.equal(manager.busy(), false)
  const current = await manager.list(ws, access)
  grants.revoke(id)
  await assert.rejects(manager.list(ws, access), /Access revoked/)
  const status = await callRuntime({ method: 'runtimeStatus', workspace: ws, args: {} })
  assert.equal((status.value as Fields).busy, false)
  await assert.rejects(
    manager.start(ws, { ...a, revision: current.revision }, () => true, access),
    /unavailable/,
  )
  assert.throws(() => previewOrigins(['http://localhost:8080']))
  assert.throws(() => previewOrigins(['https://preview.example/?secret=1']))
  assert.deepEqual(previewOrigins(['https://preview.example']), ['https://preview.example'])
})
