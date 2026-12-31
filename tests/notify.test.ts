import { savedChannel } from '../src/store/notifications.ts'
import { configure, notificationDetails } from '../src/runtime/orchestration/notification-settings.ts'
import { settings } from '../src/store/settings.ts'
import { databaseFile } from '../src/store/db/orchestration-connection.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { pullRequest, followPR, cli, openScreen, repo, testFolder, task, typesKeys, until } from './helpers.ts'
import { edit, read } from '../src/store/store.ts'
import { leave, watch, watched } from '../src/store/presence.ts'
import http from 'node:http'
import { channels } from '../src/integrations/channels.ts'
import { events, listen, news } from '../src/runtime/orchestration/notify.ts'
import { post, noteStalled } from '../src/runtime/orchestration/protocol.ts'
import { away } from '../src/tui/thread.ts'

function run(t: Parameters<typeof repo>[0]) {
  const r = repo(t)
  r.init({ tasks: [task('api'), task('web')] })
  return { r, dir: path.join(r.cwd, '.git/fleet-node', r.call('list')[0].run) }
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

  watch(dir, 'first', process.pid)
  edit(dir, (s) => post(s, 'api', 'user', 'Another question', undefined, 'decision_gate'))
  leave(dir, 'first', process.pid)
  edit(dir, (s) => {
    s.tasks[0].state = 'done'
    post(s, 'api', 'user', 'all done')
  })
  await until(() => sent().length === 3)
  assert.match(sent()[2], /waiting for you\|api: all done/)
  // A marker left by a dashboard that died does not silence the run.
  watch(dir, 'abandoned', 2147483646)
  edit(dir, (s) => post(s, 'api', 'user', 'still here'))
  await until(() => sent().length === 4)
  assert.equal(watched(dir), false)
})

test('a blocked leader is news once, and a user stop is not', (t) => {
  const { dir } = run(t),
    s = read(dir)
  s.leader = {
    id: 'leader',
    state: 'idle',
    attempts: [],
    agent: { tool: 'codex', provider: 'openai', vendor: 'openai' },
  } as any
  const before = structuredClone(s)
  s.leader!.state = 'blocked'
  s.leader!.error = 'Turn budget exhausted'
  assert.deepEqual(news(before, s), {
    event: 'blocked',
    title: 'demo stopped',
    body: 'The leader is blocked: Turn budget exhausted.',
  })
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
  assert.equal(watch(dir, 'first', process.pid), undefined)
  leave(dir, 'first', process.pid)
  const sinceLastVisit = watch(dir, 'second', process.pid)!
  assert.ok(sinceLastVisit >= now)
  leave(dir, 'second', process.pid)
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
    event: 'decision',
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
  assert.deepEqual(news(before, after), { event: 'done', title: 'demo: api finished', body: 'passed 2 files changed' })
  const failed = structuredClone(before)
  post(failed, 'api', 'leader', 'failed exit 1', undefined, 'worker_done', { outcome: 'failed' })
  assert.equal(news(before, failed)!.title, 'demo: api failed')
  const delivered = {
    ...before,
    follow: {
      ...followPR(pullRequest({ url: 'https://github.com/org/repo/pull/1' })),
      phase: 'exhausted' as const,
      rounds: ['a', 'b', 'c'],
    },
  }
  assert.equal(news(before, delivered)!.title, 'demo · PR exhausted')
  assert.equal(news(delivered, delivered), undefined)
  // With that event switched off, work that continues is not news.
  assert.equal(news(before, after, ['decision', 'blocked', 'waiting']), undefined)
})

