import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { cli, openScreen, repo, task, typesKeys, until } from './helpers.ts'
import { edit, read } from '../src/store/store.ts'
import { lastSeen, watch } from '../src/store/presence.ts'
import http from 'node:http'
import { channels } from '../src/orchestration/channels.ts'
import { choice, configure, events, listen, news } from '../src/orchestration/notify.ts'
import { post, noteStalled } from '../src/orchestration/protocol.ts'
import { away } from '../src/tui/thread.ts'

function run(t: Parameters<typeof repo>[0]) {
  const r = repo(t),
    home = process.env.HOME
  // Settings are read from the home directory. Each test gets its own.
  process.env.HOME = r.tmp
  t.after(() => {
    process.env.HOME = home
  })
  r.init({ tasks: [task('api'), task('web')] })
  return { r, dir: path.join(r.cwd, '.git/fleet-node', r.call('list')[0].fleet) }
}

test('a notification is sent when the run waits for the user, and never while a dashboard is open', async (t) => {
  const { r, dir } = run(t),
    out = path.join(r.tmp, 'sent'),
    hacked = path.join(r.tmp, 'hacked')
  process.env.FLEET_NOTIFY =
    'printf "%s|%s|%s\\n" "$FLEET_NOTIFY_TITLE" "$FLEET_NOTIFY_BODY" "$FLEET_NOTIFY_RUN" >> "' + out + '"'
  const stop = listen()
  t.after(() => {
    stop()
    process.env.FLEET_NOTIFY = 'off'
  })
  // The shell creates the file before it writes the line. Only a written line counts.
  const sent = () => (fs.existsSync(out) ? fs.readFileSync(out, 'utf8').split('\n').filter(Boolean) : [])

  // The text of a message is data. It must not run as part of the command.
  edit(dir, (s) =>
    post(s, 'api', 'user', 'done $(touch "' + hacked + '") `touch "' + hacked + '"`', undefined, 'message'),
  )
  await until(() => sent().length === 1)
  assert.equal(
    sent()[0],
    'Fleet · demo is waiting for you|api: done $(touch "' + hacked + '") `touch "' + hacked + '"`|demo',
  )
  assert.equal(fs.existsSync(hacked), false)

  // Work in progress is not news. A question is, whatever else is running.
  edit(dir, (s) => {
    s.tasks[0].state = 'running'
    post(s, 'web', 'user', 'halfway')
  })
  edit(dir, (s) => post(s, 'api', 'user', 'Use Postgres?', undefined, 'decision_gate'))
  await until(() => sent().length === 2)
  assert.match(sent()[1], /^Fleet · demo needs your decision\|api: Use Postgres\?\|demo$/)

  const close = watch(dir)
  edit(dir, (s) => post(s, 'api', 'user', 'Another question', undefined, 'decision_gate'))
  close()
  edit(dir, (s) => {
    s.tasks[0].state = 'done'
    post(s, 'api', 'user', 'all done')
  })
  await until(() => sent().length === 3)
  assert.match(sent()[2], /waiting for you\|api: all done/)
  // A marker left by a dashboard that died does not silence the run.
  fs.writeFileSync(path.join(dir, 'viewer.2147483646'), '')
  edit(dir, (s) => post(s, 'api', 'user', 'still here'))
  await until(() => sent().length === 4)
  assert.equal(fs.existsSync(path.join(dir, 'viewer.2147483646')), false)
})

test('a blocked leader is news once, and a user stop is not', (t) => {
  const { dir } = run(t),
    s = read(dir)
  s.leader = {
    id: 'leader',
    state: 'idle',
    runs: [],
    agent: { tool: 'codex', provider: 'openai', vendor: 'openai' },
  } as any
  const before = structuredClone(s)
  s.leader!.state = 'blocked'
  s.leader!.error = 'Turn budget exhausted'
  assert.deepEqual(news(before, s), { title: 'demo stopped', body: 'The leader is blocked: Turn budget exhausted.' })
  assert.equal(news(s, s), undefined)
  s.leader!.error = 'user_stopped'
  assert.equal(news(before, s), undefined)
})

