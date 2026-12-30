import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { testFolder, sid, until } from './helpers.ts'
import { route } from '../src/agents/agents.ts'
import { chatClient } from '../src/runtime/rpc/chat.ts'
import { conversations } from '../src/store/db/conversations.ts'
import { query, transaction } from '../src/store/db/orchestration-connection.ts'
import { workspace } from '../src/store/workspace.ts'

// A chat agent that starts each reply at once and finishes it when the test says so.
const agentStub = (turns: string, finish: string, lose = false) => String.raw`
  const fs=require('fs'), rl=require('readline')
  if(process.argv[2]!=='app-server'||process.env.FLEET_ROLE!==':chat'||process.env.FLEET_RUN) process.exit(9)
  const send=m=>process.stdout.write(JSON.stringify(m)+'\n')
  let n=0
  setTimeout(()=>process.exit(8),30000) // A failed test leaves nothing behind.
  rl.createInterface({input:process.stdin}).on('line',line=>{
    const msg=JSON.parse(line)
    if(msg.method==='initialize') return send({id:msg.id,result:{}})
    if(msg.method==='thread/start'||msg.method==='thread/resume')
      return send({id:msg.id,result:{thread:{id:${JSON.stringify(sid)}}}})
    if(msg.method!=='turn/start') return
    const prompt=msg.params.input[0].text
    fs.appendFileSync(${JSON.stringify(turns)},JSON.stringify({pid:process.pid,prompt})+'\n')
    if(${lose}) process.exit(1)
    const id='turn-'+(++n), item={type:'agentMessage',phase:'final_answer',id:'reply'}
    send({id:msg.id,result:{turn:{id,status:'inProgress'}}})
    send({method:'item/started',params:{turnId:id,item}})
    send({method:'item/agentMessage/delta',params:{turnId:id,itemId:item.id,delta:'Re: '}})
    const timer=setInterval(()=>{
      if(!fs.existsSync(${JSON.stringify(finish)}+n)) return
      clearInterval(timer)
      send({method:'item/agentMessage/delta',params:{turnId:id,itemId:item.id,delta:prompt}})
      send({method:'item/completed',params:{turnId:id,item:{type:'agentMessage',text:'Re: '+prompt}}})
      send({method:'turn/completed',params:{turn:{id,status:'completed'}}})
    },25)
  })`