test('notify feishu saves the webhook for the user, tests it on request and delivers through it', async (t) => {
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
  const previous = savedChannel('feishu').revision
  await configure(['feishu', url], { chat: true })
  await assert.rejects(configure(['test', 'feishu'], { chat: true, revision: previous }), /Destination changed/)
  assert.equal(got.length, 0)
  await assert.rejects(
    configure(['pager', 'x']),
    /Channels: desktop, feishu, dingtalk, wecom, slack, telegram, command, off/,
  )
  await configure(['--channel=feishu', url])
  assert.equal(got.length, 0)
  assert.equal(await configure(['test', 'feishu']), 'Test sent through feishu.')
  await configure(['disable', 'desktop'])
  await configure(['enable', 'feishu'])
  assert.deepEqual(got[0], {
    method: 'POST',
    type: 'application/json',
    body: {
      msg_type: 'text',
      content: { text: 'Fleet · Test notification\nNotifications from Fleet reach you here.' },
    },
  })
  // The address is a secret: only its owner can read the file, and it is never shown whole.
  const file = databaseFile()
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  assert.equal(savedChannel('feishu').enabled, true)
  assert.equal(await configure([]), 'Notifications: feishu · events: decision, blocked, done, waiting, delivery')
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
  await assert.rejects(configure(['test', 'feishu'], { chat: true }), /Only the user/)
  delete process.env.FLEET_ROLE
  assert.match(await configure(['off']), /^Notifications: off/)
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
    assert.match(result.stdout, /Saved channel · slack/)
    assert.equal(savedChannel('slack').enabled, false)
  }
  assert.equal(r.invoke('notify', 'enable', 'slack').status, 0)
  assert.equal(savedChannel('slack').enabled, true)
  assert.equal(r.invoke('notify', 'disable', 'slack').status, 0)
  assert.equal(savedChannel('slack').enabled, false)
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
  assert.notEqual(r.invoke('notify', 'test').status, 0)
  assert.match(r.invoke('notify', 'events', 'decision').stdout, /events: decision/)
  r.env.FLEET_NOTIFY = 'slack:https://[bad]/private-token'
  const status = r.invoke('notify')
  assert.equal(status.status, 0)
  assert.match(status.stdout, /slack \(FLEET_NOTIFY\)/)
  assert.doesNotMatch(status.stdout + status.stderr, /private-token/)
})