test('the away summary covers what changed since the run was last on screen', (t) => {
  const { dir } = run(t),
    hour = 3600000,
    now = Date.now()
  const since = now - 3 * hour - 20 * 60000
  // Never seen, or nothing happened: there is nothing to say.
  assert.equal(away(undefined, read(dir), now), undefined)
  assert.equal(away(since, read(dir), now), undefined)
  edit(dir, (s) => {
    s.tasks[0].state = 'done'
    s.tasks[1].state = 'running'
    post(s, 'api', 'leader', 'passed report', undefined, 'worker_done')
    post(s, 'leader', 'user', 'api is in')
  })
  const block = away(since, read(dir), now + 1000)!
  assert.equal(block.head, 'While you were away · 3h 20m')
  assert.deepEqual(
    block.body.split('\n').map((line) => line.replace(/\s+/, ' ')),
    ['Reported api done', 'Working web'],
  )
  // Back within a minute is not away.
  assert.equal(away(Date.now() - 30000, read(dir)), undefined)
  // A dashboard records the visit when it opens and when it leaves.
  assert.equal(lastSeen(dir), undefined)
  const leave = watch(dir),
    opened = lastSeen(dir)!
  assert.ok(opened >= now - 1000)
  leave()
  assert.ok(lastSeen(dir)! >= opened)
})

test('checks under way are work in progress, and ones that died are reported to the leader once', (t) => {
  const { dir } = run(t),
    now = Date.now()
  edit(dir, (s) => {
    s.tasks[0].state = 'passed'
    s.tasks[0].checking = {
      id: 'checks-1',
      commit: s.base,
      owner: process.pid,
      startedAt: new Date().toISOString(),
      checks: [],
    }
    post(s, 'leader', 'user', 'checks are running')
  })
  const block = away(now - 2 * 3600000, read(dir), now + 1000)!
  assert.match(block.body, /Working\s+api/)
  assert.doesNotMatch(block.body, /Nothing is running/)
  edit(dir, (s) => {
    noteStalled(s)
    assert.equal(
      s.mail!.some((m) => m.kind === 'stalled'),
      false,
    )
    s.tasks[0].checking!.owner = 99999999
    noteStalled(s)
    noteStalled(s)
  })
  const told = read(dir).mail!.filter((m) => m.kind === 'stalled')
  assert.equal(told.length, 1)
  assert.deepEqual([told[0].from, told[0].to], ['api', 'leader'])
  assert.match(told[0].body, /fleet recover api, then fleet finish api/)
})

test('PR permission previews stay inside Fleet even when away alerts use another group', (t) => {
  const { dir } = run(t)
  const before = read(dir),
    after = structuredClone(before)
  const preview = 'feishu · @Ada · https://github.com/org/private/pull/42 · Private title'
  const gate = post(after, 'leader', 'user', preview, 'turn', 'decision_gate', {
    permission: true,
    key: 'pr-notify:42',
  })
  assert.deepEqual(news(before, after), {
    title: 'demo needs your decision',
    body: 'leader: Review the pending permission in Fleet.',
  })
  assert.equal(news(before, after, ['waiting']), undefined)
  assert.equal(gate.body, preview)
})

test('a finished task is announced, and the user chooses which events are', (t) => {
  const { dir } = run(t),
    before = read(dir),
    after = structuredClone(before)
  after.tasks[1].state = 'running'
  post(after, 'api', 'leader', 'passed 2 files changed', undefined, 'worker_done', { outcome: 'succeeded' })
  assert.deepEqual(news(before, after), { title: 'demo: api finished', body: 'passed 2 files changed' })
  const failed = structuredClone(before)
  post(failed, 'api', 'leader', 'failed exit 1', undefined, 'worker_done', { outcome: 'failed' })
  assert.equal(news(before, failed)!.title, 'demo: api failed')
  const delivered = {
    ...before,
    follow: { url: 'https://github.com/org/repo/pull/1', phase: 'exhausted', rounds: ['a', 'b', 'c'] },
  }
  assert.equal(news(before, delivered)!.title, 'demo · PR exhausted')
  assert.equal(news(delivered, delivered), undefined)
  // With that event switched off, work that continues is not news.
  assert.equal(news(before, after, ['decision', 'blocked', 'waiting']), undefined)
})

