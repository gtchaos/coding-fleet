import test from 'node:test'
import assert from 'node:assert/strict'
import { prepareGroup } from '../src/integrations/pr-message.ts'

const text = 'PR review requested: Title\nhttps://github.com/owner/repo/pull/1'
const hook = 'https://open.feishu.cn/open-apis/bot/v2/hook/private-token'
const bots = [
  [
    'feishu',
    hook,
    'ou_Ada',
    { code: 0 },
    { msg_type: 'text', content: { text: '<at user_id="ou_Ada">Reviewer</at>\n' + text } },
  ],
  ['slack', 'https://hooks.slack.com/services/T00/B00/secret', 'U123ABC', 'ok', { text: '<@U123ABC>\n' + text }],
  [
    'telegram',
    'https://api.telegram.org/bot123:secret/sendMessage?chat_id=-123',
    'ada_xyz',
    { ok: true },
    { chat_id: '-123', text: '@ada_xyz\n' + text },
  ],
  [
    'dingtalk',
    'https://oapi.dingtalk.com/robot/send?access_token=secret',
    'd123',
    { errcode: 0 },
    { msgtype: 'text', text: { content: text }, at: { atUserIds: ['d123'], isAtAll: false } },
  ],
  [
    'wecom',
    'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=secret',
    'ada',
    { errcode: 0 },
    { msgtype: 'text', text: { content: text, mentioned_list: ['ada'] } },
  ],
] as const

for (const [channel, url, id, reply, body] of bots)
  test('PR group notification · ' + channel, async () => {
    const key = 'FLEET_' + channel.toUpperCase()
    const env = { [key + '_WEBHOOK']: url, [key + '_MEMBERS']: JSON.stringify({ Ada: id, 李: id, bad: '@all' }) }
    const send = prepareGroup(channel, ['Ada', '李'], text, env)
    let count = 0
    const outcome = await send(async (target, options) => {
      count++
      assert.equal(target, url)
      assert.equal(options?.method, 'POST')
      assert.equal(options?.redirect, 'error')
      assert.ok(options?.signal)
      assert.deepEqual(JSON.parse(String(options?.body)), body)
      return typeof reply === 'string' ? new Response(reply) : Response.json(reply)
    })
    assert.equal(outcome, 'sent')
    assert.equal(count, 1)
    for (const aliases of [[], ['unknown'], ['Ada', 'unknown'], ['bad'], ['constructor']])
      assert.throws(() => prepareGroup(channel, aliases, text, env), /aliases/)
    assert.throws(
      () =>
        prepareGroup(channel, ['Ada'], text, {
          ...env,
          [key + '_WEBHOOK']: url.replace('https://', 'https://example.invalid/'),
        }),
      /WEBHOOK/,
    )
    assert.throws(() => prepareGroup(channel, ['Ada'], text, { ...env, [key + '_MEMBERS']: '{' }), /aliases/)
    assert.notEqual(await send(async () => Response.json({ ok: false, code: 1, errcode: 1 })), 'sent')
  })

test('Feishu errors and ambiguous replies are bounded to one attempt with no raw output', async () => {
  const send = prepareGroup('feishu', ['Ada'], text, {
    FLEET_FEISHU_WEBHOOK: hook,
    FLEET_FEISHU_MEMBERS: '{"Ada":"ou_1"}',
  })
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
    const outcome = await send(async () => {
      count++
      if (!reply) throw Error(hook)
      return reply
    })
    assert.equal(count, 1)
    assert.ok(outcome.startsWith(status))
    assert.ok(!outcome.includes('private-token'))
  }
})
