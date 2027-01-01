import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { codexPolicy, readManaged, repo, sid, cli, task, until } from './helpers.ts'
import { openLiveSession } from '../src/agents/live.ts'
import { route } from '../src/agents/agents.ts'
import { chatSendLeader, wake } from '../src/runtime/orchestration/leader.ts'
import { control, launch } from '../src/runtime/orchestration/workers.ts'
import { managedLeader, edit, read } from '../src/store/store.ts'

const other = '87654321-4321-4321-4321-cba987654321'
const host = fileURLToPath(new URL('../src/runtime/orchestration/leader-host.ts', import.meta.url))
const running = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
// One background turn that starts the leader's session, as `fleet run` does.
const started = `for (const event of [{type:'thread.started',thread_id:${JSON.stringify(sid)}},
  {type:'item.completed',item:{type:'agent_message',text:'started'}},{type:'turn.completed'}]) console.log(JSON.stringify(event))`
/** Fleet's own code, in this process, as the fixture's user. */
function asUser(t: import('node:test').TestContext, r: ReturnType<typeof repo>) {
  const { PATH, HOME } = process.env
  Object.assign(process.env, { PATH: r.env.PATH, HOME: r.env.HOME })
  t.after(() => Object.assign(process.env, { PATH, HOME }))
}
/** The sessions some living process still holds. A record left to a process that has gone holds nothing. */
const writers = (r: ReturnType<typeof repo>) => {
  const home = path.join(r.tmp, '.coding-fleet', 'writers')
  return fs.existsSync(home)
    ? fs
        .readdirSync(home)
        .filter(
          (name) =>
            /^[0-9a-f]{64}$/.test(name) && running(JSON.parse(fs.readFileSync(path.join(home, name), 'utf8')).pid),
        )
    : []
}

test('a live session that opens as another one takes no turn, and the leader waits for an inspection', {
  timeout: 60000,
}, async (t) => {
  const r = repo(t),
    calls = path.join(r.tmp, 'calls')
  r.stub(
    'codex',
    String.raw`
    const fs=require('fs'), send=m=>process.stdout.write(JSON.stringify(m)+'\n')
    fs.appendFileSync(${JSON.stringify(calls)},process.argv[2]+'\n')
    if(process.argv[2]!=='app-server') {${started};return}
    require('readline').createInterface({input:process.stdin}).on('line',line=>{
      const msg=JSON.parse(line)
      fs.appendFileSync(${JSON.stringify(calls)},msg.method+'\n')
      if(msg.method==='initialize') return send({id:msg.id,result:{}})
      // Asked for one thread, the CLI opens another.
      if(msg.method==='thread/resume') return send({id:msg.id,result:{${codexPolicy()},thread:{id:${JSON.stringify(other)}}}})
      if(msg.method==='turn/start') {
        send({id:msg.id,result:{turn:{id:'t1'}}})
        send({method:'item/agentMessage/delta',params:{turnId:'t1',delta:'written to the wrong thread'}})
        send({method:'turn/completed',params:{turn:{id:'t1',status:'completed'}}})
      }
    })`,
  )
  r.call('run', 'start goal', '--agent', 'codex', '-f', 'demo')
  const dir = r.runDir()
  chatSendLeader(dir, 'build it')
  const child = spawn(process.execPath, [host, dir], { env: r.env, stdio: 'ignore' })
  t.after(() => child.kill('SIGKILL'))
  await once(child, 'exit')
  const { leader, mail } = readManaged(dir),
    run = leader.attempts.at(-1)!
  assert.deepEqual(
    [leader.state, run.state, run.evidence, run.requested, run.session],
    ['blocked', 'failed', 'mismatch', sid, sid],
  )
  assert.match(String(leader.error), new RegExp('Session conflict. The CLI opened ' + other))
  // Nothing was sent to the thread nobody asked for, and no other process took the turn instead.
  assert.deepEqual(fs.readFileSync(calls, 'utf8').trim().split('\n'), [
    'exec',
    'app-server',
    'initialize',
    'initialized',
    'thread/resume',
  ])
  assert.deepEqual(
    mail.filter((m) => m.from === 'leader').map((m) => m.body),
    ['started'],
  )
  // The message is kept for whoever continues, and typing again cannot start another attempt.
  assert.equal(mail.find((m) => m.body === 'build it')!.ack, undefined)
  assert.throws(() => chatSendLeader(dir, 'again'), /Session conflict/)
  assert.deepEqual(writers(r), [])
})