test('notify feishu saves the webhook for the user, tests it at once and delivers through it', async (t) => {
  const { r, dir } = run(t),
    got: { method?: string; type?: string; body: any }[] = []
  const server = http
    .createServer((request, reply) => {
      let text = ''
      request
        .on('data', (chunk) => {
          text += chunk
        })
        .on('end', () => {
          got.push({ method: request.method, type: request.headers['content-type'], body: JSON.parse(text) })
          reply.end('{"code":0,"msg":"success"}')
        })
    })
    .listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  const url =
    'http://127.0.0.1:' + (server.address() as { port: number }).port + '/open-apis/bot/v2/hook/secret-token-1234'
  delete process.env.FLEET_NOTIFY
  const stop = listen()
  t.after(() => {
    stop()
    server.close()
    process.env.FLEET_NOTIFY = 'off'
  })

  for (const invalid of ['not an address', 'https://['])
    await assert.rejects(configure(['feishu', invalid]), /Use: notify --channel=feishu URL/)
  const previous = choice()
  await configure(['feishu', url], { chat: true })
  await assert.rejects(configure(['test'], { chat: true, expected: previous }), /Destination changed/)
  assert.equal(got.length, 0)
  await assert.rejects(
    configure(['pager', 'x']),
    /Channels: desktop, feishu, dingtalk, wecom, slack, telegram, command, off/,
  )
  assert.equal(
    await configure(['--channel=feishu', url]),
    'Saved. Test sent through feishu. Answer: {"code":0,"msg":"success"}',
  )
  assert.deepEqual(got[0], {
    method: 'POST',
    type: 'application/json',
    body: {
      msg_type: 'text',
      content: { text: 'Fleet · Test notification\nNotifications from Fleet reach you here.' },
    },
  })
  // The address is a secret: only its owner can read the file, and it is never shown whole.
  const file = path.join(r.tmp, '.coding-fleet/settings.json')
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { notify: { channel: 'feishu', target: url } })
  assert.match(
    await configure([]),
    /^Notifications: feishu http:\/\/127\.0\.0\.1:\d+\/…1234 \(saved\) · events: decision, blocked, done, waiting, delivery$/,
  )

  edit(dir, (s) => {
    s.tasks[1].state = 'running'
    post(s, 'api', 'leader', 'passed api is in', undefined, 'worker_done', { outcome: 'succeeded' })
  })
  await until(() => got.length === 2)
  assert.equal(got[1].body.content.text, 'Fleet · demo: api finished\npassed api is in')

  assert.match(await configure(['events', 'decision,blocked']), /events: decision, blocked$/)
  edit(dir, (s) => post(s, 'web', 'leader', 'passed web is in', undefined, 'worker_done', { outcome: 'succeeded' }))
  await assert.rejects(configure(['events', 'everything']), /Events: decision, blocked, done, waiting/)
  // An agent cannot redirect the user's notifications.
  process.env.FLEET_ROLE = 'leader'
  await assert.rejects(configure(['off']), /Only the user/)
  await assert.rejects(configure(['test'], { chat: true }), /Only the user/)
  delete process.env.FLEET_ROLE
  assert.match(await configure(['off']), /^Notifications: off \(saved\)/)
  edit(dir, (s) => post(s, 'api', 'user', 'Use Postgres?', undefined, 'decision_gate'))
  await new Promise((resolve) => setTimeout(resolve, 400))
  assert.equal(got.length, 2)
  // The same settings from the command line. FLEET_NOTIFY in a shell wins over what is saved.
  assert.match(r.invoke('notify').stdout, /^Notifications: off \(FLEET_NOTIFY\)/)
  assert.match(r.invoke('notify', '--help').stdout, /fleet notify --channel=feishu URL/)
})