test('each chat service gets the message in the shape its webhook expects', (t) => {
  const r = testFolder(t),
    notice = { title: 'Fleet · demo: api finished', body: 'passed' },
    text = 'Fleet · demo: api finished\npassed'
  const sent = (name: string) => {
    const delivery = channels[name].deliver(notice, 'https://example.invalid/hook?key=secret', 'webhook')!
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
  assert.deepEqual(
    JSON.parse(channels.telegram.deliver(notice, bot + '?chat_id=-1001234', 'webhook')!.env!.FLEET_WEBHOOK_BODY),
    {
      chat_id: '-1001234',
      text,
    },
  )
  assert.deepEqual(
    [bot + '?chat_id=42', bot, 'chat 42'].map((target) => channels.telegram.accepts!(target)),
    [true, false, false],
  )
  // Help lists a command for every channel without a second list to keep in step.
  const help = r.invoke('notify', '--help').stdout
  for (const [name, channel] of Object.entries(channels))
    if (channel.needs) assert.ok(help.includes('fleet notify --channel=' + name + ' ' + channel.needs), name)
  for (const action of ['test', 'enable', 'disable']) assert.ok(help.includes('fleet notify ' + action + ' CHANNEL'))
  // The event names in help are written out. This catches a new event that help does not mention.
  assert.ok(help.includes(Object.keys(events).join(', ')))
})

test('/notify keeps edits local until saved, masks webhooks and sends only an explicit test', {
  skip: !typesKeys,
  timeout: 40000,
}, async (t) => {
  const r = testFolder(t)
  r.stub('codex', 'process.exit(1)')
  delete r.env.FLEET_NOTIFY
  const requests: string[] = []
  const server = http
    .createServer((request, reply) => {
      requests.push(request.url!)
      reply.end('ok')
    })
    .listen(0, '127.0.0.1')
  t.after(() => server.close())
  await new Promise((resolve) => server.once('listening', resolve))
  const url = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/private-hook'
  const saved = () => savedChannel('slack')
  const s = openScreen('node "' + cli + '"', 80, 24, { cwd: r.cwd, env: { ...r.env, TERM: 'xterm', NO_COLOR: '1' } })
  t.after(() => s.child.kill())
  await s.see('Ask Fleet anything')
  s.type('/notify\r')
  assert.match(await s.see('Notifications · desktop'), /5 of 5 events enabled/)
  s.type('\r')
  await s.see('Search channels')
  s.type('slack\r')
  await s.see('Webhook URL')
  s.type('\r')
  await s.see('Paste URL')
  s.type('\x1b[200~' + url + '\x1b[201~')
  await s.see('••••')
  assert.equal(saved().configured, false)
  s.type('\r')
  await s.see('Saved channel · slack')
  assert.equal(saved().target, url)
  assert.equal(saved().enabled, false)
  assert.deepEqual(requests, [])
  async function editEvents() {
    s.type('/notify\r')
    await s.see('Notifications · desktop')
    s.type('2\r')
    await s.see('[x] The leader is blocked')
    s.type('\x1b[B\r')
    await s.see('→ 2. [ ] The leader is blocked')
  }
  await editEvents()
  s.type('\x1b')
  await s.see('Ask Fleet anything')
  assert.equal(settings().notify?.events, undefined)
  await editEvents()
  s.type('6')
  await s.see('Saved events')
  const events = ['decision', 'done', 'waiting', 'delivery']
  assert.deepEqual(settings().notify?.events, events)
  async function slack() {
    s.type('/notify\r')
    assert.match(
      await s.see('History'),
      /Channels +Set up, test or pause alerts[\s\S]*Events +Choose when to be notified[\s\S]*History +Check which messages were sent/,
    )
    s.type('1\r')
    await s.see('Search channels')
    s.type('slack\r')
    await s.see('Send test')
  }
  await slack()
  s.type('2\r')
  await s.see('Test sent through slack')
  assert.deepEqual(requests, ['/private-hook'])
  assert.doesNotMatch(s.raw(), /private-hook|private-service-reply/)
  assert.equal(saved().enabled, false)
  await slack()
  s.type('3\r')
  await s.see('Enabled alerts · slack')
  assert.equal(saved().enabled, true)
  assert.equal(savedChannel('desktop').enabled, true)
  await slack()
  s.type('3\r')
  await s.see('Disabled alerts · slack')
  assert.equal(saved().enabled, false)
  assert.equal(saved().target, url)
  await slack()
  s.type('4\r')
  await s.see('Remove slack?')
  s.type('\r')
  await s.see('Ask Fleet anything')
  assert.equal(saved().target, url)
  await slack()
  s.type('4\r')
  await s.see('Remove slack?')
  s.type('\x1b[B\r')
  await s.see('Removed channel · slack')
  assert.equal(saved().configured, false)
  assert.deepEqual(settings().notify?.events, events)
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
  const r = testFolder(t)
  r.stub('codex', 'process.exit(1)')
  r.env.FLEET_NOTIFY = 'off'
  const s = openScreen('node "' + cli + '"', 60, 22, { cwd: r.cwd, env: { ...r.env, TERM: 'xterm', NO_COLOR: '1' } })
  t.after(() => s.child.kill())
  await s.see('Ask Fleet anything')
  s.type('/notify --channel=slack https://example.invalid/private\r')
  await s.see('Saved channel · slack')
  s.type('/notify\r')
  const menu = await s.see('Notifications · off (FLEET_NOTIFY)')
  assert.match(menu, /saved alerts \(desktop\)/)
  assert.doesNotMatch(menu, /Send test|private/)
  await s.see('Set up, test or pause alerts')
  s.type('\x1b[B')
  await s.see('Choose when to be notified')
  s.type('\x1b')
  await s.see('Ask Fleet anything')
  s.type('\x12')
  await s.see('No prompts yet in this chat')
  s.type('\x04')
  assert.equal(await s.exited, 0)
})

test('Channel contacts keep secrets out of previews, reject stale recipients and require a private key', async (t) => {
  const r = testFolder(t)
  const { prepareGroup } = await import('../src/integrations/pr-message.ts')
  const { perform } = await import('../src/runtime/jobs/operations.ts')
  const hook = 'https://open.feishu.cn/open-apis/bot/v2/hook/private-bot-secret'
  const group = () => notificationDetails().destinations.find((g) => g.channel === 'feishu')!
  const revision = () => group().revision
  const change = (action: string, ...args: string[]) => configure([action, 'feishu', ...args], { revision: revision() })
  await change('save', 'https://untrusted.example/')
  await assert.rejects(change('save-member', 'Ada', 'ou_1'), /valid/)
  await change('save', hook)
  const first = revision()
  await assert.rejects(change('save-member', 'all', 'ou_x'), /name/)
  await assert.rejects(change('save-member', '老王', 'invalid'), /member ID/)
  await change('save-member', '老王', 'ou_secret')
  await assert.rejects(configure(['remove', 'feishu'], { revision: first }), /changed/)
  const preview = await perform({ op: 'notify', args: { preview: true }, dir: '' } as Parameters<typeof perform>[0])
  assert.match(JSON.stringify(preview), /老王/)
  assert.doesNotMatch(JSON.stringify(preview), /private-bot-secret|ou_secret/)
  assert.throws(() => prepareGroup('feishu', ['老王'], 'test', { FLEET_FEISHU_WEBHOOK: hook }), /aliases/)
  const send = prepareGroup('feishu', ['老王'], 'test', {})
  await change('save-member', '老王', 'ou_new')
  let sent = 0
  assert.match(
    await send(async () => {
      sent++
      return Response.json({ code: 0 })
    }),
    /changed/,
  )
  assert.equal(sent, 0)
  const key = path.join(r.tmp, '.coding-fleet/credentials/notify.key')
  assert.equal(fs.statSync(key).mode & 0o777, 0o600)
  for (const file of [databaseFile(), databaseFile() + '-wal']) {
    if (fs.existsSync(file)) assert.ok(!fs.readFileSync(file).includes('private-bot-secret'))
  }
  fs.chmodSync(key, 0o644)
  assert.throws(() => prepareGroup('feishu', ['老王'], 'test', {}), /credential/)
  fs.chmodSync(key, 0o600)
  fs.renameSync(key, key + '.bak')
  await assert.rejects(change('save', hook), /credential/)
  assert.equal(fs.existsSync(key), false)
  fs.renameSync(key + '.bak', key)
  await change('remove-member', '老王')
  assert.deepEqual(group().aliases, [])
  await change('save-member', '李', 'ou_b')
  await change('remove')
  await change('save', hook)
  assert.deepEqual(group().aliases, [])
  process.env.FLEET_ROLE = 'leader'
  try {
    await assert.rejects(change('remove'), /Only the user/)
    await assert.rejects(
      perform({ op: 'notify', args: { preview: true }, dir: '' } as Parameters<typeof perform>[0]),
      /Only the user/,
    )
  } finally {
    delete process.env.FLEET_ROLE
  }
})

test('/notify configures a PR group, member and explicit test without showing raw data', {
  skip: !typesKeys,
  timeout: 45000,
}, async (t) => {
  const r = testFolder(t)
  r.stub('codex', 'process.exit(1)')
  delete r.env.FLEET_NOTIFY
  const hook = 'https://open.feishu.cn/open-apis/bot/v2/hook/hidden-group-token'
  const mock = path.join(r.tmp, 'group.cjs')
  const log = path.join(r.tmp, 'group-log')
  fs.writeFileSync(
    mock,
    `global.fetch=async(url,request)=>{
    if(url!==${JSON.stringify(hook)}) throw Error('wrong group')
    require('fs').appendFileSync(${JSON.stringify(log)},request.body+'\\n')
    return Response.json({code:0,msg:'private-response'})
  }`,
  )
  const s = openScreen('node "' + cli + '"', 90, 26, {
    cwd: r.cwd,
    env: { ...r.env, TERM: 'xterm', NO_COLOR: '1', NODE_OPTIONS: '--require "' + mock + '"' },
  })
  t.after(() => s.child.kill())
  await s.see('Ask Fleet anything')
  async function open(index: string) {
    s.type('/notify\r')
    await s.see('History')
    s.type(index + '\r')
  }
  await open('1')
  await s.see('Search channels')
  s.type('feishu\r')
  await s.see('Webhook URL')
  s.type('\r')
  await s.see('Paste URL')
  s.type('\x1b[200~' + hook + '\x1b[201~')
  await s.see('••••')
  s.type('\r')
  await s.see('Saved channel · feishu')
  await open('1')
  await s.see('Search channels')
  s.type('feishu\r')
  await s.see('Choose who you can @mention')
  s.type('2\r')
  await s.see('Add contact')
  s.type('\r')
  await s.see('Name without @')
  s.type('老王\r')
  await s.see('Paste member ID')
  s.type('ou_private123\r')
  await s.see('Saved contact · 老王')
  assert.equal(fs.existsSync(log), false)
  await open('1')
  await s.see('Search channels')
  s.type('feishu\r')
  await s.see('Send test')
  s.type('3\r')
  await s.see('Test sent through feishu')
  await open('3')
  await s.see('sent · feishu · Test')
  assert.doesNotMatch(s.raw(), /hidden-group-token|ou_private123|private-response/)
  const sent = fs.readFileSync(log, 'utf8').trim().split('\n')
  assert.equal(sent.length, 1)
  assert.doesNotMatch(sent[0], /ou_private123/)
  s.type('\x1b')
  await s.see('Ask Fleet anything')
  s.type('\x04')
  assert.equal(await s.exited, 0)
})

test('alert history distinguishes bot rejection from uncertain delivery and keeps revoked commands stopped', async (t) => {
  const { dir } = run(t)
  const { deliveryHistory, beginDelivery } = await import('../src/store/notifications.ts')
  const { prepareLocalNotice, deliverNotice } = await import('../src/runtime/orchestration/notify.ts')
  const server = http
    .createServer((request, response) => {
      if (request.url === '/uncertain') response.statusCode = 503
      response.end('{"code":7,"msg":"private-reply"}')
    })
    .listen(0, '127.0.0.1')
  t.after(() => server.close())
  await new Promise((resolve) => server.once('listening', resolve))
  delete process.env.FLEET_NOTIFY
  t.after(() => {
    process.env.FLEET_NOTIFY = 'off'
  })
  const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port
  await configure(['feishu', base + '/reject'], { chat: true })
  assert.match(await configure(['test', 'feishu'], { chat: true }), /Test failed/)
  assert.equal(deliveryHistory()[0].outcome, 'failed')
  await configure(['feishu', base + '/uncertain'], { chat: true })
  assert.match(await configure(['test', 'feishu'], { chat: true }), /Test unconfirmed/)
  await configure(['disable', 'desktop'])
  await configure(['enable', 'feishu'])
  const notice = { event: 'waiting', title: 'private-title', body: 'private-message' }
  deliverNotice(notice, 'demo', dir)
  await configure(['feishu', base + '/reject'], { chat: true })
  deliverNotice(notice, 'demo', dir)
  await until(() => deliveryHistory()[0]?.outcome === 'failed', 'rejected alert')
  assert.deepEqual(
    deliveryHistory().map((row) => row.outcome),
    ['failed', 'unconfirmed', 'unconfirmed', 'failed'],
  )
  assert.doesNotMatch(JSON.stringify(deliveryHistory()), /private|127\.0\.0\.1/)
  await configure(['command', 'exit 0'], { chat: true })
  await configure(['enable', 'command'])
  const send = prepareLocalNotice('command', notice, read(dir))
  await configure(['off'], { chat: true })
  assert.match(await send(), /failed: local command changed/)
  await configure(['enable', 'command'])
  const pending = prepareLocalNotice('command', notice, read(dir))
  await configure(['remove', 'command'])
  await configure(['command', 'exit 0'])
  await configure(['enable', 'command'])
  assert.match(await pending(), /failed: local command changed/)
  for (let i = 0; i < 101; i++) beginDelivery('desktop', 'Test')
  assert.equal(deliveryHistory().length, 100)
})

test('channels fan out independently, test while paused and reject stale channel actions', async (t) => {
  const r = testFolder(t)
  const { deliverNotice } = await import('../src/runtime/orchestration/notify.ts')
  const { deliveryHistory } = await import('../src/store/notifications.ts')
  const hits: string[] = []
  const server = http
    .createServer((req, res) => {
      hits.push(req.url!)
      res.end(req.url === '/feishu' ? '{"code":7}' : 'ok')
    })
    .listen(0, '127.0.0.1')
  t.after(() => {
    server.close()
    process.env.FLEET_NOTIFY = 'off'
  })
  await new Promise((resolve) => server.once('listening', resolve))
  const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port
  const act = (name: string, action: string, ...args: string[]) =>
    configure([action, name, ...args], { revision: savedChannel(name).revision })
  await act('desktop', 'disable')
  await act('feishu', 'save', base + '/feishu')
  await act('slack', 'save', base + '/private')
  const stale = savedChannel('slack').revision
  await act('slack', 'save', base + '/slack')
  for (const action of ['enable', 'remove', 'test'])
    await assert.rejects(configure([action, 'slack'], { revision: stale }), /changed/)
  assert.doesNotMatch(JSON.stringify(notificationDetails()), /127\.0\.0\.1|private/)
  process.env.FLEET_NOTIFY = 'off'
  await act('slack', 'test')
  assert.deepEqual(hits, ['/slack'])
  assert.equal(savedChannel('slack').enabled, false)
  await act('feishu', 'enable')
  await act('slack', 'enable')
  const notify = () => deliverNotice({ event: 'waiting', title: 'Alert', body: 'hello' }, 'demo', r.cwd)
  notify()
  assert.equal(deliveryHistory().length, 1)
  await configure(['events', 'decision'])
  process.env.FLEET_NOTIFY = 'slack:' + base + '/override'
  notify()
  delete process.env.FLEET_NOTIFY
  notify()
  assert.equal(deliveryHistory().length, 1)
  await configure(['events', 'waiting'])
  notify()
  await until(() => deliveryHistory().filter((row) => row.outcome !== 'unconfirmed').length === 3)
  assert.deepEqual(hits.slice(1).sort(), ['/feishu', '/slack'])
  assert.deepEqual(
    deliveryHistory().map((row) => row.outcome),
    ['sent', 'failed', 'sent'],
  )
  await act('feishu', 'disable')
  notify()
  await until(() => deliveryHistory().length === 4 && deliveryHistory()[0].outcome === 'sent')
  assert.deepEqual(hits.slice(3), ['/slack'])
  assert.equal(savedChannel('feishu').target, base + '/feishu')
  await act('feishu', 'remove')
  assert.equal(savedChannel('slack').enabled, true)
  assert.equal(savedChannel('feishu').configured, false)
  await act('command', 'save', 'exit 0')
  await act('command', 'enable')
  await configure(['enable', 'desktop'], { chat: true })
  assert.equal(savedChannel('slack').enabled, true)
  assert.equal(savedChannel('command').enabled, true)
  await configure(['off'])
  assert.equal(savedChannel('command').enabled, false)
  assert.equal(savedChannel('slack').enabled, false)
  assert.equal(savedChannel('slack').target, base + '/slack')
  assert.equal(savedChannel('desktop').enabled, false)
})

test('one bot URL serves both alerts and PR requests through every entry point', async (t) => {
  testFolder(t)
  const hook = 'https://open.feishu.cn/open-apis/bot/v2/hook/private'
  const act = (action: string, ...args: string[]) =>
    configure([action, 'feishu', ...args], { revision: savedChannel('feishu').revision })
  await act('save', hook)
  await act('save-member', 'Ada', 'ou_1')
  await act('enable')
  await configure(['--channel=feishu', hook + '2'])
  assert.equal(savedChannel('feishu').enabled, true)
  await act('disable')
  await assert.rejects(act('save', 'https://untrusted.example/'), /supported bot URL/)
  const { prepareGroup } = await import('../src/integrations/pr-message.ts')
  const send = prepareGroup('feishu', ['Ada'], 'review', {})
  let reached = ''
  await send(async (url) => {
    reached = String(url)
    return Response.json({ code: 0 })
  })
  assert.equal(reached, hook + '2')
  assert.equal(savedChannel('feishu').target, reached)
  assert.equal(savedChannel('feishu').enabled, false)
  await act('remove')
  assert.deepEqual(savedChannel('feishu').members, {})
  assert.equal(savedChannel('feishu').configured, false)
})
