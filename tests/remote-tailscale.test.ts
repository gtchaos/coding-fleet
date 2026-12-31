import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import test, { type TestContext } from 'node:test'
import { alive } from '../src/agents/agents.ts'
import { terminal } from '../src/runtime/terminal/service.ts'
import { renderUnicodeCompact } from 'uqr'
import { cli, openScreen, repo, until } from './helpers.ts'

const host = 'dev.example.ts.net'
const origin = 'https://' + host
async function setup(t: TestContext) {
  const r = repo(t)
  const probe = net.createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address() as net.AddressInfo
  probe.close()
  await once(probe, 'close')
  const target = 'http://127.0.0.1:' + port
  const state = r.tmp + '/routes'
  const status = r.tmp + '/status'
  const record = r.tmp + '/started'
  const route = { TCP: { 443: { HTTPS: true } }, Web: { [host + ':443']: { Handlers: { '/': { Proxy: target } } } } }
  const write = (data: unknown) => fs.writeFileSync(state, JSON.stringify(data))
  const device = { BackendState: 'Running', Self: { DNSName: host + '.', Online: true }, CertDomains: [host] }
  fs.writeFileSync(status, JSON.stringify(device))
  write(null)
  r.stub(
    'tailscale',
    `
 const fs=require('node:fs')
 const {state,record,status,route,target}=${JSON.stringify({ state, record, status, route, target })}
 const args=process.argv.slice(2).join(' ')
 if(args==='status --peers=false --json')console.log(fs.readFileSync(status,'utf8'))
 else if(args==='serve status --json')console.log(fs.readFileSync(state,'utf8'))
 else{
   fs.writeFileSync(record,args)
   if(args!=='serve --https=443 '+target)process.exit(2)
   // The status command can read the route while Serve is starting.
   function update(data){
     fs.writeFileSync(state+'.next',JSON.stringify(data))
     fs.renameSync(state+'.next',state)
   }
   process.on('SIGTERM',()=>{update(null);process.exit()})
   update({Foreground:{session:route}})
   setInterval(()=>{},1000)
 }
 `,
  )
  const args = ['serve', '--tailscale', '--port', String(port)]
  return { r, args, record, write, status, state, device, route, target }
}