test('notify accepts channel flags in the CLI and dashboard without confusing actions with channels', async (t) => {
  const { r } = run(t)
  r.env.FLEET_NOTIFY = 'off'
  for (const args of [['--channel=slack'], ['--channel', 'slack'], ['slack']]) {
    const result = r.invoke('notify', ...args, 'https://example.invalid/webhook')
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /Nothing was sent/)
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(r.tmp, '.coding-fleet/settings.json'), 'utf8')).notify.channel,
      'slack',
    )
  }
  assert.match(await configure(['--channel', 'off']), /Notifications: off/)
  await assert.rejects(configure(['--channel=test']), /Channels:/)
  await assert.rejects(configure(['test', '--channel=slack']), /one channel/)
  for (const args of [
    ['--channel=events'],
    ['--channel=foo'],
    ['--channel=feishu', '--channel=off'],
    ['test', '--channel=off'],
    ['--channel=feishu'],
  ])
    assert.notEqual(r.invoke('notify', ...args).status, 0)
  assert.match(r.invoke('notify', 'test').stdout, /Nothing was sent/)
  assert.match(r.invoke('notify', 'events', 'decision').stdout, /events: decision/)
  r.env.FLEET_NOTIFY = 'slack:https://[bad]/private-token'
  const status = r.invoke('notify')
  assert.equal(status.status, 0)
  assert.match(status.stdout, /slack \(invalid URL\) \(FLEET_NOTIFY\)/)
  assert.doesNotMatch(status.stdout + status.stderr, /private-token/)
})

test('each chat service gets the message in the shape its webhook expects', (t) => {
  const r = repo(t),
    notice = { title: 'Fleet · demo: api finished', body: 'passed' },
    text = 'Fleet · demo: api finished\npassed'
  const sent = (name: string) => {
    const delivery = channels[name].deliver(notice, 'https://example.invalid/hook?key=secret')!
    assert.equal(delivery.env!.FLEET_WEBHOOK_URL, 'https://example.invalid/hook?key=secret')
    // The address is a secret. It must not appear in the argument list, which other users can read.
    assert.ok(delivery.args.every((arg) => !arg.includes('secret')))
    assert.equal(delivery.env!.NODE_USE_ENV_PROXY, '1')
    return JSON.parse(delivery.env!.FLEET_WEBHOOK_BODY)
  }
  assert.deepEqual(sent('feishu'), { msg_type: 'text', content: { text } })
  assert.deepEqual(sent('dingtalk'), { msgtype: 'text', text: { content: text } })
  assert.deepEqual(sent('wecom'), { msgtype: 'text', text: { content: text } })
  assert.deepEqual(sent('slack'), { text })
  // Telegram wants the chat in the body. It comes from the address, which must name one.
  const bot = 'https://api.telegram.org/bot123:secret/sendMessage'
  assert.deepEqual(JSON.parse(channels.telegram.deliver(notice, bot + '?chat_id=-1001234')!.env!.FLEET_WEBHOOK_BODY), {
    chat_id: '-1001234',
    text,
  })
  assert.deepEqual(
    [bot + '?chat_id=42', bot, 'chat 42'].map((target) => channels.telegram.accepts!(target)),
    [true, false, false],
  )
  // Help lists a command for every channel without a second list to keep in step.
  const help = r.invoke('notify', '--help').stdout
  for (const [name, channel] of Object.entries(channels))
    assert.ok(
      help.includes('fleet notify ' + (name === 'off' ? '' : '--channel=') + name + ' ' + (channel.needs ?? '')),
      name,
    )
  // The event names in help are written out. This catches a new event that help does not mention.
  assert.ok(help.includes(Object.keys(events).join(', ')))
})