for (const [refusal, error] of [
  ['policy', /permission policy/],
  ['sandbox', /permission policy/],
  ['workspace', /workspace/],
  ['rpc', /requested thread/],
  ['invalid', /missing thread id/],
] as const)
  test(
    'an incompatible Codex resume blocks the leader without a prompt or background fallback (' + refusal + ')',
    async (t) => {
      const r = repo(t)
      const calls = path.join(r.tmp, 'calls')
      r.stub(
        'codex',
        String.raw`
    const fs=require('fs'), send=m=>console.log(JSON.stringify(m))
    fs.appendFileSync(${JSON.stringify(calls)},process.argv[2]+'\n')
    if(process.argv[2]!=='app-server') {${started};return}
    require('readline').createInterface({input:process.stdin}).on('line',line=>{
      const msg=JSON.parse(line)
      if(msg.method==='initialize') return send({id:msg.id,result:{}})
      if(msg.method==='thread/resume'){
        if (${refusal === 'rpc'}) return send({id:msg.id,error:{code:-1,message:'refused'}})
        const result={${codexPolicy()},thread:{id:msg.params.threadId}}
        if (${refusal === 'policy'}) result.approvalPolicy='on-failure'
        if (${refusal === 'sandbox'}) result.sandbox={type:'readOnly'}
        if (${refusal === 'workspace'}) result.cwd='/different'
        if (${refusal === 'invalid'}) result.thread.id=''
        return send({id:msg.id,result})
      }
      if(msg.method==='turn/start') fs.appendFileSync(${JSON.stringify(calls)},'prompt')
    })`,
      )
      r.call('run', 'start goal', '--agent', 'codex', '-f', 'demo')
      const dir = r.runDir()
      chatSendLeader(dir, 'build it')
      const child = spawn(process.execPath, [host, dir], { env: r.env, stdio: 'ignore' })
      t.after(() => child.kill('SIGKILL'))
      await once(child, 'exit')
      const { leader, mail } = readManaged(dir)
      assert.equal(leader.state, 'blocked')
      assert.match(String(leader.error), error)
      assert.equal(mail.find((m) => m.body === 'build it')!.ack, undefined)
      assert.deepEqual(fs.readFileSync(calls, 'utf8').trim().split('\n'), ['exec', 'app-server'])
      assert.deepEqual(writers(r), [])
    },
  )

test('a Claude turn that answers under another session ID is not accepted', { timeout: 60000 }, async (t) => {
  const r = repo(t)
  r.stub(
    'claude',
    String.raw`
    if (process.argv[2]==='agents') return console.log('[]')
    const live=process.argv.includes('--input-format')
    const id=process.argv[process.argv.indexOf(process.argv.includes('--resume')?'--resume':'--session-id')+1]
    if (!live) return console.log(JSON.stringify({type:'result',session_id:id,is_error:false,result:'started'}))
    require('readline').createInterface({input:process.stdin}).on('line',()=>{
      console.log(JSON.stringify({type:'stream_event',session_id:${JSON.stringify(other)},event:{type:'content_block_delta',delta:{type:'text_delta',text:'from elsewhere'}}}))
      console.log(JSON.stringify({type:'result',session_id:${JSON.stringify(other)},is_error:false,result:'from elsewhere'}))
    })`,
  )
  r.call('run', 'start goal', '--agent', 'claude', '-f', 'demo')
  const dir = r.runDir(),
    asked = readManaged(dir).leader.attempts[0].session
  chatSendLeader(dir, 'build it')
  const child = spawn(process.execPath, [host, dir], { env: r.env, stdio: 'ignore' })
  t.after(() => child.kill('SIGKILL'))
  await once(child, 'exit')
  const { leader, mail } = readManaged(dir),
    run = leader.attempts.at(-1)!
  assert.deepEqual(
    [leader.state, run.state, run.evidence, run.requested, run.session],
    ['blocked', 'failed', 'mismatch', asked, asked],
  )
  assert.match(String(leader.error), new RegExp('Session conflict. The CLI opened ' + other))
  assert.deepEqual(
    mail.filter((m) => m.from === 'leader').map((m) => m.body),
    ['started'],
  )
  await until(() => !writers(r).length, 'the session to be free')
})

