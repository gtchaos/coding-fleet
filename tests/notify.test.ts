import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {repo,task} from './helpers.ts'
import {edit,read} from '../src/store/store.ts'
import {lastSeen,watch} from '../src/store/presence.ts'
import {listen,news} from '../src/orchestration/notify.ts'
import {post} from '../src/orchestration/protocol.ts'
import {away} from '../src/tui/thread.ts'

const until=async(done:()=>boolean,ms=5000)=>{
  for (const end=Date.now()+ms;!done();) {
    assert.ok(Date.now()<end,'timed out')
    await new Promise(resolve=>setTimeout(resolve,20))
  }
}
function run(t:Parameters<typeof repo>[0]) {
  const r=repo(t)
  r.init({tasks:[task('api'),task('web')]})
  return {r,dir:path.join(r.cwd,'.git/fleet-node',r.call('list')[0].fleet)}
}

test('a notification is sent when the run waits for the user, and never while a dashboard is open',async t=>{
  const {r,dir}=run(t), out=path.join(r.tmp,'sent'), hacked=path.join(r.tmp,'hacked')
  process.env.FLEET_NOTIFY='printf "%s|%s|%s\\n" "$FLEET_NOTIFY_TITLE" "$FLEET_NOTIFY_BODY" "$FLEET_NOTIFY_RUN" >> "'+out+'"'
  const stop=listen()
  t.after(()=>{stop();process.env.FLEET_NOTIFY='off'})
  const sent=()=>fs.existsSync(out)?fs.readFileSync(out,'utf8').trim().split('\n'):[]

  // The text of a message is data. It must not run as part of the command.
  edit(dir,s=>post(s,'api','user','done $(touch "'+hacked+'") `touch "'+hacked+'"`',undefined,'message'))
  await until(()=>sent().length===1)
  assert.equal(sent()[0],'demo is waiting for you|api: done $(touch "'+hacked+'") `touch "'+hacked+'"`|demo')
  assert.equal(fs.existsSync(hacked),false)

  // Work in progress is not news. A question is, whatever else is running.
  edit(dir,s=>{s.tasks[0].state='running';post(s,'web','user','halfway')})
  edit(dir,s=>post(s,'api','user','Use Postgres?',undefined,'decision_gate'))
  await until(()=>sent().length===2)
  assert.match(sent()[1],/^demo needs your decision\|api: Use Postgres\?\|demo$/)

  const close=watch(dir)
  edit(dir,s=>post(s,'api','user','Another question',undefined,'decision_gate'))
  close()
  edit(dir,s=>{s.tasks[0].state='done';post(s,'api','user','all done')})
  await until(()=>sent().length===3)
  assert.match(sent()[2],/waiting for you\|api: all done/)
  // A marker left by a dashboard that died does not silence the run.
  fs.writeFileSync(path.join(dir,'viewer.2147483646'),'')
  edit(dir,s=>post(s,'api','user','still here'))
  await until(()=>sent().length===4)
  assert.equal(fs.existsSync(path.join(dir,'viewer.2147483646')),false)
})

test('a blocked leader is news once, and a user stop is not',t=>{
  const {dir}=run(t), s=read(dir)
  s.leader={id:'leader',state:'idle',runs:[],agent:{tool:'codex',provider:'openai',vendor:'openai'}} as any
  const before=structuredClone(s)
  s.leader!.state='blocked'
  s.leader!.error='Turn budget exhausted'
  assert.deepEqual(news(before,s),{title:'demo stopped',body:'The leader is blocked: Turn budget exhausted.'})
  assert.equal(news(s,s),undefined)
  s.leader!.error='user_stopped'
  assert.equal(news(before,s),undefined)
})

test('the away summary covers what changed since the run was last on screen',t=>{
  const {dir}=run(t), hour=3600000, now=Date.now()
  const since=now-3*hour-20*60000
  // Never seen, or nothing happened: there is nothing to say.
  assert.equal(away(undefined,read(dir),now),undefined)
  assert.equal(away(since,read(dir),now),undefined)
  edit(dir,s=>{
    s.tasks[0].state='done'
    s.tasks[1].state='running'
    post(s,'api','leader','passed report',undefined,'worker_done')
    post(s,'leader','user','api is in')
  })
  const block=away(since,read(dir),now+1000)!
  assert.equal(block.head,'While you were away · 3h 20m')
  assert.deepEqual(block.body.split('\n').map(line=>line.replace(/\s+/,' ')),['Reported api done','Working web'])
  // Back within a minute is not away.
  assert.equal(away(Date.now()-30000,read(dir)),undefined)
  // A dashboard records the visit when it opens and when it leaves.
  assert.equal(lastSeen(dir),undefined)
  const leave=watch(dir), opened=lastSeen(dir)!
  assert.ok(opened>=now-1000)
  leave()
  assert.ok(lastSeen(dir)!>=opened)
})