test('/notify keeps edits local until saved, masks webhooks and sends only an explicit test', {
  skip: !typesKeys,
  timeout: 40000,
}, async (t) => {
  const r = repo(t)
  r.stub('codex', 'process.exit(1)')
  delete r.env.FLEET_NOTIFY
  const requests: string[] = []
  const server = http
    .createServer((request, reply) => {
      requests.push(request.url!)
      reply.end('private-service-reply')
    })
    .listen(0, '127.0.0.1')
  t.after(() => server.close())
  await new Promise((resolve) => server.once('listening', resolve))
  const url = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/private-hook'
  const file = path.join(r.tmp, '.coding-fleet/settings.json')
  const saved = () => JSON.parse(fs.readFileSync(file, 'utf8')).notify
  const s = openScreen('node "' + cli + '"', 80, 24, { cwd: r.cwd, env: { ...r.env, TERM: 'xterm', NO_COLOR: '1' } })
  t.after(() => s.child.kill())
  await s.see('Ask Fleet anything')
  s.type('/notify\r')
  assert.match(await s.see('Notifications · desktop (default)'), /decision, blocked, done, waiting, delivery/)
  s.type('\r')
  await s.see('Search channels')
  s.type('slack\r')
  await s.see('Paste URL')
  s.type('\x1b[200~' + url + '\x1b[201~')
  await s.see('••••')
  assert.equal(fs.existsSync(file), false)
  s.type('\r')
  await s.see('Saved channel · slack')
  assert.deepEqual(saved(), { channel: 'slack', target: url })
  assert.deepEqual(requests, [])
  async function editEvents() {
    s.type('/notify\r')
    await s.see('Notifications · slack (saved)')
    s.type('2\r')
    await s.see('[x] blocked')
    s.type('\x1b[B\r')
    await s.see('→ 2. [ ] blocked')
  }
  await editEvents()
  s.type('\x1b')
  await s.see('Ask Fleet anything')
  assert.equal(saved().events, undefined)
  await editEvents()
  s.type('6')
  await s.see('Saved events')
  const events = ['decision', 'done', 'waiting', 'delivery']
  assert.deepEqual(saved(), { channel: 'slack', target: url, events })
  s.type('/notify\r')
  await s.see('Send test')
  s.type('3\r')
  await s.see('Test sent through slack')
  assert.deepEqual(requests, ['/private-hook'])
  assert.doesNotMatch(s.raw(), /private-hook|private-service-reply/)
  async function turnOff() {
    s.type('/notify\r')
    await s.see('Turn off notifications')
    s.type('4\r')
    await s.see('Turn off saved notifications?')
  }
  await turnOff()
  s.type('\r')
  await s.see('Ask Fleet anything')
  assert.equal(saved().target, url)
  await turnOff()
  s.type('\x1b[B\r')
  await s.see('Saved channel · off')
  assert.deepEqual(saved(), { channel: 'off', events })
  s.type('/notify\r')
  assert.doesNotMatch(await s.see('Notifications · off (saved)'), /Send test|Turn off/)
  s.type('\x1b')
  await s.see('Ask Fleet anything')
  s.type('\x12')
  await s.see('No prompts yet in this chat')
  s.type('\x04')
  assert.equal(await s.exited, 0)
  assert.deepEqual(r.call('list'), [])
})

test('/notify distinguishes the environment override from the saved destination and skips prompt history', {
  skip: !typesKeys,
  timeout: 30000,
}, async (t) => {
  const r = repo(t)
  r.stub('codex', 'process.exit(1)')
  r.env.FLEET_NOTIFY = 'off'
  const s = openScreen('node "' + cli + '"', 60, 22, { cwd: r.cwd, env: { ...r.env, TERM: 'xterm', NO_COLOR: '1' } })
  t.after(() => s.child.kill())
  await s.see('Ask Fleet anything')
  s.type('/notify --channel=slack https://example.invalid/private\r')
  await s.see('Saved channel · slack')
  s.type('/notify\r')
  const menu = await s.see('Notifications · off (FLEET_NOTIFY)')
  assert.match(menu, /saved channel \(slack\)/)
  assert.doesNotMatch(menu, /Send test|private/)
  s.type('\x1b')
  await s.see('Ask Fleet anything')
  s.type('\x12')
  await s.see('No prompts yet in this chat')
  s.type('\x04')
  assert.equal(await s.exited, 0)
})