test('a live ACP session that loads as another one takes no turn either', { timeout: 60000 }, async (t) => {
  const r = repo(t),
    calls = path.join(r.tmp, 'calls')
  r.stub(
    'agy',
    String.raw`
    const fs=require('fs'), send=m=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...m})+'\n')
    const options=[{id:'model',category:'model',currentValue:'m',options:[{value:'m',name:'Gemini High'}]}]
    require('readline').createInterface({input:process.stdin}).on('line',line=>{
      const msg=JSON.parse(line)
      if(msg.method) fs.appendFileSync(${JSON.stringify(calls)},msg.method+'\n')
      if(msg.method==='initialize') return send({id:msg.id,result:{protocolVersion:1,agentCapabilities:{loadSession:true}}})
      if(msg.method==='session/new') return send({id:msg.id,result:{sessionId:'first',configOptions:options}})
      // Asked to load one session, the agent names another.
      if(msg.method==='session/load') return send({id:msg.id,result:{sessionId:'second',configOptions:options}})
      if(msg.method!=='session/prompt') return
      const {sessionId}=msg.params
      send({method:'session/update',params:{sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'started'}}}})
      send({id:msg.id,result:{stopReason:'end_turn'}})
    })`,
  )
  r.call('run', 'start goal', '--agent', 'agy', '--transport', 'acp', '--model', 'Gemini High', '-f', 'demo')
  const dir = r.runDir()
  assert.equal(readManaged(dir).leader.attempts[0].session, 'first')
  chatSendLeader(dir, 'build it')
  const child = spawn(process.execPath, [host, dir], { env: r.env, stdio: 'ignore' })
  t.after(() => child.kill('SIGKILL'))
  await once(child, 'exit')
  const { leader, mail } = readManaged(dir),
    run = leader.attempts.at(-1)!
  assert.deepEqual(
    [leader.state, run.state, run.evidence, run.requested, run.session],
    ['blocked', 'failed', 'mismatch', 'first', 'first'],
  )
  assert.match(String(leader.error), /Session conflict. The CLI opened second/)
  // The other session got no prompt, from this process or from a background turn in its place.
  assert.equal(
    fs
      .readFileSync(calls, 'utf8')
      .split('\n')
      .filter((method) => method === 'session/prompt').length,
    1,
  )
  assert.deepEqual(
    mail.filter((m) => m.from === 'leader').map((m) => m.body),
    ['started'],
  )
})