function alive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function setup(t: TestContext) {
  const r = testFolder(t)
  const previous = process.env.PATH
  process.env.PATH = r.env.PATH
  t.after(() => {
    process.env.PATH = previous
  })
  const turns = path.join(r.tmp, 'turns'),
    finish = path.join(r.tmp, 'finish')
  r.stub('codex', agentStub(turns, finish))
  const ws = workspace(r.cwd)
  const started = (): { pid: number; prompt: string }[] =>
    fs.existsSync(turns)
      ? fs
          .readFileSync(turns, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
      : []
  const prompts = () => started().map((turn) => turn.prompt)
  return {
    r,
    ws,
    turns,
    finish,
    started,
    prompts,
    chat: chatClient(ws),
    saved: conversations(ws, 'owner'),
    agent: route({ tool: 'codex' }),
  }
}

test('a first message is answered without a Run, and leaving mid-reply ends only the view', {
  timeout: 60000,
}, async (t) => {
  const { chat, saved, agent, finish, started, prompts } = setup(t)
  const receipt = await chat.send('Hello', { agent }, 'first')
  assert.deepEqual(await chat.send('Hello', { agent }, 'first'), receipt)
  const { conversation } = receipt
  // Nobody watches yet. The turn starts all the same.
  await until(() => prompts().length === 1, 'the first turn')

  // Someone who looks later sees the reply as far as it has come.
  const late = chat.watch(conversation, () => {})
  await late.admitted
  await until(() => late.stream.text === 'Re: ', 'the reply so far')
  assert.equal(late.stream.working, true)
  late.detach()
  fs.writeFileSync(finish + '1', '')
  await until(() => saved.history(conversation)?.at(-1)?.from === 'agent', 'the first reply')
  assert.equal(saved.history(conversation)?.at(-1)?.body, 'Re: Hello')
  // With its work done and nobody watching, the host gives the session back.
  await until(() => !alive(started()[0].pid), 'the unwatched host to leave')

  // A viewer from the start hears the turn begin, its text and its end, in that order.
  const heard: string[] = []
  const view = chat.watch(conversation, (stream, settled, failed) => {
    heard.push(settled ? 'settled' : failed ? 'failed' : (stream.working ? 'working:' : 'idle:') + stream.text)
  })
  t.after(() => view.detach())
  await view.admitted
  await chat.send('Again', { conversation }, 'second')
  await until(() => view.stream.text === 'Re: ', 'the second reply to start')
  fs.writeFileSync(finish + '1', '')
  fs.writeFileSync(finish + '2', '')
  await until(() => heard.includes('settled'), 'the second reply')
  await until(() => heard.at(-1) === 'idle:', 'the host to rest')
  const second = heard.slice(heard.indexOf('working:'))
  assert.deepEqual(second, ['working:', 'working:Re: ', 'working:Re: Again', 'settled', 'idle:'])

  const { items, unread } = await chat.history(conversation)
  assert.deepEqual(
    items.map((item) => [item.from, item.body]),
    [
      ['user', 'Hello'],
      ['agent', 'Re: Hello'],
      ['user', 'Again'],
      ['agent', 'Re: Again'],
    ],
  )
  assert.equal(unread, items[1].id)
  await chat.markRead(conversation, items[3].id)
  assert.equal((await chat.history(conversation)).unread, undefined)
  const listed = await chat.list()
  assert.deepEqual(
    listed.conversations.map((item) => [item.conversation, item.opening, item.paused]),
    [[conversation, 'Hello', false]],
  )
  assert.deepEqual(prompts(), ['Hello', 'Again'])
  // A watched host keeps its session between turns, and leaves with its last viewer.
  assert.ok(alive(started()[1].pid))
  view.detach()
  await until(() => !alive(started()[1].pid), 'the idle host to leave')
  assert.equal(
    query((db) => db.prepare('SELECT count(*) AS n FROM runs').get()?.n),
    0,
  )
})

test('an unconfirmed reply is reported, held until the owner abandons it, and never sent again', {
  timeout: 60000,
}, async (t) => {
  const { r, chat, agent, turns, finish, prompts } = setup(t)
  r.stub('codex', agentStub(turns, finish, true))
  const { conversation } = await chat.send('Lost', { agent }, 'lost')
  const failures: string[] = []
  let rests = 0
  const view = chat.watch(conversation, (stream, _, failed) => {
    if (failed) failures.push(failed)
    else if (!stream.working) rests++
  })
  t.after(() => view.detach())
  await until(() => failures.length, 'the failure')
  assert.match(failures[0], /unconfirmed|closed|exited/i)
  const { held } = await chat.list()
  assert.deepEqual(
    held.map((turn) => [turn.conversation, turn.phase]),
    [[conversation, 'uncertain']],
  )
  // The next message waits behind the held turn. Watching again does not resend anything.
  r.stub('codex', agentStub(turns, finish))
  await chat.send('Next', { conversation }, 'next')
  const before = rests
  const again = chat.watch(conversation, () => {})
  t.after(() => again.detach())
  await until(() => rests > before, 'the host to look again')
  assert.deepEqual(prompts(), ['Lost'])
  await chat.abandon(conversation, held[0].attempt)
  assert.deepEqual((await chat.list()).held, [])
  fs.writeFileSync(finish + '1', '')
  await chat.send('Next', { conversation }, 'next')
  await until(() => prompts().length === 2, 'the next turn')
  assert.deepEqual(prompts(), ['Lost', 'Next'])

  // A paused conversation takes nothing until the owner resumes it.
  const answered = rests
  await until(() => rests > answered, 'the host to rest')
  transaction((db) => db.exec('UPDATE conversations SET paused=1'))
  await assert.rejects(chat.send('More', { conversation }, 'more'), /paused/)
  await chat.resume(conversation)
  assert.equal((await chat.send('More', { conversation }, 'more')).conversation, conversation)
})

test('only a person at this workspace reaches a conversation', async (t) => {
  const { r, chat, agent } = setup(t)
  const { conversation } = await chat.send('Private', { agent }, 'private')
  const elsewhere = path.join(r.tmp, 'elsewhere')
  fs.mkdirSync(elsewhere)
  const other = chatClient(workspace(elsewhere))
  assert.deepEqual((await other.list()).conversations, [])
  await assert.rejects(other.history(conversation), /Unknown conversation/)
  await assert.rejects(other.send('Hi', { conversation }, 'intruder'), /Unknown conversation/)
  await assert.rejects(other.watch(conversation, () => {}).gone, /Unknown conversation/)
  await assert.rejects(chat.send('Hi', { agent: {} as never }, 'nobody'), /Unknown conversation or agent/)
  process.env.FLEET_ROLE = ':chat'
  process.env.FLEET_TURN = 'turn'
  t.after(() => {
    delete process.env.FLEET_ROLE
    delete process.env.FLEET_TURN
  })
  await assert.rejects(chatClient(workspace(r.cwd)).list(), /Only a user/)
})
