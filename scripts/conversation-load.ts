// Offline B1 diagnostic. Run separately from the suite. Only the model is simulated.
import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { route } from '../src/agents/agents.ts'
import { conversationBinding } from '../src/runtime/conversations/conversation.ts'
import { startWork } from '../src/runtime/orchestration/leader.ts'
import { confirm, post } from '../src/runtime/orchestration/protocol.ts'
import { conversationClient } from '../src/runtime/rpc/conversation.ts'
import { conversations } from '../src/store/db/conversations.ts'
import { databaseFile, query, retainConnections, schemaVersion } from '../src/store/db/orchestration-connection.ts'
import { edit } from '../src/store/store.ts'
import { workspace } from '../src/store/workspace.ts'
import { diagnosticRepo, until } from '../tests/helpers.ts'

const reopen = process.argv.includes('--reopen')
const rounds = 20
const limits = { send: 100, dispatch: 500, first: 500, reconnect: 2000, settle: 100, history: 100, poll: 100 }
type Metric = keyof typeof limits
type Samples = { main: number[]; all: number[] }
const answer = '测试ab'.repeat(2048)
const now = () => Number(process.hrtime.bigint()) / 1e6
const p95 = (samples: number[]) =>
  Number(samples.sort((a, b) => a - b)[Math.ceil(samples.length * 0.95) - 1].toFixed(2))
const bytes = () =>
  process.platform === 'linux' ? Number(fs.readFileSync('/proc/self/io', 'utf8').match(/^wchar: (\d+)/m)?.[1]) : NaN

// Wait halfway through every answer until the observer verifies the full
// prefix on a new socket. The model sends nothing else during that check.
const agent = (tmp: string) => String.raw`
const fs=require('node:fs'), path=require('node:path')
if(process.argv[2]!=='app-server'||process.env.FLEET_ROLE!==':chat')process.exit(2)
const send=m=>console.log(JSON.stringify(m)),text=${JSON.stringify(answer)}
let timer, id
const finish=status=>send({method:'turn/completed',params:{turn:{id,status}}})
require('node:readline').createInterface({input:process.stdin}).on('close',()=>process.exit()).on('line',line=>{
 const msg=JSON.parse(line), reply=result=>send({id:msg.id,result})
 if(msg.method==='initialize')return reply({})
 if(msg.method==='thread/resume')return reply({thread:{id:msg.params.threadId}})
 if(msg.method==='turn/interrupt'){
   clearInterval(timer); reply({});return finish('interrupted')
 }
 if(msg.method!=='turn/start')return
 const [key,size]=msg.params.input[0].text.split(' ')
 id=key
 const file=path.join(${JSON.stringify(tmp)},key)
 fs.writeFileSync(file+'.start',process.hrtime.bigint()+' '+process.ppid,{flag:'wx'})
 const item={type:'agentMessage',phase:'final_answer',id:'answer'}
 reply({turn:{id,status:'inProgress'}})
 send({method:'item/started',params:{turnId:id,item}})
 function stream(begin,end){
   for(let i=begin;i<end;i+=Number(size))send({method:'item/agentMessage/delta',params:{turnId:id,itemId:item.id,delta:text.slice(i,i+Number(size))}})
 }
 stream(0,text.length/2)
 timer=setInterval(()=>{
   if(!fs.existsSync(file))return
   clearInterval(timer)
   stream(text.length/2,text.length)
   fs.writeFileSync(file+'.end',String(process.hrtime.bigint()),{flag:'wx'})
   send({method:'item/completed',params:{turnId:id,item:{...item,text}}})
   finish('completed')
 },4)
})
`

function storageSample(seed: (n: number) => void) {
  const wait: number[] = []
  const held: number[] = []
  let acquired = 0
  const exec = DatabaseSync.prototype.exec
  const before = bytes()
  DatabaseSync.prototype.exec = function (sql) {
    const start = now()
    exec.call(this, sql)
    if (sql === 'BEGIN IMMEDIATE') {
      acquired = now()
      wait.push(acquired - start)
    }
    if (sql === 'COMMIT' && acquired) {
      held.push(now() - acquired)
      acquired = 0
    }
  }
  try {
    for (let i = 1000 - rounds; i < 1000; i++) seed(i)
  } finally {
    DatabaseSync.prototype.exec = exec
  }
  assert.equal(wait.length, rounds * 4)
  assert.equal(held.length, wait.length)
  console.log({ writerWaitP95: p95(wait), writerHeldP95: p95(held), meanTurnWchar: (bytes() - before) / rounds })
}

