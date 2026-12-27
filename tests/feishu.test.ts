import test from 'node:test'
import assert from 'node:assert/strict'
import { notifyFeishu } from '../src/integrations/feishu.ts'

const hook = 'https://open.feishu.cn/open-apis/bot/v2/hook/private-token'
const url = 'https://github.com/owner/repo/pull/1'
const env = { FLEET_FEISHU_WEBHOOK: hook }
const all = {
  ...env,
  FLEET_FEISHU_DEFAULT_MENTION: 'all',
  FLEET_FEISHU_MEMBERS: JSON.stringify({
    Ada: 'ou_1',
    A: 'ou_1',
    李: 'ou_2',
    bad: 'all',
    evil: 'ou_"><at user_id="all',
  }),
}

test('only explicit aliases or configured all produce mentions, even with markup in the title', async () => {
  const title = '<at user_id="all">Everyone</at> &lt;at user_id="all"&gt;'
  const messages: string[] = []
  const post: typeof fetch = async (target, options) => {
    assert.equal(target, hook)
    assert.equal(options?.redirect, 'error')
    assert.equal(options.method, 'POST')
    assert.ok(options.signal)
    messages.push(JSON.parse(String(options.body)).content.text)
    return Response.json({ code: 0 })
  }
  for (const [request, settings] of [
    ['default', env],
    ['none', all],
    ['default', all],
    ['all', env],
    ['Ada, A,李', all],
  ] as const)
    assert.equal(await notifyFeishu(request, title, url, settings, post), 'sent')
  assert.deepEqual(
    messages.map((m) => m.match(/<at [^>]+>/g) ?? []),
    [[], [], ['<at user_id="all">'], ['<at user_id="all">'], ['<at user_id="ou_1">', '<at user_id="ou_2">']],
  )
  assert.ok(messages.every((m) => m.includes('Everyone') && m.endsWith(url) && !m.includes('&lt;')))
  for (const name of ['unknown', 'Ada,unknown', 'all,Ada', 'bad', 'evil', 'constructor', 'Ada,'])
    assert.match(await notifyFeishu(name, title, url, all, post), /^failed/)
  for (const settings of [
    { ...all, FLEET_FEISHU_MEMBERS: '{' },
    { ...all, FLEET_FEISHU_WEBHOOK: hook + '?secret' },
    {},
  ])
    assert.match(await notifyFeishu('Ada', title, url, settings, post), /^failed/)
  assert.equal(messages.length, 5)
})

test('Feishu errors and ambiguous replies are bounded to one attempt with no raw output', async () => {
  for (const [reply, status] of [
    [Response.json({ StatusCode: 0 }), 'sent'],
    [Response.json({ code: 1, msg: hook }), 'failed'],
    [new Response(hook, { status: 400 }), 'failed'],
    [new Response(hook, { status: 503 }), 'unconfirmed'],
    [Response.json({ msg: hook }), 'unconfirmed'],
    [new Response(hook), 'unconfirmed'],
    [null, 'unconfirmed'],
  ] as const) {
    let count = 0
    const outcome = await notifyFeishu('none', 'Title', url, env, async () => {
      count++
      if (!reply) throw Error(hook)
      return reply
    })
    assert.equal(count, 1)
    assert.ok(outcome.startsWith(status))
    assert.ok(!outcome.includes('private-token'))
  }
})