test('only its own thread and turn can reach a live turn, and a thread that refused one is not asked again', async (t) => {
  const r = repo(t)
  r.stub(
    'codex',
    String.raw`
    const send=m=>process.stdout.write(JSON.stringify(m)+'\n'), thread=${JSON.stringify(sid)}
    let turn=0
    require('readline').createInterface({input:process.stdin}).on('line',line=>{
      const msg=JSON.parse(line)
      if(msg.method==='initialize') return send({id:msg.id,result:{}})
      if(msg.method==='thread/start') return send({id:msg.id,result:{${codexPolicy()},thread:{id:thread}}})
      if(msg.method!=='turn/start') return
      const id='t'+(++turn)
      if(turn===3) return send({id:msg.id,error:{message:'thread is busy'}})
      // The turn's first events follow the answer that names it at once.
      send({id:msg.id,result:{turn:{id}}})
      send({method:'item/agentMessage/delta',params:{threadId:thread,turnId:id,delta:'the '}})
      if(turn===2) {
        // What an interrupted first turn and a thread the agent opened for itself may still send.
        send({method:'turn/completed',params:{threadId:thread,turn:{id:'t1',status:'interrupted'}}})
        send({method:'item/agentMessage/delta',params:{threadId:thread,turnId:'t1',delta:'late '}})
        send({method:'item/agentMessage/delta',params:{threadId:'side',turnId:'s1',delta:'aside '}})
        send({method:'thread/tokenUsage/updated',params:{threadId:'side',turnId:'s1',tokenUsage:{last:{totalTokens:999}}}})
        send({method:'turn/completed',params:{threadId:'side',turn:{id:'s1',status:'completed'}}})
      }
      setTimeout(()=>{
        send({method:'item/agentMessage/delta',params:{threadId:thread,turnId:id,delta:'answer '+turn}})
        send({method:'thread/tokenUsage/updated',params:{threadId:thread,turnId:id,tokenUsage:{last:{totalTokens:turn}}}})
        send({method:'turn/completed',params:{threadId:thread,turn:{id,status:'completed'}}})
      },150)
    })`,
  )
  r.stub(
    'agy',
    String.raw`
    const send=m=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...m})+'\n')
    require('readline').createInterface({input:process.stdin}).on('line',line=>{
      const msg=JSON.parse(line)
      if(msg.method==='initialize') return send({id:msg.id,result:{protocolVersion:1,agentCapabilities:{}}})
      if(msg.method==='session/new') return send({id:msg.id,result:{sessionId:'mine',configOptions:[
        {id:'model',category:'model',currentValue:'m',options:[{value:'m',name:'Gemini High'}]}]}})
      if(msg.method!=='session/prompt') return
      const chunk=(sessionId,text)=>send({method:'session/update',params:{sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text}}}})
      chunk('theirs','aside ')
      chunk('mine','answer')
      send({id:msg.id,result:{stopReason:'end_turn'}})
    })`,
  )
  asUser(t, r)
  const codex = await openLiveSession(route({ tool: 'codex' }), r.cwd, r.env, { auto: true, token: 'test' })
  t.after(() => codex.close())
  assert.equal((await codex.turn('one', {}, 5000)).answer, 'the answer 1')
  const heard: string[] = []
  const second = await codex.turn('two', { onDelta: (text) => heard.push(text) }, 5000)
  assert.deepEqual([second.ok, second.answer, second.tokens, heard], [true, 'the answer 2', 2, ['the ', 'answer 2']])
  // Whether the refused turn runs is unknown. The process goes, and the next turn resumes the thread in a new one.
  const refused = await codex.turn('three', {}, 5000)
  assert.deepEqual([refused.ok, refused.error, codex.closed], [false, 'thread is busy', true])
  const acp = await openLiveSession(route({ tool: 'agy', model: 'Gemini High' }), r.cwd, r.env, {
    auto: true,
    token: 'test',
  })
  t.after(() => acp.close())
  assert.equal((await acp.turn('one', {}, 5000)).answer, 'answer')
})

// A leader that thinks until the test lets it finish, and that outlives a closed stdin like a stuck CLI.
const stuck = (go: string) => String.raw`
  const fs=require('fs'), send=m=>process.stdout.write(JSON.stringify(m)+'\n')
  if(process.argv[2]!=='app-server') {${started};return}
  process.on('SIGTERM',()=>{})
  setTimeout(()=>process.exit(8),40000) // A failed test leaves nothing behind.
  let turn=0
  require('readline').createInterface({input:process.stdin}).on('line',line=>{
    const msg=JSON.parse(line)
    if(msg.method==='initialize') return send({id:msg.id,result:{}})
    if(msg.method==='thread/resume') return send({id:msg.id,result:{${codexPolicy()},thread:{id:${JSON.stringify(sid)}}}})
    if(msg.method!=='turn/start') return
    const id='t'+(++turn)
    send({id:msg.id,result:{turn:{id}}})
    const timer=setInterval(()=>{
      if(!fs.existsSync(${JSON.stringify(go)})) return
      clearInterval(timer)
      send({method:'item/agentMessage/delta',params:{turnId:id,delta:'finished'}})
      send({method:'turn/completed',params:{turn:{id,status:'completed'}}})
    },50)
  })`

