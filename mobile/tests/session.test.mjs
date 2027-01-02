import test from 'node:test'
import assert from 'node:assert/strict'
import { Fixture, targets } from '../src/fixture.ts'
import { Session } from '../src/session.ts'
const [a, notes, b] = targets
function setup(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const transport = new Fixture()
  let counter = 0
  const session = new Session(
    transport,
    a,
    () => String(++counter),
    () => {},
  )
  session.connect(a)
  t.after(() => session.pause())
  return { session, transport }
}

test('a late model list and a stale subscription cannot replace the other Mac or its draft', async (t) => {
  const { session, transport } = setup(t)
  session.open('new')
  session.update({ body: '草稿', photo: true })
  const load = session.loadModels()
  const [stale] = transport.space(a).listeners
  session.connect(b)
  session.open('new')
  session.update({ body: '另一台电脑' })
  t.mock.timers.tick(650)
  await load
  stale({ entries: [], turns: {} })
  assert.equal(session.options, undefined)
  assert.equal(session.view.snapshot.entries.length, 2)
  assert.equal(session.draft.body, '另一台电脑')
  session.connect(notes)
  assert.equal(session.draft.body, '')
  session.connect(a)
  assert.equal(session.draft.body, '草稿')
  const loading = session.loadModels()
  t.mock.timers.tick(600)
  await loading
  session.update({ model: session.options.find((row) => !row.images) })
  assert.equal(session.canSend, false)
  assert.equal(session.draft.photo, true)
  session.update({ model: session.options.find((row) => row.agent === 'Pi') })
  assert.equal(session.canSend, true)
  assert.equal(transport.space(a).receipts.size, 0)
})

test('after a committed input loses its response only the original receipt is checked', async (t) => {
  const { session, transport } = setup(t)
  session.open('new')
  const model = session.view.snapshot.entries[1].model
  session.update({ model, photo: true })
  transport.space(a).dropNext = true
  await Promise.all([session.submit(), session.submit()])
  assert.equal(session.draft.pending.id, '1')
  assert.equal(session.draft.pending.checking, false)
  session.pause()
  session.resume()
  session.resume()
  await new Promise((resolve) => setImmediate(resolve))
  const space = transport.space(a)
  assert.equal(space.listeners.size, 1)
  assert.equal(space.receipts.size, 1)
  assert.equal(session.view.thread, 'chat-1')
  assert.equal(session.draft.pending, undefined)
  assert.equal(session.view.snapshot.turns['chat-1'].length, 1)
  t.mock.timers.tick(950)
  assert.match(session.view.snapshot.turns['chat-1'][0].reply, /示例图片/)
})

test('saving a profile does not send and approval stays with the original Bot', async (t) => {
  const { session, transport } = setup(t)
  const model = session.view.snapshot.entries[0].model
  const bot = transport.create(a, 'Lin', 'Check code', model)
  assert.ok(bot)
  assert.equal(transport.create(a, 'lin', 'Check code', model), undefined)
  assert.ok(transport.create(notes, 'Lin', 'Check code', model))
  assert.equal(transport.space(a).receipts.size, 0)
  session.open(bot)
  transport.space(a).approvals = true
  session.update({ body: 'check' })
  const sending = session.submit()
  session.connect(b)
  await sending
  transport.answer(b, bot, '1', true)
  assert.equal(transport.space(b).receipts.size, 0)
  session.connect(a)
  await new Promise((resolve) => setImmediate(resolve))
  const { turns, entries } = session.view.snapshot
  assert.equal(entries.find((row) => row.id === session.view.thread).title, 'Lin')
  assert.equal(turns[bot][0].approval, '1')
  assert.equal(turns[bot][0].reply, undefined)
  transport.answer(a, bot, '1', false)
  transport.answer(a, bot, '1', true)
  assert.match(turns[bot][0].reply, /拒绝/)
})

test('opening a model picker coalesces requests and resumes on the current connection', async (t) => {
  const { session, transport } = setup(t)
  const models = t.mock.method(transport, 'models')
  session.open('new')
  session.update({ body: '输入中' })
  assert.equal(models.mock.callCount(), 0)
  const first = session.loadModels()
  const again = session.loadModels()
  assert.equal(models.mock.callCount(), 1)
  session.pause()
  session.resume()
  const fresh = session.loadModels()
  t.mock.timers.tick(600)
  await Promise.all([first, again, fresh])
  assert.equal(models.mock.callCount(), 2)
  assert.equal(session.options.length, 4)
  assert.equal(session.draft.body, '输入中')
})

test('lost response and approval settings only affect the selected workspace', async (t) => {
  const { session, transport } = setup(t)
  const own = transport.space(a)
  own.dropNext = true
  own.approvals = true
  session.connect(b)
  session.open('javis')
  session.update({ body: 'other' })
  await session.submit()
  assert.equal(session.draft.pending, undefined)
  assert.equal(session.view.snapshot.turns.javis[0].approval, undefined)
  session.connect(a)
  session.open('javis')
  session.update({ body: 'local' })
  await session.submit()
  assert.equal(session.draft.pending.id, '2')
  assert.equal(own.snapshot.turns.javis[0].approval, '2')
  await session.submit()
  assert.equal(own.snapshot.turns.javis.length, 1)
  assert.equal(session.draft.pending, undefined)
})

test('Bot profile drafts follow the host and workspace and clear only on save', (t) => {
  const { session, transport } = setup(t)
  const model = session.view.snapshot.entries[0].model
  session.editProfile({ name: 'Javis', role: '评审', model })
  assert.equal(session.saveProfile(), undefined)
  assert.equal(session.view.profile.duplicate, true)
  session.editProfile({ name: '小紫', duplicate: false })
  for (const other of [notes, b]) {
    session.connect(other)
    assert.deepEqual(session.view.profile, { name: '', role: '' })
    session.editProfile({ name: other.host })
  }
  session.connect(a)
  assert.deepEqual(session.view.profile, { name: '小紫', role: '评审', model, duplicate: false })
  const id = session.saveProfile()
  assert.ok(id)
  assert.equal(session.view.thread, id)
  assert.deepEqual(session.view.profile, { name: '', role: '' })
  assert.equal(transport.space(a).receipts.size, 0)
  session.connect(b)
  assert.equal(session.view.profile.name, b.host)
})