function exited(pid: number) {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true
    throw error
  }
}

if (process.argv[2] === 'history') {
  const client = conversationClient(workspace(process.argv[3]))
  const { items } = await client.history(process.argv[4], undefined, 20)
  assert.equal(items.at(-1)?.id, process.argv[5])
  assert.equal(items.at(-1)?.body, answer)
} else
  test('Conversation workload with a long history, linked Runs, worker mail and concurrent hosts', {
    timeout: 180000,
  }, async (t) => {
    const r = diagnosticRepo(t)
    const old = process.env.PATH
    process.env.PATH = r.env.PATH
    t.after(() => {
      process.env.PATH = old
    })
    r.stub('codex', agent(r.tmp))
    const ws = workspace(r.cwd)
    const selected = route({ tool: 'codex' })
    assert.equal(selected.binary, path.join(r.bin, 'codex'))
    assert.equal(databaseFile(), path.join(r.tmp, '.coding-fleet', 'orchestration.db'))
    const release = retainConnections()
    t.after(release)
    const store = conversations(ws, 'owner', conversationBinding(selected))
    const client = conversationClient(ws)
    const session = randomUUID()
    const seed = store.send({ request: 'seed', body: 'seed' })
    const id = seed.conversation
    function complete(conversation: string, sid: string, reply: string) {
      const turn = store.claim(conversation)!
      store.submitting(turn, sid)
      store.settle(turn, reply)
    }
    complete(id, session, answer)
    function seedTurn(n: number) {
      store.send({ conversation: id, request: 'seed' + n, body: 'seed' + n })
      complete(id, session, answer)
    }
    for (let n = 1; n < 1000 - rounds; n++) seedTurn(n)
    storageSample(seedTurn)
    console.log({
      cpu: os.cpus()[0].model,
      cpus: os.availableParallelism(),
      ram: os.totalmem(),
      node: process.version,
      sqlite: process.versions.sqlite,
      schemaVersion,
      rounds,
      reopen,
      characters: answer.length,
    })
    const ids = [id]
    for (let i = 1; i < 4; i++) {
      const { conversation } = store.send({ request: 'host' + i, body: 'host' + i })
      complete(conversation, randomUUID(), 'ready')
      ids.push(conversation)
    }
    // In a continuous session the next observer attaches before the previous one leaves.
    // Both modes drop the last viewer in the middle of each reply.
    const retained = new Map<string, Awaited<ReturnType<typeof client.watch>>>()
    t.after(() => {
      for (const view of retained.values()) view.detach()
    })
    const failures: string[] = []
    let expected = 1003
    for (const linked of [0, 24]) {
      if (linked) {
        r.init()
        for (let i = 0; i < linked; i++)
          await startWork(r.cwd, 'owner', {
            conversation: id,
            base: r.base,
            goal: 'goal ' + i,
            request: 'work' + i,
            agent: 'codex',
          })
        assert.equal(store.linked(id).runs?.length, linked)
      }
      for (const [hosts, chunk] of [
        [1, 1024],
        [4, 1024],
        [4, 16],
      ]) {
        const samples = new Map<Metric, Samples>()
        const processes = new Set<string>()
        const version = store.linked(id).version
        async function run(conversation: string, round: number) {
          function record(name: Metric, ms: number) {
            const group: Samples = samples.get(name) ?? { main: [], all: [] }
            group.all.push(ms)
            if (conversation === id) group.main.push(ms)
            samples.set(name, group)
          }
          const key = randomUUID(),
            file = path.join(r.tmp, key),
            body = key + ' ' + chunk
          const prefix = Promise.withResolvers<string>()
          const done = Promise.withResolvers<string>()
          let started = 0,
            seen = false
          const observing = await client.watch(conversation, (stream, end) => {
            if (end) return prefix.reject(Error('Turn ended before reconnect'))
            if (!stream.text) return
            if (!seen) {
              record('first', now() - started)
              seen = true
            }
            if (stream.text.length >= answer.length / 2) prefix.resolve(stream.text)
          })
          await observing.admitted
          retained.get(conversation)?.detach()
          retained.delete(conversation)
          started = now()
          const receipt = await client.send(body, { conversation }, key)
          record('send', now() - started)
          assert.equal(await prefix.promise, answer.slice(0, answer.length / 2))
          const [stamp, pid] = fs.readFileSync(file + '.start', 'utf8').split(' ')
          processes.add(pid)
          record('dispatch', Number(stamp) / 1e6 - started)
          if (linked && conversation === id) {
            edit(path.join(ws.home, 'demo'), (s) => confirm(post(s, 'leader', 'api', 'mail ' + round), 'api'))
          }
          if (conversation === id) {
            const at = now()
            assert.equal((await client.linked(id, version)).runs, undefined)
            record('poll', now() - at)
          }
          observing.detach()
          const at = now()
          const caught = Promise.withResolvers<string>()
          let streamed = ''
          const next = await client.watch(conversation, (stream, end) => {
            if (end) {
              if (!('settled' in end)) {
                done.resolve('failed')
                caught.reject(Error('Reconnect failed'))
                return
              }
              record('settle', now() - Number(fs.readFileSync(file + '.end', 'utf8')) / 1e6)
              done.resolve(end.settled)
            } else if (stream.text) {
              streamed = stream.text
              caught.resolve(streamed)
            }
          })
          await next.admitted
          assert.equal(await caught.promise, answer.slice(0, answer.length / 2))
          record('reconnect', now() - at)
          fs.writeFileSync(file, '')
          const reply = await done.promise
          assert.equal(streamed, answer)
          const read = now()
          const { items } = await client.history(conversation, undefined, 20)
          record('history', now() - read)
          assert.equal(items.at(-1)?.id, reply)
          assert.equal(items.at(-1)?.replyTo, receipt.input)
          assert.equal(items.at(-1)?.body, answer)
          assert.deepEqual(await client.send(body, { conversation }, key), receipt)
          if (reopen) {
            next.detach()
            // Closing a socket races the next watch. Check the host's exit before we call this a restart.
            await until(() => exited(Number(pid)), 'idle host to exit', Boolean, 8000)
          } else retained.set(conversation, next)
        }
        for (let i = 0; i < rounds; i++) {
          const running = ids.slice(0, hosts).map((conversation) => run(conversation, i))
          await Promise.all(running)
          expected += hosts
        }
        assert.equal(processes.size, reopen ? hosts * rounds : hosts)
        assert.equal(samples.size, Object.keys(limits).length)
        const metrics: Record<string, number> = {}
        for (const [name, group] of samples) {
          assert.equal(group.main.length, rounds)
          assert.equal(group.all.length, name === 'poll' ? rounds : rounds * hosts)
          function check(label: string, values: number[], limit: number) {
            const ms = p95(values)
            metrics[label] = ms
            if (ms > limit) failures.push([linked, hosts, chunk, label, ms].join('/'))
          }
          check(name, group.main, limits[name])
          if (hosts > 1 && name !== 'poll') check('all_' + name, group.all, limits[name])
        }
        console.log({
          linked,
          hosts,
          chunk,
          hostProcesses: processes.size,
          metrics,
          dbBytes: fs.statSync(databaseFile()).size,
        })
      }
    }
    assert.equal(
      query((db) => db.prepare("SELECT count(*) n FROM conversation_attempts WHERE phase='settled'").get()?.n),
      expected,
    )
    assert.equal(
      query((db) => db.prepare("SELECT count(*) n FROM conversation_items WHERE kind='reply'").get()?.n),
      expected,
    )
    assert.deepEqual(store.work(), [])
    const last = store.history(id)?.at(-1)?.id
    assert.ok(last)
    const cold: number[] = []
    for (let i = 0; i < rounds; i++) {
      const at = now()
      execFileSync(process.execPath, [import.meta.filename, 'history', r.cwd, id, last], { timeout: 10000 })
      cold.push(now() - at)
    }
    const view = await client.watch(id, () => {})
    t.after(() => view.detach())
    await view.admitted
    const stop: number[] = []
    for (let i = 0; i < rounds; i++) {
      await client.send(randomUUID() + ' 16', { conversation: id })
      await until(() => view.stream.text.length >= 4096, 'reply in progress')
      const at = now()
      assert.ok(await client.stop(id, view.stream.turnId!))
      await until(() => !view.stream.turnId, 'stopped')
      stop.push(now() - at)
    }
    assert.equal(
      query((db) => db.prepare("SELECT count(*) n FROM conversation_attempts WHERE phase='abandoned'").get()?.n),
      rounds,
    )
    console.log({ expected, stopP95: p95(stop), newClientP95: p95(cold) })
    assert.ok(p95(cold) <= 2000)
    assert.ok(p95(stop) <= 500)
    assert.deepEqual(failures, [])
  })