test('a leader host that dies takes its agent with it, and the leader can then be stopped and continued', {
  timeout: 60000,
}, async (t) => {
  const r = repo(t),
    go = path.join(r.tmp, 'go')
  r.stub('codex', stuck(go))
  r.call('run', 'start goal', '--agent', 'codex', '-f', 'demo')
  const dir = r.runDir()
  chatSendLeader(dir, 'build it')
  const first = spawn(process.execPath, [host, dir], { env: r.env, stdio: 'ignore' })
  t.after(() => first.kill('SIGKILL'))
  await until(
    () => readManaged(dir).leader.state === 'running' && readManaged(dir).leader.attempts.at(-1)!.pid,
    'the turn to start',
  )
  const { pid, id } = readManaged(dir).leader.attempts.at(-1)!
  t.after(() => {
    try {
      process.kill(-pid!, 'SIGKILL')
    } catch {
      /* Already gone. */
    }
  })
  first.kill('SIGKILL')
  await once(first, 'exit')
  // Nobody can reach the agent any more. It must not work on, and it must not keep the session.
  await until(() => !running(pid!), 'the orphaned agent to end', Boolean, 8000)
  const stopped = r.call('stop', 'leader')
  assert.deepEqual([stopped.state, stopped.attempt], ['blocked', id])
  assert.match(stopped.next, /fleet resume leader/)
  assert.deepEqual(
    [readManaged(dir).leader.attempts.at(-1)!.state, readManaged(dir).leader.userStopped],
    ['interrupted', true],
  )
  // The session is free again. A person who types continues it.
  chatSendLeader(dir, 'go on')
  const second = spawn(process.execPath, [host, dir], { env: r.env, stdio: 'ignore' })
  t.after(() => second.kill('SIGKILL'))
  await until(() => readManaged(dir).leader.state === 'running', 'the next turn to start')
  fs.writeFileSync(go, '')
  await once(second, 'exit')
  const { leader } = readManaged(dir)
  assert.deepEqual(
    [leader.state, leader.attempts.at(-1)!.state, leader.attempts.at(-1)!.answer],
    ['idle', 'passed', 'finished'],
  )
  await until(() => !running(leader.attempts.at(-1)!.pid!), 'the agent to end with its host')
  assert.deepEqual(writers(r), [])
})

test('a turn ended to release its session stays ended when the agent goes', { timeout: 30000 }, async (t) => {
  const r = repo(t)
  r.stub('codex', stuck(path.join(r.tmp, 'go')))
  r.call('run', 'start goal', '--agent', 'codex', '-f', 'demo')
  const dir = r.runDir()
  chatSendLeader(dir, 'build it')
  const child = spawn(process.execPath, [host, dir], { env: r.env, stdio: 'ignore' })
  t.after(() => child.kill('SIGKILL'))
  await until(
    () => readManaged(dir).leader.state === 'running' && readManaged(dir).leader.attempts.at(-1)!.pid,
    'the turn to start',
  )
  child.kill('SIGTERM')
  await once(child, 'exit')
  const { leader } = readManaged(dir),
    run = leader.attempts.at(-1)!
  // The agent's exit arrives after the turn was settled. It is not a second ending.
  assert.deepEqual([leader.state, run.state, run.error], ['idle', 'interrupted', 'Interrupted to release the session'])
  await until(() => !running(run.pid!), 'the agent to end')
  assert.deepEqual(writers(r), [])
})

test('a CLI resuming the session elsewhere is found wherever the ID follows the resume word', {
  timeout: 60000,
}, async (t) => {
  const r = repo(t)
  r.stub(
    'codex',
    `
    const fs=require('fs')
    if (process.env.EXTERNAL) {
      fs.writeFileSync(process.env.EXTERNAL,'ready')
      return setTimeout(()=>process.exit(),20000)
    }
    if (process.argv[2]==='resume') return
    ${started}`,
  )
  r.call('run', 'work', '--agent', 'codex', '-f', 'demo')
  const outside = async (args: string[], check: () => void) => {
    const ready = path.join(r.tmp, 'external')
    fs.rmSync(ready, { force: true })
    const child = spawn(path.join(r.bin, 'codex'), args, {
      cwd: r.cwd,
      env: { ...r.env, EXTERNAL: ready },
      stdio: 'ignore',
    })
    try {
      await until(() => fs.existsSync(ready), 'the outside CLI')
      check()
    } finally {
      child.kill()
    }
    await until(() => child.signalCode !== null)
  }
  for (const args of [
    ['resume', sid],
    ['exec', 'resume', '--json', sid],
    ['resume', '--model', 'gpt-5', sid],
    ['exec', 'resume', sid, 'go on'],
  ])
    await outside(args, () => assert.match(r.invoke('attach').stderr, /active outside Fleet/, args.join(' ')))
  // A fork writes elsewhere, and a prompt that merely names the session resumes nothing.
  for (const args of [
    ['fork', sid, '--worktree'],
    ['exec', '--json', 'look at ' + sid],
    ['exec', '--json', 'explain resume for ' + sid],
    ['resume', other, 'compare with ' + sid],
  ])
    await outside(args, () => assert.equal(r.invoke('attach').status, 0, args.join(' ')))
})