test('private Serve starts on the selected port, pairs by QR and releases its foreground route', async (t) => {
  const { r, args, state, target, record } = await setup(t)
  const s = openScreen('node "' + cli + '" ' + args.join(' '), 110, 45, {
    env: { ...r.env, TERM: 'screen', PI_IMAGE_PROTOCOL: 'none' },
    cwd: r.cwd,
  })
  t.after(() => s.child.kill())
  const screen = await s.see('New code  fleet pair')
  assert.ok(screen.includes(origin))
  assert.doesNotMatch(screen, /Code \(5 min\)|█/)
  const invitation = r.invoke('pair', '--qr', '--allow-all')
  assert.equal(invitation.status, 0, invitation.stderr)
  const code = invitation.stdout.match(/Code \(5 min\)  ([\w-]{16})/)![1]
  const matrix = renderUnicodeCompact(origin + '/#pair=' + code, { border: 2 })
  assert.ok(invitation.stdout.replace(/\x1b\[[0-9;]*m/g, '').includes(matrix))
  assert.equal(fs.readFileSync(record, 'utf8'), 'serve --https=443 ' + target)
  const pair = () =>
    new Promise<number>((resolve, reject) => {
      const req = http.request(
        target + '/pair',
        { method: 'POST', headers: { host, origin, 'Content-Type': 'text/plain' } },
        (res) => {
          res.resume()
          resolve(res.statusCode!)
        },
      )
      req.on('error', reject)
      req.end(code)
    })
  assert.equal(await pair(), 200)
  assert.equal(await pair(), 401)
  assert.match(r.invoke('pair', 'devices').stdout, /read chat create decision stop/)
  s.type('\x03')
  await s.exited
  await until(() => fs.readFileSync(state, 'utf8') === 'null')
})

test('matching private background Serve stays intact and redirected startup never logs an invitation', async (t) => {
  const { r, args, route, write, state, record } = await setup(t)
  write(route)
  const proc = spawn(process.execPath, [cli, ...args], { cwd: r.cwd, env: r.env })
  t.after(() => proc.kill())
  let out = ''
  proc.stdout.on('data', (chunk) => (out += chunk))
  await until(() => out.includes('fleet pair --qr'))
  // The gateway is headless. The pairing client's terminal selects the image protocol.
  for (const protocol of ['kitty', 'iterm2']) {
    const terminal = openScreen('node "' + cli + '" pair --qr --allow-all', 90, 24, {
      cwd: r.cwd,
      env: { ...r.env, PI_IMAGE_PROTOCOL: protocol },
    })
    assert.equal(await terminal.exited, 0)
    const raw = terminal.raw()
    assert.match(raw, /Read, Chat, New chats, Decisions, Stop attempts/)
    assert.match(raw, protocol === 'kitty' ? /c=20;iVBORw0KGgo/ : /width=20:iVBORw0KGgo/)
    assert.doesNotMatch(raw, /█|#pair=/)
    assert.match(raw, /^Warning · Full OS account access/)
    assert.ok(raw.indexOf('Agent policy') < raw.indexOf('iVBORw0KGgo'))
  }
  const full = r.invoke('pair', '--qr', '--allow-all')
  assert.equal(full.status, 0, full.stderr)
  assert.match(full.stdout, /Read, Chat, New chats, Decisions, Stop attempts/)
  assert.match(full.stdout, /^Warning · Full OS account access/)
  assert.match(full.stdout, /Tool approvals.*Publish and merge.*Full host shell/)
  assert.match(full.stdout, /Agent policy .*vendors/)
  assert.ok(full.stdout.indexOf('Agent policy') < full.stdout.indexOf('█'))
  const reply = r.invoke('pair', '--qr')
  assert.equal(reply.status, 0, reply.stderr)
  assert.doesNotMatch(reply.stdout, /Trusted devices|Full mobile access|Full OS account|Agent policy/)
  assert.match(reply.stdout, /Status only/)
  assert.match(reply.stdout, /█/)
  const done = once(proc, 'exit')
  proc.kill('SIGTERM')
  await done
  assert.doesNotMatch(out, /Code|█/)
  assert.equal(fs.existsSync(record), false)
  assert.deepEqual(JSON.parse(fs.readFileSync(state, 'utf8')), route)
})

test('Tailscale prerequisites and conflicting or public routes fail before proxy changes', async (t) => {
  const { r, args, route, write, device, status, record } = await setup(t)
  function reject(message: RegExp, ...extra: string[]) {
    const result = r.invoke(...args, ...extra)
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, message)
    assert.equal(fs.existsSync(record), false)
  }
  reject(/Unsupported --allow/, '--allow', 'chat', '--allow-all')
  assert.match(r.invoke('pair', '--allow-all', '--allow', 'chat').stderr, /either --allow or --allow-all/)
  assert.match(r.invoke('serve', '--allow-all').stderr, /Unsupported --allow-all/)
  reject(/--origin/, '--origin', origin)
  assert.match(r.invoke('pair', '--allow', 'create').stderr, /chat,create/)
  write({ ...route, AllowFunnel: { [host + ':443']: true } })
  reject(/Funnel/)
  write({ Foreground: { other: { TCP: { 443: { TCPForward: 'localhost:2222' } } } } })
  reject(/already in use/)
  write({ ...route, Web: { [host + ':443']: { Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' } } } } })
  reject(/already in use/)
  fs.writeFileSync(status, JSON.stringify({ ...device, CertDomains: [] }))
  reject(/HTTPS certificates/)
  fs.writeFileSync(status, JSON.stringify({ ...device, BackendState: 'NeedsLogin' }))
  reject(/tailscale up/)
  fs.writeFileSync(status, JSON.stringify({ ...device, BackendState: 'NeedsMachineAuth' }))
  reject(/administrator/)
  r.stub('tailscale', 'process.exit(1)')
  reject(/Start tailscaled/)
  fs.unlinkSync(r.bin + '/tailscale')
  r.env.PATH = r.bin
  reject(/tailscale.com\/download/)
})

test('a killed gateway releases a temporary Serve session', async (t) => {
  const { r, args, state } = await setup(t)
  const proc = spawn(process.execPath, [cli, ...args], { cwd: r.cwd, env: r.env })
  t.after(() => proc.kill())
  await once(proc.stdout, 'data')
  assert.match(fs.readFileSync(state, 'utf8'), /Foreground/)
  proc.kill('SIGKILL')
  await until(() => fs.readFileSync(state, 'utf8') === 'null', 'Serve cleanup after lost owner')
})

test('pairing refuses a route that became public after startup', async (t) => {
  const { r, args, write, route } = await setup(t)
  write(route)
  const proc = spawn(process.execPath, [cli, ...args], { cwd: r.cwd, env: r.env })
  t.after(() => proc.kill())
  await once(proc.stdout, 'data')
  write({ ...route, AllowFunnel: { [host + ':443']: true } })
  const done = once(proc, 'exit')
  const reply = r.invoke('pair', '--qr')
  assert.notEqual(reply.status, 0)
  assert.doesNotMatch(reply.stdout, /Code|█/)
  assert.match(reply.stderr, /Cannot verify private/)
  await done
})

test('A trusted page is bound to its invitation and grant, independently of listener restarts', async (t) => {
  const { r, args, target, route, write } = await setup(t)
  write(route)
  const a = 'https://a.example.ts.net',
    c = 'https://c.example.ts.net'
  async function start(...pages: string[]) {
    const child = spawn(process.execPath, [cli, ...args, ...pages.flatMap((page) => ['--allow-page-origin', page])], {
      env: r.env,
      cwd: r.cwd,
    })
    t.after(() => {
      child.kill()
    })
    const ready = await Promise.race([once(child.stdout, 'data'), once(child.stderr, 'data')])
    assert.match(String(ready[0]), /Fleet Server/)
    return async () => {
      const done = once(child, 'exit')
      child.kill('SIGTERM')
      await done
    }
  }
  let token = ''
  const identity: Record<string, string> = {}
  function call(
    path: string,
    page: string | undefined,
    body?: unknown,
    extra: Record<string, string> = {},
    method = body ? 'POST' : 'GET',
  ) {
    return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
      const content = typeof body === 'string' ? body : JSON.stringify(body)
      const req = http.request(
        target + path,
        {
          method,
          headers: {
            host,
            ...(page ? { origin: page } : {}),
            ...(token ? { authorization: 'Bearer ' + token } : {}),
            ...identity,
            ...(content
              ? {
                  'content-type': typeof body === 'string' ? 'text/plain' : 'application/json',
                  'content-length': String(Buffer.byteLength(content)),
                }
              : {}),
            ...extra,
          },
        },
        (res) => {
          let result = ''
          res
            .setEncoding('utf8')
            .on('data', (chunk) => {
              result += chunk
            })
            .on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: result }))
        },
      )
      req.on('error', reject)
      req.end(content)
    })
  }
  for (const invalid of [
    'https://*.example.ts.net',
    'https://a.other.ts.net',
    a + '/route',
    'http://a.example.ts.net',
    'https://user@a.example.ts.net',
  ]) {
    assert.match(r.invoke(...args, '--allow-page-origin', invalid).stderr, /exact HTTPS page origin/)
  }
  const stop = await start(a, c, a)
  const policy = (await call('/', undefined)).headers['content-security-policy']
  assert.match(String(policy), /connect-src 'self' https:\/\/\*\.example\.ts\.net;/)
  assert.doesNotMatch(String(policy), /https:\/\/\*\.ts\.net/)
  const pre = (url: string, page = a, method = 'GET', headers = 'Authorization,X-Fleet-Host,X-Fleet-Workspace') =>
    call(
      url,
      page,
      undefined,
      { 'access-control-request-method': method, 'access-control-request-headers': headers },
      'OPTIONS',
    )
  const ok = await pre('/conversations')
  assert.equal(ok.status, 204)
  assert.equal(ok.headers['access-control-allow-origin'], a)
  assert.equal(ok.headers.vary, 'Origin')
  assert.equal(ok.headers['access-control-allow-credentials'], undefined)
  assert.equal((await pre('/pair', c, 'POST', 'content-type')).status, 204)
  for (const page of ['null', 'https://bad.example.ts.net', a + '.evil', a + ':8080']) {
    const response = await pre('/descriptor', page)
    assert.equal(response.status, 403)
    assert.equal(response.headers['access-control-allow-origin'], undefined)
  }
  for (const denied of [
    pre('/actions/pushKey', a, 'POST'),
    pre('/rpc', a, 'POST'),
    pre('/app.js'),
    pre('/conversations', a, 'DELETE'),
    pre('/events', a, 'GET', 'x-wrong'),
  ])
    assert.equal((await denied).status, 403)
  const invite = r.invoke('pair', '--page-origin', a, '--allow', 'read,terminal')
  assert.equal(invite.status, 0, invite.stderr)
  assert.ok(invite.stdout.includes(a))
  assert.match(invite.stdout, /Compromised code.*OS user/)
  const code = invite.stdout.trim().split(' ').at(-1)!
  assert.notEqual(r.invoke('pair', '--page-origin', 'https://bad.example.ts.net').status, 0)
  assert.equal((await call('/pair', c, code)).status, 401)
  assert.equal((await call('/pair', origin, code)).status, 401)
  const paired = await call('/pair', a, code)
  assert.equal(paired.status, 200)
  token = paired.body
  for (const page of [undefined, c, origin]) assert.equal((await call('/descriptor', page)).status, 401)
  assert.equal((await call('/descriptor', a, undefined, { host: 'wrong' })).status, 403)
  const descriptor = JSON.parse((await call('/descriptor', a)).body)
  assert.equal(descriptor.page, a)
  assert.equal(descriptor.origin, origin)
  assert.equal((await call('/terminals', a)).status, 403)
  identity['x-fleet-host'] = descriptor.host
  identity['x-fleet-workspace'] = descriptor.workspace
  assert.equal((await call('/terminals', a, undefined, { 'x-fleet-workspace': 'wrong' })).status, 403)
  assert.equal((await call('/runs', a)).status, 200)
  assert.equal((await call('/actions/projects', a, { branch: '' })).status, 403)
  assert.equal((await call('/events', c)).status, 401)
  assert.equal((await call('/runs', a, undefined, { 'x-fleet-host': 'other' })).status, 403)
  const shell = JSON.parse((await call('/terminals', a, { requestId: crypto.randomUUID() })).body)
  assert.equal(shell.status, 'ready')
  try {
    assert.ok(Number.isSafeInteger(shell.pid) && shell.pid > 0 && alive(shell.pid))
    await stop()
    const privateOnly = await start()
    assert.equal((await call('/descriptor', a)).status, 403)
    assert.notEqual(r.invoke('pair', '--page-origin', a).status, 0)
    assert.ok(r.invoke('pair', 'devices').stdout.includes(descriptor.id))
    await privateOnly()
    const restored = await start(a)
    assert.deepEqual(JSON.parse((await call('/descriptor', a)).body), descriptor)
    const [same] = JSON.parse((await call('/terminals', a)).body).items
    assert.equal(same.pid, shell.pid)
    assert.equal(same.daemonEpoch, shell.daemonEpoch)
    assert.equal(same.terminalId, shell.terminalId)
    const path = '/terminals/' + same.terminalId
    const writer = JSON.parse((await call(path + '/attach', a, { daemonEpoch: same.daemonEpoch })).body)
    assert.equal(writer.status, 'attached')
    assert.equal(r.invoke('pair', 'revoke', descriptor.id).status, 0)
    assert.equal((await call('/terminals', a)).status, 401)
    await restored()
    // Keep the revocation marker available until the detached Daemon observes it.
    await until(() => !alive(shell.pid), 'revoked shell exit after Server shutdown', Boolean, 7000)
  } finally {
    if (alive(shell.pid)) {
      await terminal(r.cwd, { op: 'stop', terminalId: shell.terminalId, daemonEpoch: shell.daemonEpoch }, r.env).catch(
        () => {},
      )
    }
  }
})
