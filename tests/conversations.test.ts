import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs'
import { testFolder } from './helpers.ts'
import { workspace } from '../src/store/workspace.ts'
import { conversations } from '../src/store/db/conversations.ts'
import { conversationTables } from '../src/store/db/schema/create-conversation-tables-sql.ts'
import { query, transaction } from '../src/store/db/orchestration-connection.ts'

function setup(t: TestContext) {
  const { cwd, env } = testFolder(t)
  const ws = workspace(cwd)
  assert.equal(ws.repository, false)
  transaction((db) => db.exec(conversationTables))
  return { cwd, env, ws, chat: conversations(ws, 'owner') }
}

const first = { request: 'start', body: 'What changed?\nGive me the details.' }

test('two hosts race the first send and turn, then a restarted host recovers the receipt and full reply without a Run', async (t) => {
  const { cwd, env, chat } = setup(t)
  const child = async (operation: string) => {
    const code = `import { conversations } from '${new URL('../src/store/db/conversations.ts', import.meta.url)}'
      import { workspace } from '${new URL('../src/store/workspace.ts', import.meta.url)}'
      const chat = conversations(workspace(process.cwd()),'owner')
      const receipt = chat.send(${JSON.stringify(first)})
      console.log(JSON.stringify({receipt, result: ${operation}}))`
    const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', code], {
      cwd,
      env,
      timeout: 15000,
    })
    return JSON.parse(stdout)
  }
  const compete = 'chat.claim(receipt.conversation)'
  const hosts = await Promise.all([child(compete), child(compete)])
  assert.deepEqual(hosts[0].receipt, hosts[1].receipt)
  const winners = hosts.filter((host) => host.result)
  assert.equal(winners.length, 1)
  const { receipt, result: turn } = winners[0]
  assert.equal(turn.input, receipt.input)
  assert.equal(turn.body, first.body)
  chat.submitting(turn)
  chat.accepted(turn)
  const answer = 'begin' + '蓝'.repeat(8200) + 'middle' + 'z'.repeat(8200) + 'end'
  const reply = chat.settle(turn, answer)
  assert.equal(chat.settle(turn, answer), reply)
  assert.throws(() => chat.settle(turn, 'changed'), /Reply changed/)
  assert.deepEqual(await child('[chat.work(),chat.history(receipt.conversation),chat.claim(receipt.conversation)]'), {
    receipt,
    result: [
      [],
      [
        { id: receipt.input, from: 'user', body: first.body },
        { id: reply, from: 'agent', body: answer },
      ],
      null,
    ],
  })
  query((db) => {
    assert.equal(db.prepare('SELECT count(*) AS n FROM runs').get()?.n, 0)
    assert.equal(db.prepare('SELECT count(*) AS n FROM conversation_attempts').get()?.n, 1)
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
  })
})

test('release fences an abandoned claim; possible submission holds the queue until settlement', (t) => {
  const { chat, ws } = setup(t)
  const { conversation } = chat.send(first)
  const old = chat.claim(conversation)!
  const queued = chat.send({ conversation, request: 'follow', body: 'Next' })
  chat.release(old)
  const turn = chat.claim(conversation)!
  assert.equal(turn.input, old.input)
  assert.notEqual(turn.attempt, old.attempt)
  assert.throws(() => chat.submitting(old), /Stale/)
  chat.submitting(turn)
  const recovered = conversations(ws, 'owner')
  assert.deepEqual(recovered.work(), [{ conversation, attempt: turn.attempt, phase: 'submitting' }])
  assert.throws(() => recovered.submitting(turn), /Stale/)
  assert.throws(() => recovered.release(turn), /Stale/)
  assert.throws(() => recovered.settle(turn, 'too early'), /Stale/)
  assert.equal(recovered.claim(conversation), undefined)
  recovered.accepted(turn)
  const reply = recovered.settle(turn, 'done')
  assert.deepEqual(recovered.work(), [{ conversation, attempt: null, phase: 'queued' }])
  assert.equal(recovered.claim(conversation)?.input, queued.input)
  assert.equal(recovered.history(conversation, reply, 1)?.[0].body, 'Next')
  assert.equal(recovered.history(conversation, queued.input)?.[0].body, first.body)
})

test('send and settlement are atomic on storage failure, including the first input and the pending wake', (t) => {
  const { chat } = setup(t)
  const fail = () =>
    transaction((db) =>
      db.exec(`CREATE TRIGGER full BEFORE INSERT ON conversation_items BEGIN SELECT RAISE(ABORT,'out of space'); END`),
    )
  const resume = () => transaction((db) => db.exec('DROP TRIGGER full'))
  fail()
  assert.throws(() => chat.send(first), /out of space/)
  assert.equal(
    query((db) => db.prepare('SELECT count(*) AS n FROM conversations').get()?.n),
    0,
  )
  resume()
  const { conversation } = chat.send(first)
  const turn = chat.claim(conversation)!
  chat.submitting(turn)
  chat.accepted(turn)
  fail()
  assert.throws(() => chat.settle(turn, 'answer'), /out of space/)
  assert.equal(chat.work()[0].phase, 'accepted')
  assert.equal(chat.history(conversation)?.length, 1)
  assert.equal(chat.claim(conversation), undefined)
  resume()
  chat.settle(turn, 'answer')
  assert.equal(chat.history(conversation)?.length, 2)
  assert.deepEqual(chat.work(), [])
})

test('receipts are bound to caller, original target, text and workspace, and survive Pause', (t) => {
  const { chat, ws, cwd } = setup(t)
  const receipt = chat.send(first)
  const { conversation } = receipt
  assert.throws(() => chat.send({ ...first, body: 'different' }), /Request changed/)
  assert.throws(() => chat.send({ ...first, conversation }), /Request changed/)
  const other = conversations(ws, 'another')
  const foreign = other.send(first)
  assert.notEqual(foreign.conversation, conversation)
  assert.throws(() => other.claim(conversation), /Unknown conversation/)
  assert.throws(() => other.history(conversation), /Unknown conversation/)
  assert.throws(() => chat.history(conversation, foreign.input), /Unknown page cursor/)
  const turn = chat.claim(conversation)!
  transaction((db) => db.prepare('UPDATE conversations SET paused=1 WHERE id=?').run(conversation))
  assert.deepEqual(chat.send(first), receipt)
  assert.throws(() => chat.send({ conversation, request: 'later', body: 'go' }), /paused/)
  assert.throws(() => chat.submitting(turn), /paused/)
  chat.release(turn)
  assert.deepEqual(chat.work(), [])
  fs.renameSync(cwd, cwd + '.old')
  fs.mkdirSync(cwd)
  assert.throws(() => chat.send(first), /Workspace changed/)
  assert.throws(() => chat.history(conversation), /Workspace changed/)
  const replacement = conversations(workspace(cwd), 'owner')
  assert.throws(() => replacement.send(first), /Unknown conversation/)
  assert.throws(() => replacement.history(conversation), /Unknown conversation/)
})