test('two Runs that resume one session at the same moment get one writer', { timeout: 60000 }, async (t) => {
  const r = repo(t),
    go = path.join(r.tmp, 'go'),
    resumed = path.join(r.tmp, 'resumed')
  r.stub(
    'codex',
    `
    const fs=require('fs'), done=()=>{${started}}
    if (!process.argv.includes('resume')) return done()
    fs.appendFileSync(${JSON.stringify(resumed)},process.pid+'\\n')
    setTimeout(()=>process.exit(8),40000).unref()
    const timer=setInterval(()=>{if (fs.existsSync(${JSON.stringify(go)})) {clearInterval(timer);done()}},50)`,
  )
  const runs = ['one', 'two'].map((name) => {
    r.call('run', 'work', '--agent', 'codex', '-f', name)
    const dir = r.runDir(name)
    chatSendLeader(dir, 'go on')
    return {
      dir,
      child: spawn(process.execPath, [cli, '-f', name, 'wake'], { cwd: r.cwd, env: r.env, stdio: 'ignore' }),
    }
  })
  t.after(() => {
    for (const { child } of runs) child.kill('SIGKILL')
  })
  const state = (dir: string) => readManaged(dir).leader.state
  await until(
    () => runs.some((run) => state(run.dir) === 'blocked') && runs.some((run) => state(run.dir) === 'running'),
    'one turn and one refusal',
  )
  const loser = runs.find((run) => state(run.dir) === 'blocked')!,
    winner = runs.find((run) => run !== loser)!
  assert.match(String(readManaged(loser.dir).leader.error), /already controlled by Fleet/)
  assert.equal(readManaged(loser.dir).leader.attempts.length, 1)
  fs.writeFileSync(go, '')
  await until(() => state(winner.dir) === 'idle', 'the turn to finish')
  assert.equal(readManaged(winner.dir).leader.attempts.length, 2)
  // One CLI ever resumed the session.
  assert.equal(fs.readFileSync(resumed, 'utf8').trim().split('\n').length, 1)
})

test('a session claimed for a change that was never saved is free for the next try', { timeout: 60000 }, async (t) => {
  const r = repo(t)
  r.stub(
    'claude',
    `
    if (process.argv[2]==='agents') return console.log('[]')
    const resume=process.argv.includes('--resume')
    const session_id=process.argv[process.argv.indexOf(resume?'--resume':'--session-id')+1]
    console.log(JSON.stringify({type:'result',session_id,is_error:!resume,result:'work'}))
    if (resume) require('fs').writeFileSync('api','done')
    else process.exitCode=1`,
  )
  r.stub(
    'codex',
    `
    console.log(JSON.stringify({type:'thread.started',thread_id:${JSON.stringify(sid)}}))
    console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'reply'}}))
    console.log(JSON.stringify({type:'turn.completed'}))`,
  )
  r.init({ singleVendorReason: 'offline test', tasks: [task('api', { tool: 'claude' })], reviewer: { tool: 'claude' } })
  const dir = r.runDir()
  r.fail('dispatch', 'api', '--wait')
  r.call('run', 'start goal', '--agent', 'codex', '-f', 'lead')
  const lead = r.runDir('lead')
  asUser(t, r)
  // The disk refuses the one write that would have recorded the attempt.
  const unsaved = <T>(act: () => Promise<T>) => {
    const exec = DatabaseSync.prototype.exec
    const mock = t.mock.method(DatabaseSync.prototype, 'exec', function (this: DatabaseSync, sql: string) {
      if (sql !== 'COMMIT' || !this.isTransaction) return exec.call(this, sql)
      if (!this.prepare('SELECT changes() AS n').get()?.n) return exec.call(this, sql)
      mock.mock.restore()
      throw Object.assign(Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
    })
    return assert.rejects(act, /ENOSPC/)
  }
  const worker = read(dir).tasks[0].attempts.length
  await unsaved(() => launch(dir, 'api', { timeout: 30 }, 'resume'))
  assert.deepEqual([read(dir).tasks[0].attempts.length, writers(r)], [worker, []])
  await launch(dir, 'api', { timeout: 30 }, 'resume')
  assert.equal(read(dir).tasks[0].attempts.at(-1)!.session, read(dir).tasks[0].attempts[0].session)

  chatSendLeader(lead, 'one more thing')
  await unsaved(() => wake(lead))
  assert.deepEqual([readManaged(lead).leader.attempts.length, writers(r)], [1, []])
  await wake(lead)
  assert.deepEqual([readManaged(lead).leader.state, readManaged(lead).leader.attempts.length], ['idle', 2])
})

test('a stop that was asked for is kept when the record of it was lost', { timeout: 60000 }, async (t) => {
  const r = repo(t)
  r.stub(
    'codex',
    `
    console.log(JSON.stringify({type:'thread.started',thread_id:${JSON.stringify(sid)}}))
    setTimeout(()=>process.exit(8),40000)`,
  )
  r.init({
    singleVendorReason: 'offline test',
    tasks: [task('api', { tool: 'codex' }), task('web', { tool: 'codex' })],
    reviewer: { tool: 'codex' },
  })
  const dir = r.runDir()
  const attempt = (name: string) =>
    read(dir)
      .tasks.find((task) => task.id === name)!
      .attempts.at(-1)
  for (const name of ['api', 'web']) {
    r.call('claim', name)
    r.call('dispatch', name, '--timeout', '50')
    await until(() => attempt(name)?.pid, name + ' to start')
  }
  // The marker is written first. Here whatever was to record the stop in the Run never did.
  const api = attempt('api')!,
    web = attempt('web')!
  // One controller is gone as well, and its guard reads the marker. The other reads it itself.
  process.kill(api.owner!, 'SIGKILL')
  for (const run of [api, web]) fs.writeFileSync(run.log + '.stop', '')
  await until(() => !running(api.pid!) && read(dir).tasks[1].state !== 'running', 'both agents to end')
  assert.equal(r.call('recover', 'api').state, 'interrupted')
  const { tasks, mail } = read(dir)
  assert.deepEqual(
    tasks.map((task) => [task.state, task.userStopped]),
    [
      ['interrupted', true],
      ['interrupted', true],
    ],
  )
  // A stop is the user's. No completion is reported, and only the user may start either task again.
  assert.deepEqual(
    (mail ?? []).filter((m) => m.kind === 'worker_done'),
    [],
  )
  r.env.FLEET_ROLE = 'leader'
  for (const name of ['api', 'web']) assert.match(r.fail('resume', name).message, /Stopped by user/)
})

test('asking twice to stop the same attempt is one request', (t) => {
  const r = repo(t)
  r.stub('codex', started)
  r.init({ singleVendorReason: 'offline test', tasks: [task('api', { tool: 'codex' })], reviewer: { tool: 'codex' } })
  r.call('run', 'start goal', '--agent', 'codex', '-f', 'lead')
  // Both attempts are in progress under a controller that is alive: this process.
  for (const [run, name] of [
    ['lead', 'leader'],
    ['demo', 'api'],
  ]) {
    const dir = r.runDir(run)
    edit(dir, (s) => {
      const owner = name === 'leader' ? managedLeader(s) : s.tasks[0]
      owner.state = 'running'
      owner.attempts.push({
        id: name + '-run',
        agent: owner.agent,
        owner: process.pid,
        startedAt: new Date().toISOString(),
        state: 'running',
        log: path.join(dir, name + '.log'),
      })
    })
    const first = control(dir, name, {}, 'stop')
    assert.match(String(first), /stop requested/i)
    assert.equal(control(dir, name, {}, 'stop'), first)
    assert.ok(fs.existsSync(path.join(dir, name + '.log.stop')))
    const s = read(dir),
      owner = name === 'leader' ? managedLeader(s) : s.tasks[0]
    assert.deepEqual([owner.userStopped, owner.state], [true, 'running'])
  }
})
