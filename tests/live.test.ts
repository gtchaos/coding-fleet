import { conversations } from '../src/store/db/conversations.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { setTimeout as wait } from 'node:timers/promises'
import {
  codexPolicy,
  readManaged,
  repo,
  testFolder,
  sid,
  cli,
  typesKeys,
  openTerminal,
  openScreen,
  until,
} from './helpers.ts'
import { conversationHost } from '../src/runtime/conversations/conversation.ts'
import { claimSession } from '../src/runtime/agent-session/session.ts'
import { workspace } from '../src/store/workspace.ts'
import { version } from '../src/paths.ts'
import { openLiveSession } from '../src/agents/live.ts'
import { observe, route } from '../src/agents/agents.ts'
import { leaderPrompt, chatSendLeader, leaderBlockReason, send, wake } from '../src/runtime/orchestration/leader.ts'
import { connectLeader } from '../src/runtime/orchestration/leader-host.ts'
import { control } from '../src/runtime/orchestration/workers.ts'
import { managedLeader, edit, read, selectRuns } from '../src/store/store.ts'
import { DatabaseSync } from 'node:sqlite'
import { databaseFile, transaction, query } from '../src/store/db/orchestration-connection.ts'
import { updateActivity } from '../src/store/db/runs/activity.ts'
import { view } from '../src/store/view.ts'

const autoChat = 'node "' + cli + '" --permissions auto'
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

test('codex app-server live session stays warm across two turns and streams token deltas', async (t) => {
  const r = repo(t)
  const starts = path.join(r.tmp, 'starts')
  r.stub(
    'codex',
    String.raw`
    require('fs').writeFileSync(2,Buffer.alloc(1024*1024)) // A noisy CLI must not block the protocol.
    const fs=require('fs'), rl=require('readline')
    fs.appendFileSync(${JSON.stringify(starts)},String(process.pid)+'\n')
    if(process.argv[2]!=='app-server') process.exit(9)
    const send=m=>process.stdout.write(JSON.stringify(m)+'\n')
    let turn=0, base=0
    rl.createInterface({input:process.stdin}).on('line',line=>{
      const msg=JSON.parse(line)
      if(msg.method==='initialize') {
        if(msg.params.clientInfo.version!==${JSON.stringify(version())}) process.exit(10)
        return send({id:msg.id,result:{userAgent:'codex-test'}})
      }
      if(msg.method==='thread/resume') {
        base=1000
        send({method:'thread/tokenUsage/updated',params:{turnId:'before-resume',tokenUsage:{total:{totalTokens:base}}}})
        return send({id:msg.id,result:{${codexPolicy()},thread:{id:msg.params.threadId}}})
      }
      if(msg.method==='thread/start') return send({id:msg.id,result:{${codexPolicy()},thread:{id:${JSON.stringify(sid)}}}})
      if(msg.method==='turn/start'){
        const id='turn-'+(++turn), text=msg.params.input[0].text
        send({id:msg.id,result:{turn:{id,status:'inProgress'}}})
        send({method:'turn/started',params:{threadId:${JSON.stringify(sid)},turn:{id,status:'inProgress'}}})
        send({method:'item/started',params:{turnId:id,item:{type:'commandExecution',command:"/bin/zsh -lc 'git status'"}}})
        if(turn===1){
          const item={type:'agentMessage',phase:'commentary',id:'progress'}
          send({method:'item/started',params:{turnId:id,item}})
          send({method:'item/agentMessage/delta',params:{turnId:id,itemId:item.id,delta:'Checking.'}})
          send({method:'item/completed',params:{turnId:id,item:{...item,text:'Checking.'}}})
          send({method:'item/started',params:{turnId:id,item:{type:'agentMessage',phase:'final_answer'}}})
        }
        if(turn===2){
          send({method:'item/agentMessage/delta',params:{turnId:id,delta:'Checking.'}})
          send({method:'item/completed',params:{turnId:id,item:{type:'agentMessage',text:'Checking.'}}})
        }
        send({method:'item/agentMessage/delta',params:{turnId:id,delta:'Re:'}})
        send({method:'item/agentMessage/delta',params:{turnId:id,delta:' '+text}})
        if(turn===2) send({method:'item/completed',params:{turnId:id,item:{type:'agentMessage',text:'Re: '+text}}})
        const counts=n=>({inputTokens:n-5,outputTokens:5,totalTokens:n})
        const usage=(total,last)=>send({method:'thread/tokenUsage/updated',params:{turnId:id,tokenUsage:{total:counts(total),last:counts(last)}}})
        if(turn===1){
          usage(base+20,20)
          usage(base+42,22)
          usage(base+42,22)
        }else{
          usage(base+72,30)
          const full={inputTokens:0,outputTokens:0,totalTokens:128000}
          send({method:'thread/tokenUsage/updated',params:{turnId:id,tokenUsage:{total:full,last:full}}})
          usage(54,54)
        }
        send({method:'turn/completed',params:{turn:{id,status:'completed'}}})
      }
    })`,
  )
  const prev = process.env.PATH
  process.env.PATH = r.env.PATH
  t.after(() => {
    process.env.PATH = prev
  })
  const session = await openLiveSession(
    route({ tool: 'codex' }),
    r.cwd,
    { ...r.env, FLEET_ROLE: 'leader', FLEET_TURN: 'live-tok', FLEET_RUN: 'demo' },
    { auto: true, token: 'live-tok' },
  )
  t.after(() => session.close())
  const deltas1: string[] = [],
    progress: string[] = [],
    tools1: string[] = []
  const r1 = await session.turn(
    'first',
    { onProgress: (p) => progress.push(p), onDelta: (d) => deltas1.push(d), onTool: (x) => tools1.push(x) },
    5000,
  )
  assert.equal(r1.ok, true)
  assert.equal(r1.session, sid)
  assert.deepEqual(progress, ['Checking.'])
  assert.deepEqual(deltas1, ['Re:', ' first'])
  assert.deepEqual(tools1, ['$ git status'])
  assert.equal(r1.answer, 'Re: first')
  assert.equal(r1.tokens, 42)
  const deltas2: string[] = []
  const r2 = await session.turn('second', { onDelta: (d) => deltas2.push(d) }, 5000)
  assert.equal(r2.ok, true)
  // A preamble the agent finished is kept apart from the answer that follows, and the answer is the last message.
  assert.deepEqual(deltas2, ['Checking.', '\n\nRe:', ' second'])
  assert.equal(r2.answer, 'Re: second')
  assert.equal(r2.tokens, 84)
  // Both turns ran inside the exact same warm process (zero cold restart).
  assert.equal(fs.readFileSync(starts, 'utf8').trim().split('\n').length, 1)
  session.close()
  const resumed = await openLiveSession(route({ tool: 'codex' }), r.cwd, r.env, {
    old: sid,
    auto: true,
    token: 'resumed',
  })
  t.after(() => resumed.close())
  assert.equal((await resumed.turn('again', {}, 5000)).tokens, 42)
})

test('claude stream-json live session stays warm across two turns and streams partial text deltas', async (t) => {
  const r = repo(t)
  const starts = path.join(r.tmp, 'starts')
  r.stub(
    'claude',
    String.raw`
    require('fs').writeFileSync(2,Buffer.alloc(1024*1024)) // A noisy CLI must not block the protocol.
    const fs=require('fs'), rl=require('readline')
    fs.appendFileSync(${JSON.stringify(starts)},String(process.pid)+'\n')
    if(!process.argv.includes('--include-partial-messages')||!process.argv.includes('stream-json')) process.exit(9)
    const id=process.argv[process.argv.indexOf('--session-id')+1]
    rl.createInterface({input:process.stdin}).on('line',line=>{
      const msg=JSON.parse(line), content=msg.message.content
      const text=Array.isArray(content)?content[0].text:content
      if (Array.isArray(content)) fs.writeFileSync(${JSON.stringify(starts)}+'.image',JSON.stringify(content[1]))
      if (Array.isArray(content)) console.log(JSON.stringify(msg))
      console.log(JSON.stringify({type:'system',subtype:'init',session_id:id}))
      const ev=event=>console.log(JSON.stringify({type:'stream_event',event}))
      ev({type:'content_block_start',index:1,content_block:{type:'tool_use',id:'read',name:'Read',input:{}}})
      ev({type:'content_block_delta',index:1,delta:{type:'input_json_delta',partial_json:'{"file_path":"/work/repo'}})
      ev({type:'content_block_delta',index:1,delta:{type:'input_json_delta',partial_json:'/src/add.js"}'}})
      ev({type:'content_block_stop',index:1})
      ev({type:'content_block_start',index:2,content_block:{type:'tool_use',id:'bash',name:'Bash',input:{}}})
      ev({type:'content_block_delta',index:2,delta:{type:'input_json_delta',partial_json:'{"command":"npm test\\necho done"}'}})
      ev({type:'content_block_stop',index:2})
      console.log(JSON.stringify({type:'stream_event',event:{type:'content_block_delta',delta:{type:'text_delta',text:'Hi '}}}))
      console.log(JSON.stringify({type:'stream_event',event:{type:'content_block_delta',delta:{type:'text_delta',text}}}))
      console.log(JSON.stringify({type:'result',session_id:id,is_error:false,result:'Hi '+text,usage:{input_tokens:10,output_tokens:5,cache_read_input_tokens:7,cache_creation_input_tokens:2}}))
    })`,
  )
  const prev = process.env.PATH
  process.env.PATH = r.env.PATH
  t.after(() => {
    process.env.PATH = prev
  })
  const session = await openLiveSession(
    route({ tool: 'claude' }),
    r.cwd,
    { ...r.env, FLEET_ROLE: 'leader', FLEET_TURN: 'live-tok', FLEET_RUN: 'demo' },
    { auto: true, token: 'live-tok' },
  )
  t.after(() => session.close())
  const deltas: string[] = [],
    tools: string[] = [],
    ids: (string | undefined)[] = []
  const r1 = await session.turn(
    'one',
    {
      onDelta: (d) => deltas.push(d),
      onTool: (x, id) => {
        tools.push(x)
        ids.push(id)
      },
    },
    5000,
  )
  // A tool call shows what it works on, and a shell call shows the command.
  assert.deepEqual(ids, ['read', 'bash'])
  assert.deepEqual(tools, ['$ Read src/add.js', '$ npm test'])
  const image = path.join(r.tmp, 'shot.png')
  fs.writeFileSync(image, Buffer.from(png, 'base64'))
  const log: string[] = []
  const r2 = await session.turn(
    'two',
    { onDelta: (d) => deltas.push(d), onLog: (m) => log.push(JSON.stringify(m)) },
    5000,
    [{ index: 1, path: image, mimeType: 'image/png' }],
  )
  assert.ok(!log.join('').includes(png))
  assert.deepEqual(JSON.parse(fs.readFileSync(starts + '.image', 'utf8')), {
    type: 'image',
    source: { type: 'base64', media_type: 'image/png', data: png },
  })
  assert.equal(r1.ok, true)
  assert.equal(r2.ok, true)
  assert.deepEqual(deltas, ['Hi ', 'one', 'Hi ', 'two'])
  assert.equal(r1.tokens, 24)
  assert.equal(fs.readFileSync(starts, 'utf8').trim().split('\n').length, 1)
})

test('Antigravity binds the exact CLI model and requires confirmation of the selected session mode', async (t) => {
  const r = repo(t)
  r.stub(
    'agy',
    `
 let selected=false
 const config=currentValue=>[
  {id:'model',currentValue:'gemini-test',options:[{value:'gemini-test'}]},
  {id:'mode',currentValue,options:['default','plan','accept-edits','auto'].map(value=>({value}))},
 ]
 require('readline').createInterface({input:process.stdin}).on('line',line=>{
  const {id,method,params}=JSON.parse(line)
  const reply=result=>console.log(JSON.stringify({jsonrpc:'2.0',id,result}))
  if(method==='initialize')return reply({protocolVersion:1,agentCapabilities:{sessionCapabilities:{resume:{}}}})
  if(method==='session/new'||method==='session/resume')return reply({sessionId:'demo',configOptions:config('other'),
    models:{availableModels:[{modelId:'gemini-test-high'}]}})
  if(method==='session/set_model'){
    selected=params.modelId==='gemini-test-high'
    return reply({})
  }
  if(method==='session/set_config_option'){
   const ok=selected && params.configId==='mode' && process.env.EXPECT===params.value
   return reply({configOptions:config(ok?params.value:'other')})
  }
 })`,
  )
  const previous = process.env.PATH
  process.env.PATH = r.env.PATH
  t.after(() => {
    process.env.PATH = previous
  })
  const open = (deviceMode: 'plan' | 'ask' | 'auto' | 'edit', expected: string, old?: string) =>
    openLiveSession(
      { ...route({ tool: 'agy', model: 'gemini-test-high' }), deviceMode },
      r.cwd,
      { ...r.env, EXPECT: expected },
      { token: 'test', auto: deviceMode === 'auto', old },
    )
  for (const [mode, expected] of [
    ['ask', 'default'],
    ['plan', 'plan'],
    ['edit', 'accept-edits'],
    ['auto', 'auto'],
  ] as const) {
    const session = await open(mode, expected, mode === 'edit' ? 'demo' : undefined)
    session.close()
  }
  await assert.rejects(open('ask', 'auto'), /Unconfirmed ACP mode/)
})

test('live ACP sends image blocks only when the agent advertises image prompts', async (t) => {
  const r = repo(t),
    image = path.join(r.tmp, 'image.png')
  fs.writeFileSync(image, Buffer.from(png, 'base64'))
  r.stub(
    'agy',
    `
    require('fs').writeFileSync(2,Buffer.alloc(1024*1024)) // A noisy CLI must not block the protocol.
    require('readline').createInterface({input:process.stdin}).on('line',line=>{
      const {id,method,params}=JSON.parse(line)
      const reply=result=>console.log(JSON.stringify({jsonrpc:'2.0',id,result}))
      if(method==='initialize') return reply({protocolVersion:1,agentCapabilities:{promptCapabilities:{image:process.env.IMAGES==='true'}}})
      if(method==='session/new') return reply({sessionId:'demo',configOptions:[{id:'model',currentValue:'high',options:[{name:'Gemini High',value:'high'}]}]})
      if(method==='session/prompt') {
        require('fs').writeFileSync(process.env.TRACE,JSON.stringify(params.prompt))
        for (const sessionId of ['demo', 'foreign'])
          console.log(JSON.stringify({jsonrpc:'2.0',method:'session/update',params:{sessionId,update:{sessionUpdate:'usage_update',used:32,size:1024,_meta:'private'}}}))
        reply({stopReason:'end_turn'})
      }
    })`,
  )
  const prev = process.env.PATH
  process.env.PATH = r.env.PATH
  t.after(() => {
    process.env.PATH = prev
  })
  for (const supports of [false, true]) {
    const trace = path.join(r.tmp, 'trace-' + supports)
    const session = await openLiveSession(
      route({ tool: 'agy', model: 'Gemini High' }),
      r.cwd,
      { ...r.env, IMAGES: String(supports), TRACE: trace },
      { auto: true, token: 'test' },
    )
    try {
      const events: object[] = []
      const result = await session.turn('look', { onLog: (e) => events.push(e) }, 5000, [
        { index: 1, path: image, mimeType: 'image/png' },
      ])
      assert.ok(result.ok, result.error)
      assert.deepEqual(events, [{ type: 'usage_update', used: 32, size: 1024 }])
      assert.equal(result.tokens, undefined)
      assert.deepEqual(JSON.parse(fs.readFileSync(trace, 'utf8')), [
        { type: 'text', text: 'look' },
        ...(supports ? [{ type: 'image', mimeType: 'image/png', data: png }] : []),
      ])
    } finally {
      session.close()
    }
  }
})

test('observe keeps live session evidence confirmed and human chat seamlessly unblocks stopped or stale leaders', async (t) => {
  const r = repo(t)
  r.stub(
    'codex',
    String.raw`
    const prompt=process.argv.at(-1)
    console.log(JSON.stringify({type:'thread.started',thread_id:${JSON.stringify(sid)}}))
    console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'reply:'+prompt.slice(-40)}}))
    console.log(JSON.stringify({type:'turn.completed'}))
  `,
  )
  r.call('run', 'start goal', '--agent', 'codex', '-f', 'demo')
  const dir = r.runDir()

  const initial = read(dir)
  assert.match(leaderPrompt(initial, [initial.mail[0]], ''), /"action":"ack"/)

  // 1. Live log `{type:'session', sid}` preserves confirmed evidence during observe()/stop().
  const liveLog = path.join(dir, 'live-stale.log')
  fs.writeFileSync(liveLog, JSON.stringify({ type: 'session', sid }) + '\n')
  const deadPid = spawnSync(process.execPath, ['-e', '']).pid!
  edit(dir, (s) => {
    assert.ok(s.leader)
    s.leader.state = 'running'
    s.leader.attempts.push({
      id: 'stale-run',
      owner: deadPid,
      pid: deadPid,
      agent: s.leader.agent,
      argv: ['codex', 'live'],
      session: sid,
      requested: sid,
      resuming: true,
      evidence: 'confirmed',
      startedAt: new Date().toISOString(),
      state: 'running',
      log: liveLog,
    })
  })
  const observed = { log: liveLog, session: sid, requested: sid, resuming: true, evidence: 'confirmed' as const }
  observe('codex', observed)
  assert.equal(observed.evidence, 'confirmed')

  // 2. Stopping a stale leader marks userStopped + blocked; autonomous send/wake stay refused,
  //    while human chatSendLeader unblocks and resumes cleanly.
  control(dir, 'leader', { attempt: 'stale-run' }, 'stop')
  assert.equal(readManaged(dir).leader.state, 'blocked')
  assert.equal(readManaged(dir).leader.userStopped, true)
  assert.equal(readManaged(dir).leader.attempts.at(-1)!.evidence, 'confirmed')
  assert.equal(leaderBlockReason(view(dir, 'leader').tasks[0]), undefined)
  assert.throws(() => send(dir, 'leader', 'blocked cli'), /Leader paused/)

  // Agents must never bypass userStopped via chatSendLeader.
  const prevRole = process.env.FLEET_ROLE
  process.env.FLEET_ROLE = 'worker'
  try {
    assert.throws(() => chatSendLeader(dir, 'from worker'), /Only a user/)
  } finally {
    if (prevRole === undefined) delete process.env.FLEET_ROLE
    else process.env.FLEET_ROLE = prevRole
  }

  // Even if an older persisted run had `evidence:'unverified'`, chatSendLeader + wake resumes the prior confirmed session.
  edit(dir, (s) => {
    managedLeader(s).attempts.at(-1)!.evidence = 'unverified'
  })
  const prevPath = process.env.PATH
  process.env.PATH = r.env.PATH
  t.after(() => {
    process.env.PATH = prevPath
  })
  chatSendLeader(dir, 'keep going')
  assert.equal(readManaged(dir).leader.state, 'idle')
  assert.equal(readManaged(dir).leader.userStopped, undefined)
  const woken = await wake(dir)
  assert.equal(woken.lastTurn, 'passed')
  assert.equal(readManaged(dir).leader.attempts.at(-1)!.session, sid)

  // 3. Stale leader can be continued directly from chat without manual `s -> y` first.
  const deadPid2 = spawnSync(process.execPath, ['-e', '']).pid!
  const staleLog2 = path.join(dir, 'live-stale-2.log')
  fs.writeFileSync(staleLog2, JSON.stringify({ type: 'session', sid }) + '\n')
  edit(dir, (s) => {
    assert.ok(s.leader)
    s.leader.state = 'running'
    s.leader.attempts.push({
      id: 'stale-run-2',
      owner: deadPid2,
      pid: deadPid2,
      agent: s.leader.agent,
      argv: ['codex', 'live'],
      session: sid,
      requested: sid,
      resuming: true,
      evidence: 'confirmed',
      startedAt: new Date().toISOString(),
      state: 'running',
      log: staleLog2,
    })
  })
  assert.equal(view(dir, 'leader').tasks[0].state, 'stale')
  assert.equal(leaderBlockReason(view(dir, 'leader').tasks[0]), undefined)
  chatSendLeader(dir, 'recover directly')
  assert.equal(readManaged(dir).leader.state, 'idle')
  assert.equal(readManaged(dir).leader.attempts.at(-1)!.state, 'interrupted')

  // 4. Hard blocks (login_required, quota_exhausted, mismatch) remain strictly read-only and refused.
  for (const [failure, pattern] of [
    ['login_required', /Sign in locally/],
    ['quota_exhausted', /Quota exhausted/],
    ['mismatch', /Session conflict/],
  ] as const) {
    edit(dir, (s) => {
      const leader = managedLeader(s)
      leader.state = 'blocked'
      const attempt = leader.attempts.at(-1)!
      attempt.failure = failure === 'mismatch' ? undefined : failure
      if (failure === 'mismatch') attempt.evidence = 'mismatch'
    })
    assert.match(leaderBlockReason(view(dir, 'leader').tasks[0]) ?? '', pattern)
    assert.throws(() => chatSendLeader(dir, 'should fail'), pattern)
  }
})

test('fleet --resume opens a user-stopped leader directly in editable chat and continues on Enter', {
  skip: !typesKeys,
  timeout: 25000,
}, async (t) => {
  const r = repo(t)
  r.stub(
    'codex',
    String.raw`
    const rl=require('readline')
    if (process.argv[2]==='app-server') {
      const send=m=>process.stdout.write(JSON.stringify(m)+'\n')
      rl.createInterface({input:process.stdin}).on('line',line=>{
        const msg=JSON.parse(line)
        if(msg.method==='initialize') return send({id:msg.id,result:{userAgent:'codex-test'}})
        if(msg.method==='thread/resume' || msg.method==='thread/start') return send({id:msg.id,result:{${codexPolicy()},thread:{id:${JSON.stringify(sid)}}}})
        if(msg.method==='turn/start'){
          const id='t1', text=msg.params.input[0].text
          send({id:msg.id,result:{turn:{id,status:'inProgress'}}})
          send({method:'item/agentMessage/delta',params:{turnId:id,delta:'resumed-ok'}})
          send({method:'turn/completed',params:{turn:{id,status:'completed'}}})
        }
      })
      return
    }
    console.log(JSON.stringify({type:'thread.started',thread_id:${JSON.stringify(sid)}}))
    console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'initial-ok'}}))
    console.log(JSON.stringify({type:'turn.completed'}))
  `,
  )
  r.call('run', 'first step', '--agent', 'codex', '-f', 'demo')
  const dir = r.runDir()
  edit(dir, (s) => {
    assert.ok(s.leader)
    s.leader.state = 'blocked'
    s.leader.userStopped = true
    s.leader.error = 'user_stopped'
  })

  const child = openTerminal('stty rows 24 cols 120; node "' + cli + '" --resume demo', {
    cwd: r.cwd,
    env: { ...r.env, TERM: 'xterm-256color', NO_COLOR: '1' },
  })
  t.after(() => {
    if (child.exitCode === null) child.kill()
  })
  let out = '',
    step = 0
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('Timed out at step ' + step + ': ' + out.slice(-500))), 20000)
    child.stdout.on('data', (chunk) => {
      out += chunk
      if (step === 0 && out.includes('Paused · Enter message to continue')) {
        step++
        child.stdin.write('continue now\r')
      } else if (step === 1 && out.includes('resumed-ok')) {
        step++
        clearTimeout(timer)
        child.stdin.write('\x04')
      }
    })
    child.on('exit', (code) => {
      clearTimeout(timer)
      code === 0 ? resolve() : reject(Error(out.slice(-500)))
    })
  })
  assert.equal(step, 2)
  const final = readManaged(dir)
  assert.equal(final.leader.state, 'idle')
  assert.equal(final.leader.userStopped, undefined)
  assert.equal(final.leader.attempts.at(-1)!.session, sid)
})

// Holds each turn open until the test creates a file, like a leader that is still thinking.
const slowCodex = (
  starts: string,
  go: string,
  ready = '',
  answer = '',
  { resumeOnly = false, session = sid, loseReply = false } = {},
) => String.raw`
  const fs=require('fs'), rl=require('readline')
  if(process.argv[2]!=='app-server') process.exit(9)
  const send=m=>process.stdout.write(JSON.stringify(m)+'\n')
  let n=0
  setTimeout(()=>process.exit(8),30000) // A failed test leaves nothing behind.
  rl.createInterface({input:process.stdin}).on('line',line=>{
    const msg=JSON.parse(line)
    if(msg.method==='initialize') {
      const ready=${JSON.stringify(ready)}
      const initialize=()=>send({id:msg.id,result:{}})
      if(!ready) return initialize()
      const timer=setInterval(()=>{if(fs.existsSync(ready)){clearInterval(timer);initialize()}},25)
      return
    }
    if(msg.method==='thread/start'||msg.method==='thread/resume') {
      if(${resumeOnly} && (msg.method!=='thread/resume'||msg.params.threadId!==${JSON.stringify(sid)})) process.exit(7)
      return send({id:msg.id,result:{${codexPolicy()},thread:{id:${JSON.stringify(session)}}}})
    }
    if(msg.method==='turn/interrupt') return send({method:'turn/completed',params:{turn:{id:msg.params.turnId,status:'interrupted'}}})
    if(msg.method!=='turn/start') return
    fs.appendFileSync(${JSON.stringify(starts)}+'.inputs',JSON.stringify(msg.params.input)+'\n')
    fs.appendFileSync(${JSON.stringify(starts)}+'.prompts',JSON.stringify(msg.params.input[0].text)+'\n')
    if(${loseReply}) process.exit(1)
    const id='turn-'+(++n)
    fs.appendFileSync(${JSON.stringify(starts)},process.pid+'\n')
    send({id:msg.id,result:{turn:{id,status:'inProgress'}}})
    const answer=${JSON.stringify(answer)}
    const item={type:'agentMessage',phase:answer?'final_answer':'commentary',id:'progress'}
    send({method:'item/started',params:{turnId:id,item}})
    for (const delta of answer ? [answer.slice(0,2000),answer.slice(2000)].filter(Boolean) : ['working on it'])
      send({method:'item/agentMessage/delta',params:{turnId:id,itemId:item.id,delta}})
    if(!answer) send({method:'item/completed',params:{turnId:id,item:{...item,text:'working on it'}}})
    const timer=setInterval(()=>{
      if(!fs.existsSync(${JSON.stringify(go)})) return
      clearInterval(timer)
      send({method:'item/completed',params:{turnId:id,item:{type:'agentMessage',text:answer||'finished '+id}}})
      send({method:'turn/completed',params:{turn:{id,status:'completed'}}})
    },50)
  })`
test('a Run-free live chat streams privately, keeps its writer while idle and reconnects to the same session', async (t) => {
  const r = testFolder(t)
  const previous = process.env.PATH
  process.env.PATH = r.env.PATH
  t.after(() => {
    process.env.PATH = previous
  })
  const starts = path.join(r.tmp, 'starts'),
    go = path.join(r.tmp, 'go')
  const answer = 'First ' + '蓝'.repeat(10000) + ' last'
  r.stub(
    'codex',
    `if(process.env.FLEET_ROLE!==':chat'||!process.env.FLEET_TURN||process.env.FLEET_RUN) process.exit(7);` +
      slowCodex(starts, go, '', answer),
  )
  const ws = workspace(r.cwd),
    agent = route({ tool: 'codex' })
  const a = conversationHost(ws, 'owner', agent),
    b = conversationHost(ws, 'owner', agent)
  const { conversation } = a.send({ request: 'first', body: 'Hello' })
  try {
    let visible = ''
    const reply = a.turn(conversation, {
      onDelta(text) {
        visible += text
        throw Error('viewer disconnected')
      },
    })
    await until(() => visible === answer, 'complete stream')
    assert.equal(a.preview(conversation), answer)
    assert.equal(b.preview(conversation), answer.slice(0, 2000))
    assert.equal(conversationHost(ws, 'other', agent).preview(conversation), undefined)
    assert.equal(await b.turn(conversation), undefined)
    const pid = Number(fs.readFileSync(starts, 'utf8'))
    fs.writeFileSync(go, '')
    await reply
    assert.equal(a.preview(conversation), undefined)
    assert.equal(b.history(conversation)?.at(-1)?.body, answer)
    assert.throws(() => claimSession(r.tmp, 'leader', agent, sid), /already controlled/)
    const next = { conversation, request: 'second', body: 'Again' }
    a.send(next)
    assert.throws(() => conversationHost(ws, 'owner', { ...agent, model: 'other' }).send(next), /route changed/)
    await assert.rejects(b.turn(conversation), /already controlled/)
    const logs = path.join(r.tmp, '.coding-fleet', 'chat-logs')
    assert.deepEqual(fs.readdirSync(logs), [])
    fs.rmSync(logs, { recursive: true })
    fs.writeFileSync(logs, 'unavailable')
    transaction((db) =>
      db.exec(`CREATE TRIGGER full BEFORE INSERT ON conversation_items WHEN NEW.kind='reply'
      BEGIN SELECT RAISE(ABORT,'no space'); END`),
    )
    await assert.rejects(a.turn(conversation), /no space/)
    assert.equal(a.preview(conversation), answer)
    assert.equal(b.preview(conversation), undefined)
    assert.equal(await b.turn(conversation), undefined)
    transaction((db) => db.exec('DROP TRIGGER full'))
    await a.turn(conversation)
    assert.equal(a.preview(conversation), undefined)
    assert.equal(a.history(conversation)?.at(-1)?.body, answer)
    assert.equal(fs.readFileSync(starts, 'utf8'), `${pid}\n${pid}\n`)
    a.close(conversation)
    await until(() => !running(pid), 'protocol child to exit')
    b.send({ conversation, request: 'third', body: 'Continue' })
    r.stub('codex', slowCodex(starts, go, '', answer, { resumeOnly: true }))
    await b.turn(conversation)
    assert.deepEqual(
      fs
        .readFileSync(starts + '.prompts', 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line)),
      ['Hello', 'Again', 'Continue'],
    )
    assert.equal(b.history(conversation)?.length, 6)
    assert.equal(
      query((db) => db.prepare('SELECT count(*) AS n FROM runs').get()?.n),
      0,
    )
  } finally {
    a.close(conversation)
    b.close(conversation)
  }
})

test('host death releases only a pre-submit claim; a submitted chat stays fenced after restart', {
  timeout: 45000,
}, async (t) => {
  const r = testFolder(t)
  const starts = path.join(r.tmp, 'starts'),
    ready = path.join(r.tmp, 'ready'),
    go = path.join(r.tmp, 'go')
  r.stub('codex', slowCodex(starts, go, ready, 'partial reply'))
  const previous = process.env.PATH
  process.env.PATH = r.env.PATH
  t.after(() => {
    process.env.PATH = previous
  })
  const ws = workspace(r.cwd),
    agent = route({ tool: 'codex' })
  const host = conversationHost(ws, 'owner', agent)
  const first = { request: 'first', body: 'Send only once' }
  const receipt = host.send(first)
  const { conversation } = receipt
  host.send({ conversation, request: 'second', body: 'Next' })
  const code = `import {conversationHost} from '${new URL('../src/runtime/conversations/conversation.ts', import.meta.url)}'
    import {workspace} from '${new URL('../src/store/workspace.ts', import.meta.url)}'
    const host=conversationHost(workspace(process.cwd()),'owner',${JSON.stringify(agent)})
    await host.turn(${JSON.stringify(conversation)})`
  async function crash(phase: string) {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
      cwd: r.cwd,
      env: r.env,
      stdio: 'ignore',
    })
    const exited = once(child, 'exit')
    try {
      await until(() => host.work()[0]?.phase === phase, 'chat phase ' + phase)
      if (phase === 'submitting') await until(() => host.preview(conversation) === 'partial reply', 'preview')
      assert.equal(host.recover(), 0)
      assert.equal(await host.turn(conversation), undefined)
    } finally {
      child.kill('SIGKILL')
      await exited
    }
    assert.equal(conversationHost(ws, 'other', agent).recover(), 0)
    assert.equal(host.work()[0]?.phase, phase)
  }
  await crash('claimed')
  transaction((db) =>
    db.exec(`UPDATE conversations SET paused=1;
    CREATE TRIGGER full BEFORE UPDATE OF attempt_id ON conversation_items
    BEGIN SELECT RAISE(ABORT,'no space'); END`),
  )
  assert.throws(() => host.recover(), /no space/)
  assert.equal(host.work()[0]?.phase, 'claimed')
  transaction((db) => db.exec('DROP TRIGGER full'))
  // A dead controller is recorded whichever model the owner selects now.
  const otherModel = conversationHost(ws, 'owner', { ...agent, model: 'other' })
  assert.equal(otherModel.recover(), 1)
  assert.equal(host.recover(), 0)
  assert.deepEqual(host.work(), [])
  transaction((db) => db.exec('UPDATE conversations SET paused=0'))
  assert.equal(host.work()[0]?.phase, 'queued')
  assert.equal(fs.existsSync(starts + '.prompts'), false)
  fs.writeFileSync(ready, '')
  await crash('submitting')
  const restarted = conversationHost(ws, 'owner', agent)
  assert.deepEqual(restarted.send(first), receipt)
  assert.equal(otherModel.recover(), 1)
  assert.equal(restarted.recover(), 0)
  assert.equal(restarted.work()[0]?.phase, 'uncertain')
  assert.deepEqual(otherModel.work(), [])
  assert.deepEqual(otherModel.held(), restarted.held())
  assert.equal(restarted.preview(conversation), undefined)
  assert.equal(await restarted.turn(conversation), undefined)
  assert.equal(restarted.history(conversation)?.length, 2)
  assert.equal(fs.readFileSync(starts + '.prompts', 'utf8'), '"Send only once"\n')
  assert.deepEqual(fs.readdirSync(path.join(r.tmp, '.coding-fleet', 'chat-logs')), [])
  otherModel.abandon(otherModel.held()[0])
  assert.equal(restarted.work()[0]?.phase, 'queued')
})

test('a live chat never repeats an uncertain submission or silently continues on a replacement thread', async (t) => {
  const r = testFolder(t)
  const previous = process.env.PATH
  process.env.PATH = r.env.PATH
  t.after(() => {
    process.env.PATH = previous
  })
  const starts = path.join(r.tmp, 'starts'),
    go = path.join(r.tmp, 'go')
  const stub = slowCodex(starts, go)
  r.stub('codex', stub)
  const ws = workspace(r.cwd),
    agent = route({ tool: 'codex' })
  const a = conversationHost(ws, 'owner', agent)
  let held: ReturnType<typeof conversationHost> | undefined
  const { conversation } = a.send({ request: 'first', body: 'One' })
  try {
    fs.writeFileSync(go, '')
    await a.turn(conversation)
    a.close(conversation)
    await until(() => !running(Number(fs.readFileSync(starts, 'utf8'))), 'first protocol child to exit')
    a.send({ conversation, request: 'second', body: 'Two' })
    const wrong = starts + '.wrong'
    r.stub(
      'codex',
      `require('fs').writeFileSync(${JSON.stringify(wrong)},String(process.pid));` +
        slowCodex(starts, go, '', '', { session: '12345678-1234-1234-1234-123456789abd' }),
    )
    // A failed cleanup write must remain retryable even while this controller is alive.
    function blockCleanup() {
      transaction((db) =>
        db.exec(`CREATE TRIGGER full BEFORE UPDATE OF phase ON conversation_attempts
        WHEN NEW.phase IN ('released','uncertain')
        BEGIN SELECT RAISE(ABORT,'no space'); END`),
      )
    }
    blockCleanup()
    await assert.rejects(a.turn(conversation), /no space/)
    assert.equal(a.work()[0].phase, 'claimed')
    transaction((db) => db.exec('DROP TRIGGER full'))
    await assert.rejects(a.turn(conversation), /Unconfirmed chat session/)
    assert.equal(a.work()[0].phase, 'queued')
    await until(() => !running(Number(fs.readFileSync(wrong, 'utf8'))), 'mismatched child to exit')
    assert.equal(fs.readFileSync(starts + '.prompts', 'utf8'), '"One"\n')
    r.stub('codex', slowCodex(starts, go, '', '', { loseReply: true }))
    blockCleanup()
    await assert.rejects(a.turn(conversation), /no space/)
    assert.equal(a.work()[0].phase, 'submitting')
    await assert.rejects(a.turn(conversation), /no space/)
    transaction((db) => db.exec('DROP TRIGGER full'))
    await assert.rejects(a.turn(conversation), /unconfirmed/)
    const b = conversationHost(ws, 'owner', agent)
    held = b
    assert.equal(b.work()[0]?.phase, 'uncertain')
    assert.equal(await b.turn(conversation), undefined)
    assert.equal(fs.readFileSync(starts + '.prompts', 'utf8'), '"One"\n"Two"\n')
    assert.equal(b.history(conversation)?.length, 3)
    // Once the owner abandons the turn, the same session answers the next input only.
    b.send({ conversation, request: 'third', body: 'Three' })
    b.abandon({ conversation, attempt: b.work()[0].attempt! })
    r.stub('codex', stub)
    await b.turn(conversation)
    assert.equal(fs.readFileSync(starts + '.prompts', 'utf8'), '"One"\n"Two"\n"Three"\n')
    assert.deepEqual(
      b.history(conversation)?.map((item) => item.phase ?? item.from),
      ['settled', 'agent', 'abandoned', 'settled', 'agent'],
    )
  } finally {
    a.close(conversation)
    held?.close(conversation)
  }
})

const running = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

for (const mode of ['Run', 'Conversation'])
  test(mode + ' Ctrl+V attaches screenshots to only their own Codex turn and Backspace removes a marker', {
    skip: !typesKeys,
    timeout: 30000,
  }, async (t) => {
    const r = repo(t),
      go = path.join(r.tmp, 'go'),
      starts = path.join(r.tmp, 'starts')
    r.stub('codex', slowCodex(starts, go))
    const mock = path.join(r.tmp, 'mock.mjs')
    // Replace only Pi's native clipboard in the TUI process. Never touch the developer's clipboard.
    fs.writeFileSync(
      mock,
      `
    import {registerHooks} from 'node:module'
    const source="let reads=0; export const getNativeClipboard=()=>({getImage:async()=>++reads<=4?Buffer.from('${png}','base64'):null,getText:async()=>'literal [Image #1]'})"
    registerHooks({resolve(name,ctx,next){
      if(name==='@earendil-works/pi-tui' && ctx.parentURL?.endsWith('/tui/clipboard.ts'))
        return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(source)}
      return next(name,ctx)
    }})`,
    )
    const s = openScreen('node --import "' + mock + '" "' + cli + '"', 120, 24, {
      cwd: r.cwd,
      env: { ...r.env, TERM: 'xterm' },
    })
    t.after(() => s.child.kill())
    await s.see('Ask a question')
    s.type((mode === 'Run' ? '@leader ' : '') + '\x16\x16')
    await s.see('[Image #2]')
    s.type('\x7f')
    await s.see(/^(?![\s\S]*Image #2)[\s\S]*\[Image #1\]/)
    assert.deepEqual(r.call('list'), [])
    s.type(' 对比\x16')
    await s.see('对比[Image #2]')
    s.type('\r')
    await s.see('Agent permissions for new chats')
    s.type('\x1b')
    await s.see('对比[Image #2]')
    s.type('\r')
    await s.see('Enter save and send')
    s.type('\x1b[B\r')
    await s.see('working on it')
    const turns = () =>
      fs
        .readFileSync(starts + '.inputs', 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
    const [prompt, ...images] = turns()[0]
    assert.match(prompt.text, /\[Image #1\] 对比\[Image #2\]/)
    assert.equal(images.length, 2)
    for (const image of images) {
      if (mode === 'Run') {
        assert.equal(image.type, 'localImage')
        assert.equal(fs.readFileSync(image.path, 'base64'), png)
        assert.equal(fs.statSync(image.path).mode & 0o077, 0)
      } else assert.deepEqual(image, { type: 'image', url: 'data:image/png;base64,' + png })
    }
    if (mode === 'Run') assert.notEqual(images[0].path, images[1].path)
    s.type('@leader\x16')
    await s.see('@leader [Image #1]')
    s.type('\t')
    await s.see('You · waiting')
    fs.writeFileSync(go, '')
    await s.see('finished turn-2')
    assert.equal(turns()[1].length, 2)
    if (mode === 'Run') assert.notEqual(turns()[1][1].path, images[0].path)
    else assert.deepEqual(turns()[1][1], images[0])
    s.type('\x16')
    await s.see('literal [Image #1]')
    s.type('\r')
    await s.see('finished turn-3')
    assert.equal(turns()[2].length, 1)
    s.type('\x04')
    assert.equal(await s.exited, 0)
    if (mode === 'Run') {
      const state = r.call('history')
      assert.doesNotMatch(JSON.stringify(state), new RegExp(png.slice(0, 15)))
      assert.equal(state.mail[0].body, '[Image #1] 对比[Image #2]')
      return
    }
    const chat = conversations(workspace(r.cwd), 'owner')
    const messages = chat.history(chat.list()[0].conversation)!
    assert.doesNotMatch(JSON.stringify(messages), new RegExp(png.slice(0, 15)))
    assert.equal(messages[0].body, '[Image #1] 对比[Image #2]')
    assert.deepEqual(messages[0].images, [1, 2])
    assert.equal(chat.list().length, 1)
    assert.deepEqual(r.call('list'), [])
  })

test('a cold start keeps the first message above progress on the same row through completion', {
  skip: !typesKeys,
  timeout: 25000,
}, async (t) => {
  const r = repo(t),
    ready = path.join(r.tmp, 'ready'),
    go = path.join(r.tmp, 'go')
  r.stub('codex', slowCodex(path.join(r.tmp, 'starts'), go, ready))
  const started = performance.now()
  const screen = openScreen(autoChat, 120, 24, {
    cwd: r.cwd,
    env: { ...r.env, TERM: 'xterm-256color' },
  })
  t.after(() => screen.child.kill())
  await screen.see('Ask a question')
  screen.type('hello')
  await screen.see('❯ hello')
  const editable = performance.now()
  const row = (frame: string, text = '❯ hello') => frame.split('\n').findIndex((line) => line.includes(text))
  const reportTimings = process.env.FLEET_TEST_STARTUP_TIMINGS === '1'
  const submitted = performance.now()
  screen.type('\r')
  if (reportTimings) {
    await screen.see(/Sending…|Queued/)
    t.diagnostic(`launch to editable: ${Math.round(editable - started)} ms`)
    t.diagnostic(`submit to feedback: ${Math.round(performance.now() - submitted)} ms`)
  }
  const queued = await screen.see('Queued')
  if (reportTimings) t.diagnostic(`submit to queued: ${Math.round(performance.now() - submitted)} ms`)
  assert.doesNotMatch(queued, /You · waiting|1 queued|Sending…/)
  assert.ok(row(queued) >= 0)
  assert.equal(row(queued, 'Queued'), row(queued) + 3, queued)
  assert.equal(row(queued, 'Ask Fleet anything'), row(queued, 'Queued') + 3, queued)
  assert.doesNotMatch(queued, /Tip:|esc to interrupt|\(0s\b/)
  fs.writeFileSync(ready, '')
  const running = await screen.see('working on it')
  assert.match(running, /1 active · F2 to view/)
  assert.equal(row(running), row(queued))
  assert.equal(row(running, 'working on it'), row(queued, 'Queued'))
  assert.equal(row(running, 'Working ('), row(running, 'working on it') + 2, running)
  assert.equal(row(running, 'Ask Fleet anything'), row(running, 'Working (') + 3, running)
  fs.writeFileSync(go, '')
  const done = await screen.see('  finished turn-1')
  assert.doesNotMatch(done, /F2 to view|esc to interrupt|Working \(/)
  assert.match(done, /← for agents · \? for shortcuts/)
  assert.equal(row(done), row(queued))
  assert.equal(row(done, 'Ask Fleet anything'), row(done, '  finished turn-1') + 3, done)
  fs.rmSync(go)
  screen.type('@leader second question\r')
  const warmRow = (frame: string) => frame.split('\n').findIndex((line) => line.includes('❯ second question'))
  const sent = await screen.see('❯ second question')
  assert.ok(warmRow(sent) > row(sent))
  assert.doesNotMatch(sent, /You · waiting|1 queued/)
  assert.equal(warmRow(await screen.see('working on it')), warmRow(sent))
  fs.writeFileSync(go, '')
  assert.equal(warmRow(await screen.see('  finished turn-2')), warmRow(sent))
  screen.type('\x04')
  assert.equal(await screen.exited, 0)
})

test('short replies stay anchored when a small terminal fills and history stays put during completion', {
  skip: !typesKeys,
  timeout: 25000,
}, async (t) => {
  const r = repo(t),
    go = path.join(r.tmp, 'go')
  r.stub('codex', slowCodex(path.join(r.tmp, 'starts'), go))
  const screen = openScreen(autoChat, 80, 16, {
    cwd: r.cwd,
    env: { ...r.env, TERM: 'xterm-256color' },
  })
  t.after(() => screen.child.kill())
  await screen.see('Ask a question')
  for (let i = 1; i <= 5; i++) {
    const message = 'hello' + i
    const row = (frame: string) => frame.split('\n').findIndex((line) => line.includes('❯ ' + message))
    screen.type(message + '\r')
    const sent = row(await screen.see('❯ ' + message))
    assert.ok(sent >= 0)
    const active = await screen.see('working on it')
    assert.equal(row(active), sent)
    const lines = active.split('\n').map((line) => line.trim())
    const progress = lines.findIndex((line) => line.includes('working on it'))
    const status = lines.findIndex((line) => line.includes('Working ('))
    const prompt = lines.findIndex((line) => line.includes('Ask Fleet anything'))
    // The user band and composer each include a shaded padding row.
    assert.equal(progress - sent, 3, active)
    assert.equal(prompt - status, 3, active)
    assert.equal(lines[status - 1], '')
    assert.equal(lines[status + 1], '')
    assert.equal(status - progress, 2, active)
    assert.doesNotMatch(active, /Tip:/)
    if (i === 5) {
      screen.type('\x1b[5~')
      const history = await screen.see('  finished turn-3')
      assert.doesNotMatch(history, /❯ hello5/)
      fs.writeFileSync(go, '')
      const settled = await screen.see(/^(?![\s\S]*Working \()[\s\S]*❯ hello5/)
      // The released status rows expose more text below the same page.
      assert.deepEqual(settled.split('\n').slice(0, status - 1), history.split('\n').slice(0, status - 1))
      screen.type('\x1b[6~')
    } else fs.writeFileSync(go, '')
    assert.equal(row(await screen.see('  finished turn-' + i)), sent)
    fs.rmSync(go)
  }
  screen.type('\x04')
  assert.equal(await screen.exited, 0)
})

test('a one-line streamed greeting replaces the loader without moving the editor or footer', {
  skip: !typesKeys,
  timeout: 25000,
}, async (t) => {
  const r = repo(t),
    go = path.join(r.tmp, 'go'),
    ready = path.join(r.tmp, 'ready')
  r.stub('codex', slowCodex(path.join(r.tmp, 'starts'), go, ready, 'Hello! 👋'))
  const screen = openScreen(autoChat, 120, 24, {
    cwd: r.cwd,
    env: { ...r.env, TERM: 'xterm-256color' },
  })
  t.after(() => screen.child.kill())
  await screen.see('Ask a question')
  screen.type('hello\r')
  const queued = await screen.see(/Queued[\s\S]*codex ·/)
  const cursor = screen.cursor()
  const row = (frame: string, text: string) => frame.split('\n').findIndex((line) => line.includes(text))
  fs.writeFileSync(ready, '')
  const streaming = await screen.see(/Hello! 👋[\s\S]*Streaming \(/)
  const during = screen.cursor()
  fs.writeFileSync(go, '')
  const done = await screen.see(/^(?![\s\S]*Streaming \()[\s\S]*Hello! 👋/)
  assert.deepEqual(during, cursor, streaming)
  assert.deepEqual(screen.cursor(), cursor, done)
  assert.match(streaming, /esc to interrupt/)
  for (const frame of [streaming, done]) {
    assert.match(frame, /^  Hello! 👋 *$/m)
    assert.equal(row(frame, 'Hello!'), row(queued, 'Queued'))
    assert.equal(row(frame, 'codex ·'), row(queued, 'codex ·'))
  }
  screen.type('\x04')
  assert.equal(await screen.exited, 0)
})

test('a long streamed answer settles on the same row and transcript navigation preserves the draft', {
  skip: !typesKeys,
  timeout: 25000,
}, async (t) => {
  const r = repo(t),
    go = path.join(r.tmp, 'go')
  // Fill the last line exactly. A decoration appended to the Markdown would wrap onto another row.
  const answer = Array.from({ length: 32 }, (_, i) => '段落 ' + (i + 1)).join('\n\n') + 'x'.repeat(69)
  r.stub('codex', slowCodex(path.join(r.tmp, 'starts'), go, '', answer))
  const screen = openScreen(autoChat, 80, 16, {
    cwd: r.cwd,
    env: { ...r.env, TERM: 'xterm-256color', NO_COLOR: undefined },
  })
  t.after(() => screen.child.kill())
  await screen.see('Ask a question')
  screen.type('long\r')
  const row = (frame: string) => frame.split('\n').findIndex((line) => line.includes('段落 32'))
  const streaming = await screen.see(/段落 32x+[\s\S]*Streaming \(/)
  fs.writeFileSync(go, '')
  const done = await screen.see(/^(?![\s\S]*Streaming \()[\s\S]*段落 32x+/)
  assert.equal(row(done), row(streaming))
  const cursor = screen.cursor()
  // With reporting off, alternate-screen terminals can turn wheel motion into history keys.
  assert.ok(screen.raw().includes('\x1b[?1000h') && screen.raw().includes('\x1b[?1006h'))
  const wheelUp = '\x1b[<64;10;3M',
    wheelDown = '\x1b[<65;10;3M'
  screen.type(wheelUp.repeat(80))
  assert.match(await screen.see('❯ long'), /Ask Fleet anything/)
  screen.type(wheelDown.repeat(80))
  await screen.see('段落 32')
  screen.type('中文草稿')
  await screen.see('❯ 中文草稿')
  const draft = screen.cursor()
  // Trackpad bursts over the editor itself must also scroll only the transcript.
  screen.type(('\x1b[<64;4;' + (draft.row + 1) + 'M').repeat(80))
  assert.match(await screen.see('❯ long'), /❯ 中文草稿/)
  screen.type(wheelDown.repeat(80))
  assert.match(await screen.see('段落 32'), /❯ 中文草稿/)
  assert.deepEqual(screen.cursor(), draft)
  screen.type('\x15\x1b[A')
  await screen.see('❯ long')
  screen.type('\x1b[B')
  await screen.see('Ask Fleet anything')
  screen.type('/')
  assert.match(await screen.see('› /agents'), /› \/agents[\s\S]*❯ \//)
  assert.equal(screen.cursor().row, cursor.row)
  screen.type('\x15')
  await screen.see('Ask Fleet anything')
  screen.type('草稿\x14')
  await screen.see('Transcript · PgUp')
  screen.type('\x1bOR')
  await screen.see('Find in transcript')
  screen.type('段落 12')
  await screen.see('1/1')
  screen.type('?')
  await screen.see('No matches')
  screen.type('\x7f')
  await screen.see('1/1')
  screen.type('\x1b')
  assert.match(await screen.see(/^(?![\s\S]*1\/1)[\s\S]*Transcript · PgUp/), /段落 12/)
  screen.type('\x1b[1;5H')
  await screen.see('❯ long')
  screen.type('\x1b[1;5F')
  await screen.see('段落 32')
  screen.type('\x1b')
  await screen.see('❯ 草稿')
  screen.type('\x15\x04')
  assert.equal(await screen.exited, 0)
  assert.ok(screen.raw().includes('\x1b[?1006l') && screen.raw().includes('\x1b[?1000l'))
})

test('local shell Tab, /ps and Ctrl+C leave a live leader turn and its mailbox alone', {
  skip: !typesKeys,
  timeout: 25000,
}, async (t) => {
  const r = repo(t),
    go = path.join(r.tmp, 'go')
  r.stub('codex', slowCodex(path.join(r.tmp, 'starts'), go))
  const screen = openScreen(autoChat, 120, 25, {
    cwd: r.cwd,
    env: { ...r.env, TERM: 'xterm-256color', SHELL: '/bin/sh' },
  })
  t.after(() => screen.child.kill())
  await screen.see('Ask a question')
  screen.type('@leader ordinary request\r')
  await screen.see('working on it')
  screen.type('!printf "private_%s\\n" output; sleep 15\t')
  const draft = await screen.see('Shell · Enter run locally')
  assert.doesNotMatch(draft, /Tab to queue|private_output|Local · Running|esc to interrupt/)
  screen.type('\r')
  assert.match(
    await screen.see('private_output'),
    /Local · Running[\s\S]*Working \(.*1 background terminal running · \/ps to view or stop/,
  )
  screen.type('/ps\r')
  assert.match(await screen.see('Background terminals'), /! @leader.*printf/)
  screen.type('\r')
  await screen.see('Ask Fleet anything')
  screen.type('/ps\r')
  await screen.see('Enter view · s stop')
  screen.type('s')
  assert.match(await screen.see('Stop ! @leader?'), /printf/)
  screen.type('\x1b[B\r')
  const stopped = await screen.see('Local · Interrupted')
  assert.match(stopped, /working on it/)
  assert.doesNotMatch(stopped, /\/ps to view/)
  // A stop confirmation stays bound to the selected command, even if it exits while the menu is open.
  screen.type('!for n in 1 2 3 4 5; do [ -f done ] && break; sleep 1; done\r')
  await screen.see('Local · Running')
  screen.type('/ps\rs')
  await screen.see('Stop ! @leader?')
  fs.writeFileSync(path.join(r.cwd, 'done'), '')
  await screen.see('Local · exit 0')
  screen.type('\x1b[B\r')
  assert.match(await screen.see('Command already finished'), /working on it/)
  screen.type('!sleep 15\r')
  await screen.see('Local · Running')
  screen.type('\x03')
  await screen.see(/^(?![\s\S]*Local · Running)[\s\S]*working on it/)
  fs.writeFileSync(go, '')
  const done = await screen.see('finished turn-1')
  assert.match(done, /ordinary request[\s\S]*private_output[\s\S]*finished turn-1/)
  screen.type('\x04')
  assert.equal(await screen.exited, 0)
  const state = r.call('history')
  assert.equal(state.leader.attempts.length, 1)
  assert.deepEqual(
    state.mail.filter((m: any) => m.from === 'user').map((m: any) => m.body),
    ['ordinary request'],
  )
  assert.doesNotMatch(JSON.stringify(state), /private_|sleep 15/)
})

test('a busy follow-up stays separate from the reply and preserves the next draft', {
  skip: !typesKeys,
  timeout: 25000,
}, async (t) => {
  const r = repo(t),
    go = path.join(r.tmp, 'go')
  r.stub('codex', slowCodex(path.join(r.tmp, 'starts'), go))
  const screen = openScreen(autoChat, 120, 24, {
    cwd: r.cwd,
    env: { ...r.env, TERM: 'xterm-256color' },
  })
  t.after(() => screen.child.kill())
  await screen.see('Ask a question')
  screen.type('hello\r')
  const row = (frame: string) => frame.split('\n').findIndex((line) => line.includes('❯ hello'))
  const first = await screen.see('working on it')
  assert.ok(row(first) >= 0)
  screen.type('/')
  assert.doesNotMatch(await screen.see('› /agents'), /F2 to view|Tab to queue|for shortcuts|esc to interrupt/)
  screen.type('\x1bOQ')
  screen.type('\x03')
  assert.doesNotMatch(await screen.see('1 active · F2 to view'), /Command Center|Tab to queue/)
  screen.type('follow up')
  const draft = await screen.see('Tab to queue message')
  assert.doesNotMatch(draft, /for agents|for shortcuts/)
  screen.type('\t')
  const queued = await screen.see('You · waiting')
  assert.equal(row(queued), row(first))
  assert.match(queued, /working on it[\s\S]*You · waiting · follow up/)
  assert.doesNotMatch(queued, /❯ follow up/)
  screen.type('草稿')
  await screen.see('草稿')
  fs.writeFileSync(go, '')
  // The final text can reach the terminal before the turn settles and releases its controls.
  const done = await screen.see(/^(?![\s\S]*• Streaming)[\s\S]*  finished turn-2/)
  assert.match(done, /❯ hello[\s\S]*finished turn-1[\s\S]*❯ follow up[\s\S]*finished turn-2[\s\S]*草稿/)
  assert.equal(done.match(/follow up/g)?.length, 1)
  assert.doesNotMatch(done, /You · waiting|Tab to queue|F2 to view/)
  assert.equal(row(done), row(first))
  screen.type('\x15\x04')
  assert.equal(await screen.exited, 0)
})

test('live commentary gives way to one reply in the same chat', { skip: !typesKeys, timeout: 25000 }, async (t) => {
  const r = repo(t),
    go = path.join(r.tmp, 'go')
  r.stub('codex', slowCodex(path.join(r.tmp, 'starts'), go))
  const screen = openScreen(autoChat, 120, 24, {
    cwd: r.cwd,
    env: { ...r.env, TERM: 'xterm-256color' },
  })
  t.after(() => screen.child.kill())
  await screen.see('Ask a question')
  screen.type('check it\r')
  assert.match(await screen.see('working on it'), /· working on it/)
  fs.writeFileSync(go, '')
  const reply = await screen.see('finished turn-1')
  assert.doesNotMatch(reply, /working on it/)
  assert.equal(reply.match(/finished turn-1/g)?.length, 1)
  screen.type('\x04')
  assert.equal(await screen.exited, 0)
})

test('closing the dashboard leaves the leader working through its turn and the messages after it', {
  skip: !typesKeys,
  timeout: 45000,
}, async (t) => {
  const r = repo(t),
    starts = path.join(r.tmp, 'starts'),
    go = path.join(r.tmp, 'go')
  r.stub('codex', slowCodex(starts, go))
  const open = (args = '') =>
    openScreen(autoChat + args, 120, 24, {
      cwd: r.cwd,
      env: { ...r.env, TERM: 'xterm-256color' },
    })
  const first = open()
  t.after(() => first.child.kill())
  await first.see('Ask a question')
  first.type('@leader build it\r')
  assert.match(await first.see('working on it'), /· working on it/)
  first.type('\x04')
  assert.equal(await first.exited, 0)
  assert.match(first.raw(), /The leader keeps working/)
  const name = r.call('list')[0].run,
    dir = r.runDir(name)
  const { owner, pid, id } = readManaged(dir).leader.attempts[0]
  assert.ok(owner && pid)
  assert.equal(readManaged(dir).leader.state, 'running')

  // A new dashboard must not claim the running turn until the user resumes it.
  assert.ok(first.raw().includes('fleet --resume ' + name + ' to return'))
  const second = open()
  t.after(() => second.child.kill())
  const blank = await second.see('Ask a question')
  assert.doesNotMatch(blank, /build it|working on it|Working \(/)
  assert.equal(r.call('list').length, 1)
  assert.equal(readManaged(dir).leader.attempts[0].owner, owner)
  second.type('/resume\r')
  await second.see('Open a run')
  second.type('\r')
  await second.see('Working (')
  second.type('then this\r')
  // A message nobody has read yet waits below the turn in progress. A chat with no plan is not a demand.
  const busy = await second.see('You · waiting')
  assert.match(busy, /1 queued/)
  assert.ok(busy.indexOf('Working (') < busy.indexOf('then this'), busy)
  assert.doesNotMatch(busy, /no plan yet/)
  second.type('\x04')
  assert.equal(await second.exited, 0)
  assert.deepEqual([readManaged(dir).leader.state, readManaged(dir).leader.attempts.length], ['running', 1])

  fs.writeFileSync(go, '')
  await until(() => readManaged(dir).leader.attempts.length === 2 && readManaged(dir).leader.state === 'idle')
  const s = readManaged(dir)
  assert.equal(s.leader.attempts[0].id, id)
  assert.deepEqual(
    s.leader.attempts.map((run) => run.state),
    ['passed', 'passed'],
  )
  assert.deepEqual(
    s.mail!.filter((m) => m.from === 'leader').map((m) => m.body),
    ['finished turn-1', 'finished turn-2'],
  )
  const prompts = fs
    .readFileSync(starts + '.prompts', 'utf8')
    .trim()
    .split('\n')
  assert.equal(prompts.length, 2)
  for (const line of prompts) {
    const prompt = JSON.parse(line)
    assert.match(prompt, /Fleet automatically confirms user events without required=true/)
    assert.match(prompt, /one direct answer without a preamble/)
    assert.match(prompt, /"action":"auto"/)
  }
  assert.deepEqual(
    s.mail.filter((m) => m.from === 'user').map((m) => m.ack?.by),
    ['leader', 'leader'],
  )
  // One process ran both turns, and nothing stays behind.
  assert.equal(new Set(fs.readFileSync(starts, 'utf8').trim().split('\n')).size, 1)
  await until(() => !running(owner) && !running(pid))

  // The second message was sent before the first reply. Each reply still follows what it answers.
  updateActivity(dir, (db, run) => {
    db.prepare('UPDATE run_visits SET last_seen=? WHERE run_id=?').run(Date.now() - 2 * 3600000 - 5000, run)
  })
  const third = open(' --resume ' + name.slice(4))
  t.after(() => third.child.kill())
  const done = await third.see('finished turn-2')
  const order = ['build it', 'finished turn-1', 'then this', 'finished turn-2'].map((text) => done.indexOf(text))
  assert.deepEqual(
    order,
    [...order].sort((a, b) => a - b),
    done,
  )
  assert.ok(order[0] >= 0, done)
  // Coming back after two hours, the first screen says what happened.
  assert.match(done, /While you were away · 2h 0m/)
  assert.match(done, /Leader\s+idle · 2 replies above/)
  assert.match(done, /Nothing is running\. Your move\./)
  third.type('\x04')
  assert.equal(await third.exited, 0)
  assert.equal(readManaged(dir).leader.attempts.length, 2)
  assert.equal(
    fs
      .readFileSync(starts + '.prompts', 'utf8')
      .trim()
      .split('\n').length,
    2,
  )
})

test('fleet stop leader ends a turn with no dashboard open and the leader stays stopped', {
  skip: !typesKeys,
  timeout: 30000,
}, async (t) => {
  const r = repo(t),
    go = path.join(r.tmp, 'go')
  r.stub('codex', slowCodex(path.join(r.tmp, 'starts'), go))
  const s = openScreen(autoChat, 120, 24, {
    cwd: r.cwd,
    env: { ...r.env, TERM: 'xterm-256color' },
  })
  t.after(() => s.child.kill())
  await s.see('Ask a question')
  s.type('@leader build it\r')
  await s.see('working on it')
  s.type('\x04')
  await s.exited
  const dir = r.runDir(r.call('list')[0].run)
  const { owner } = readManaged(dir).leader.attempts[0]
  assert.ok(owner)
  r.call('stop', 'leader')
  await until(() => readManaged(dir).leader.state === 'blocked' && !running(owner))
  const { leader } = readManaged(dir)
  assert.equal(leader.userStopped, true)
  assert.equal(leader.attempts[0].state, 'interrupted')
  r.call('wake')
  assert.equal(readManaged(dir).leader.attempts.length, 1)
})

test('Esc and Ctrl+C interrupt the leader and leave the chat ready for the next message', {
  skip: !typesKeys,
  timeout: 40000,
}, async (t) => {
  const r = repo(t),
    starts = path.join(r.tmp, 'starts')
  r.stub('codex', slowCodex(starts, path.join(r.tmp, 'go')))
  const s = openScreen(autoChat, 120, 24, {
    cwd: r.cwd,
    env: { ...r.env, TERM: 'xterm-256color', NO_COLOR: '1' },
  })
  t.after(() => s.child.kill())
  await s.see('Ask a question')
  s.type('@leader build it\r')
  const first = await s.see('working on it')
  assert.match(first, /Working \((?:[1-9]\d*s · )?esc to interrupt\)/)
  const cursor = s.cursor()
  await s.see(/Working \([1-9]\d*s · esc to interrupt\)/)
  assert.deepEqual(s.cursor(), cursor)
  s.type('\x1b[D')
  assert.doesNotMatch(await s.see('enter open · → back'), /esc to interrupt/)
  s.type('\x1b')
  await s.see('esc to interrupt')
  s.type('!sleep 15\r')
  await s.see('Local · Running')
  const dir = r.runDir(r.call('list')[0].run)
  s.type('\x1b')
  // The conversation stays on screen with its editor. Nothing asks the person to act.
  const stopped = await s.see('Interrupted · send a message to continue')
  assert.match(stopped, /❯ build it/)
  assert.doesNotMatch(stopped, /Needs You|m chat|working on it|esc to interrupt/)
  assert.match(stopped, /Local · Running/)
  s.type('\x03')
  await s.see('Local · Interrupted')
  await until(() => readManaged(dir).leader.state === 'blocked')
  assert.deepEqual(
    [readManaged(dir).leader.userStopped, readManaged(dir).leader.attempts[0].state],
    [true, 'interrupted'],
  )
  // Esc with nothing running does nothing, and the next message continues the same session.
  s.type('\x1b')
  await wait(200) // Typed at once, Esc and a letter would read as Alt and that letter.
  s.type('go on\r')
  await s.see('❯ go on')
  await until(() => readManaged(dir).leader.attempts.length === 2 && readManaged(dir).leader.state === 'running')
  await until(() => fs.readFileSync(starts, 'utf8').trim().split('\n').length === 2)
  s.type('half a thought')
  await s.see('half a thought')
  // Ctrl+C backs out one step at a time: the draft, then the turn, then the dashboard.
  s.type('\x03')
  await s.see('Ask Fleet anything')
  assert.equal(readManaged(dir).leader.state, 'running')
  s.type('\x03')
  await s.see('Interrupted · send a message to continue')
  await until(() => readManaged(dir).leader.state === 'blocked')
  s.type('\x03')
  await s.see('Press Ctrl+C again to quit')
  s.type('\x03')
  assert.equal(await s.exited, 0)
  assert.equal(readManaged(dir).leader.attempts[1].session, readManaged(dir).leader.attempts[0].session)
})

test('attach observes the current turn and leaves its only writer running', {
  skip: !typesKeys,
  timeout: 30000,
}, async (t) => {
  const r = repo(t)
  r.stub('codex', slowCodex(path.join(r.tmp, 'starts'), path.join(r.tmp, 'go')))
  const s = openScreen(autoChat, 120, 24, {
    cwd: r.cwd,
    env: { ...r.env, TERM: 'xterm-256color' },
  })
  t.after(() => s.child.kill())
  await s.see('Ask a question')
  s.type('@leader build it\r')
  await s.see('working on it')
  const dir = r.runDir(r.call('list')[0].run)
  const { owner, pid } = readManaged(dir).leader.attempts[0]
  assert.ok(owner && pid)
  s.type('/attach\r')
  await s.see('Observing leader')
  const observer = openScreen('node "' + cli + '" attach', 110, 20, { cwd: r.cwd, env: { ...r.env, TERM: 'xterm' } })
  t.after(() => observer.child.kill())
  await observer.see('Observing leader')
  assert.ok(running(owner) && running(pid))
  fs.writeFileSync(path.join(r.tmp, 'go'), '')
  await s.see('finished turn-1')
  assert.equal(await observer.exited, 0)
  const { leader } = readManaged(dir)
  assert.deepEqual([leader.attempts[0].state, leader.attachment], ['passed', undefined])
  assert.match(r.invoke('attach').stderr, /already controlled/)
  s.type('\x04')
  assert.equal(await s.exited, 0)
  await until(() => !running(owner) && !running(pid))
})

// One request, then the answer the agent received goes into the reply. `withdraw` takes the request back first.
const askingAcp = String.raw`
  const rl=require('readline').createInterface({input:process.stdin})
  const say=m=>console.log(JSON.stringify({jsonrpc:'2.0',...m}))
  let prompt
  rl.on('line',line=>{
    const {id,method,params,result,error}=JSON.parse(line)
    if(method==='initialize') return say({id,result:{protocolVersion:1,agentCapabilities:{}}})
    if(method==='session/new') return say({id,result:{sessionId:'demo',configOptions:[{id:'model',currentValue:'high',options:[{name:'Gemini High',value:'high'}]}]}})
    const done=text=>{
      say({method:'session/update',params:{sessionId:'demo',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text}}}})
      say({id:prompt,result:{stopReason:'end_turn'}})
    }
    if(method==='session/prompt') {
      prompt=id
      const mode=params.prompt[0].text
      if(mode==='hang') return
      say({id:'p1',method:'session/request_permission',params:{sessionId:'demo',toolCall:{title:'Shell',rawInput:{command:'rm -rf build'}},
        options:[{optionId:'yes',name:'Allow once',kind:'allow_once'},{optionId:'no',name:'Reject',kind:'reject_once'}]}})
      if(mode==='withdraw') say({method:'$/cancel_request',params:{requestId:'p1'}})
    }
    if(id==='p1') done(error?'withdrawn':result.outcome.optionId??result.outcome.outcome)
    if(method==='session/cancel' && process.env.CONFIRM) say({id:prompt,result:{stopReason:'cancelled'}})
  })`

test('a live turn asks before it acts, on a clock that stops while a person decides', async (t) => {
  const r = repo(t)
  r.stub('agy', askingAcp)
  r.stub(
    'codex',
    String.raw`
    const send=m=>process.stdout.write(JSON.stringify(m)+'\n')
    const done=text=>{
      send({method:'item/agentMessage/delta',params:{delta:text}})
      send({method:'turn/completed',params:{turn:{id:'t1',status:'completed'}}})
    }
    require('readline').createInterface({input:process.stdin}).on('line',line=>{
      const msg=JSON.parse(line)
      if(msg.method==='initialize') return send({id:msg.id,result:{}})
      if(msg.method==='thread/start') return send({id:msg.id,result:{${codexPolicy()},thread:{id:${JSON.stringify(sid)}}}})
      if(msg.method==='turn/start') {
        send({id:msg.id,result:{turn:{id:'t1'}}})
        send({method:'turn/started',params:{turn:{id:'t1'}}})
        const mode=msg.input=msg.params.input[0].text
        if(mode==='grant') return send({id:'a0',method:'item/permissions/requestApproval',params:{}})
        send({id:'a1',method:mode==='patch'?'applyPatchApproval':'item/commandExecution/requestApproval',params:{command:'rm -rf build',reason:'outside the sandbox'}})
        if(mode==='withdraw') {
          send({method:'serverRequest/resolved',params:{threadId:${JSON.stringify(sid)},requestId:'a1'}})
          done('withdrawn')
        }
      }
      if(msg.id==='a0') done(msg.error.message)
      if(msg.id==='a1') done(msg.result.decision)
    })`,
  )
  r.stub(
    'claude',
    String.raw`
    const say=m=>console.log(JSON.stringify(m))
    if(process.argv.includes('--permission-prompt-tool')!==!process.argv.includes('bypassPermissions')) process.exit(9)
    require('readline').createInterface({input:process.stdin}).on('line',line=>{
      const msg=JSON.parse(line)
      if(msg.type==='control_request') return say({type:'control_response',response:{subtype:'success',request_id:msg.request_id,response:{}}})
      if(msg.type==='user') {
        say({type:'control_request',request_id:'c1',request:{subtype:'can_use_tool',tool_name:'Bash',input:{command:'rm -rf build'},tool_use_id:'u1'}})
        if(msg.message.content==='withdraw') {
          say({type:'control_cancel_request',request_id:'c1'})
          say({type:'result',result:'withdrawn',session_id:${JSON.stringify(sid)}})
        }
      }
      if(msg.type==='control_response') {
        const {behavior,updatedInput}=msg.response.response
        say({type:'result',result:behavior+(updatedInput?' '+updatedInput.command:''),session_id:${JSON.stringify(sid)}})
      }
    })`,
  )
  const prev = process.env.PATH
  process.env.PATH = r.env.PATH
  t.after(() => {
    process.env.PATH = prev
  })
  const cases: [
    agent: Parameters<typeof route>[0],
    command: string,
    title: string,
    allow: string,
    allowed: string,
    refused: string,
  ][] = [
    [{ tool: 'agy', model: 'Gemini High' }, 'rm -rf build', 'Shell', 'yes', 'yes', 'cancelled'],
    [{ tool: 'codex' }, 'rm -rf build', 'Run command (outside the sandbox)', 'accept', 'accept', 'decline'],
    [{ tool: 'claude' }, 'rm -rf build', 'Bash', 'allow', 'allow rm -rf build', 'deny'],
  ]
  for (const [agent, command, title, allow, allowed, refused] of cases) {
    const session = await openLiveSession(route(agent), r.cwd, r.env, { auto: false, token: 'test' })
    try {
      const seen: unknown[] = []
      // The decision takes longer than the whole turn may. Only the agent's own work is on the clock.
      const yes = await session.turn(
        'ask',
        {
          permit: async (request) => {
            seen.push([
              request.toolCall.title,
              request.toolCall.rawInput.command,
              request.options.map((o: { kind: string }) => o.kind),
            ])
            await wait(700)
            return allow
          },
        },
        400,
      )
      assert.deepEqual(
        [yes.ok, yes.answer, seen],
        [true, allowed, [[title, command, ['allow_once', 'reject_once']]]],
        agent.tool,
      )
      assert.equal((await session.turn('ask', { permit: async () => undefined }, 5000)).answer, refused, agent.tool)
      // A turn nobody answers for refuses, and so does one whose policy fails.
      assert.equal((await session.turn('ask', {}, 5000)).answer, refused, agent.tool)
      assert.equal(
        (
          await session.turn(
            'ask',
            {
              permit: async () => {
                throw Error('store unavailable')
              },
            },
            5000,
          )
        ).answer,
        refused,
        agent.tool,
      )
      // A withdrawn request is dropped whether or not a person was already looking at it. No answer reaches the agent.
      let waiting = 0
      const withdrawn = await session.turn(
        'withdraw',
        {
          permit: (_, signal) =>
            new Promise((resolve) => {
              waiting++
              signal.addEventListener(
                'abort',
                () => {
                  waiting--
                  resolve(allow)
                },
                { once: true },
              )
            }),
        },
        5000,
      )
      assert.deepEqual([withdrawn.answer, waiting], ['withdrawn', 0], agent.tool)
    } finally {
      session.close()
    }
  }
  const codex = await openLiveSession(route({ tool: 'codex' }), r.cwd, r.env, { auto: false, token: 'test' })
  try {
    // The older protocol generation takes its own words. A request with no yes-or-no answer is never guessed.
    assert.equal(
      (await codex.turn('patch', { permit: async (request) => request.options[0].optionId }, 5000)).answer,
      'approved',
    )
    assert.equal((await codex.turn('patch', {}, 5000)).answer, 'denied')
    assert.equal(
      (await codex.turn('grant', { permit: async () => 'accept' }, 5000)).answer,
      'Unsupported client method',
    )
  } finally {
    codex.close()
  }
})

test('a live turn that runs out of time is over before the session takes another', async (t) => {
  const r = repo(t)
  r.stub('agy', askingAcp)
  r.stub(
    'codex',
    String.raw`
    const send=m=>process.stdout.write(JSON.stringify(m)+'\n')
    let turn=0
    require('readline').createInterface({input:process.stdin}).on('line',line=>{
      const msg=JSON.parse(line)
      if(msg.method==='initialize') return send({id:msg.id,result:{}})
      if(msg.method==='thread/start') return send({id:msg.id,result:{${codexPolicy()},thread:{id:${JSON.stringify(sid)}}}})
      if(msg.method==='turn/start') {
        send({id:msg.id,result:{turn:{id:'t'+(++turn)}}})
        send({method:'turn/started',params:{turn:{id:'t'+turn}}})
        if(msg.params.input[0].text!=='hang') send({method:'turn/completed',params:{turn:{id:'t'+turn,status:'completed'}}})
      }
      if(msg.method==='turn/interrupt' && process.env.CONFIRM) send({method:'turn/completed',params:{turn:{id:msg.params.turnId,status:'interrupted'}}})
    })`,
  )
  const prev = process.env.PATH
  process.env.PATH = r.env.PATH
  t.after(() => {
    process.env.PATH = prev
  })
  for (const agent of [{ tool: 'agy', model: 'Gemini High' }, { tool: 'codex' }]) {
    // An agent that confirms the stop keeps its session for the next turn.
    const polite = await openLiveSession(route(agent), r.cwd, { ...r.env, CONFIRM: '1' }, { auto: true, token: 'test' })
    try {
      const late = await polite.turn('hang', {}, 300)
      assert.equal(late.timedOut, true)
      assert.deepEqual([late.ok, late.error, polite.closed], [false, 'Leader turn timed out', false], agent.tool)
      if (agent.tool === 'codex') assert.ok((await polite.turn('go', {}, 5000)).ok)
    } finally {
      polite.close()
    }
    // One that does not is ended, so its work cannot run on beside the next turn.
    const deaf = await openLiveSession(route(agent), r.cwd, r.env, { auto: true, token: 'test' })
    try {
      const started = Date.now(),
        late = await deaf.turn('hang', {}, 300)
      assert.equal(late.timedOut, true)
      assert.deepEqual([late.ok, late.error, deaf.closed], [false, 'Leader turn timed out', true], agent.tool)
      assert.ok(Date.now() - started < 10000)
      await until(() => !running(deaf.pid!), 'the agent process to end')
    } finally {
      deaf.close()
    }
  }
})

function permissionRun(t: import('node:test').TestContext) {
  const r = repo(t)
  r.stub(
    'codex',
    String.raw`
    const send=m=>process.stdout.write(JSON.stringify(m)+'\n')
    if(process.argv[2]!=='app-server') {
      send({type:'thread.started',thread_id:${JSON.stringify(sid)}})
      send({type:'item.completed',item:{type:'agent_message',text:'started'}})
      send({type:'turn.completed'})
      return
    }
    let turn=0
    require('readline').createInterface({input:process.stdin}).on('line',line=>{
      const msg=JSON.parse(line)
      if(msg.method==='initialize') return send({id:msg.id,result:{}})
      if(msg.method==='thread/resume') return send({id:msg.id,result:{${codexPolicy()},thread:{id:${JSON.stringify(sid)}}}})
      if(msg.method==='turn/start') {
        send({id:msg.id,result:{turn:{id:'t'+(++turn)}}})
        send({method:'turn/started',params:{turn:{id:'t'+turn}}})
        send({id:'a'+turn,method:'item/commandExecution/requestApproval',params:{command:'rm -rf build'}})
      }
      if(msg.id==='a'+turn) {
        send({method:'item/agentMessage/delta',params:{delta:'the person said '+msg.result.decision}})
        send({method:'turn/completed',params:{turn:{id:'t'+turn,status:'completed'}}})
      }
    })`,
  )
  r.call('run', 'start goal', '--agent', 'codex', '-f', 'demo', '--permissions', 'ask')
  return r
}

test('a delayed Command Center stop cannot interrupt the next leader permission request', {
  skip: !typesKeys,
  timeout: 30000,
}, async (t) => {
  const r = permissionRun(t)
  const dir = r.runDir()
  const s = openScreen('node "' + cli + '" --resume demo', 120, 24, {
    cwd: r.cwd,
    env: { ...r.env, TERM: 'xterm' },
  })
  t.after(() => s.child.kill())
  await s.see('Ask Fleet anything')
  s.type('@leader first\r')
  await s.see('Allow once')
  s.type('\x18as')
  await s.see('stop leader? y confirm / n cancel')
  const first = readManaged(dir).leader.gate
  assert.ok(first)
  // A queued turn starts when another dashboard answers the first request.
  chatSendLeader(dir, 'second')
  r.call('gates', 'resolve', first, '--message', 'Reject')
  const second = await until(
    () => readManaged(dir).leader.gate,
    'next permission request',
    (gate) => !!gate && gate !== first,
    10000,
  )
  s.type('y')
  await s.see('Attempt changed. Refresh first')
  assert.ok(second)
  assert.equal(readManaged(dir).leader.gate, second)
  r.call('gates', 'resolve', second, '--message', 'Reject')
  await until(() => readManaged(dir).leader.state === 'idle')
  s.type('\x1b')
  await s.see('Ask Fleet anything')
  s.type('\x04')
  assert.equal(await s.exited, 0)
})

test('under --permissions ask a live leader waits for the decision a person records', { timeout: 60000 }, async (t) => {
  const r = permissionRun(t)
  const dir = r.runDir()
  const host = fileURLToPath(new URL('../src/runtime/orchestration/leader-host.ts', import.meta.url))
  // With no dashboard attached the host finishes what is waiting and exits.
  for (const [choice, decision] of [
    ['Allow once', 'accept'],
    ['Reject', 'decline'],
  ]) {
    chatSendLeader(dir, 'clean the build')
    const child = spawn(process.execPath, [host, dir], { env: r.env, stdio: 'ignore' })
    t.after(() => child.kill('SIGKILL'))
    const exited = once(child, 'exit')
    const [gate] = await until(
      () => r.call('gates'),
      'the permission request',
      (rows) => rows.length,
    )
    assert.deepEqual(
      [gate.body, gate.options, gate.task],
      ['Permission requested: Run command: rm -rf build', ['Allow once', 'Reject'], 'leader'],
    )
    assert.equal(r.call('status', 'leader').tasks[0].state, 'input_required')
    // The limit covers the agent's work. A person may take longer than the whole turn.
    assert.equal(readManaged(dir).leader.attempts.at(-1)!.state, 'running')
    r.call('gates', 'resolve', gate.id, '--message', choice)
    await exited
    const { leader, mail } = readManaged(dir),
      run = leader.attempts.at(-1)!
    assert.deepEqual(
      [leader.state, leader.gate, run.state, run.answer],
      ['idle', undefined, 'passed', 'the person said ' + decision],
    )
    assert.equal(
      mail.findLast((m: { kind: string; permission?: boolean }) => m.kind === 'decision_resolved' && m.permission)!
        .body,
      choice,
    )
    assert.deepEqual(r.call('gates'), [])
  }
})

test('a session is handed over only while its leader is idle, and the answer never waits for a turn', {
  timeout: 60000,
}, async (t) => {
  const r = repo(t),
    go = path.join(r.tmp, 'go')
  r.stub(
    'codex',
    String.raw`
    for (const event of [{type:'thread.started',thread_id:${JSON.stringify(sid)}},
      {type:'item.completed',item:{type:'agent_message',text:'started'}},{type:'turn.completed'}]) console.log(JSON.stringify(event))`,
  )
  r.call('run', 'start goal', '--agent', 'codex', '-f', 'demo')
  r.stub('codex', slowCodex(path.join(r.tmp, 'starts'), go))
  const dir = r.runDir(),
    { PATH, HOME } = process.env
  Object.assign(process.env, { PATH: r.env.PATH, HOME: r.env.HOME })
  t.after(() => Object.assign(process.env, { PATH, HOME }))
  chatSendLeader(dir, 'build it')
  const leader = connectLeader(
    dir,
    r.cwd,
    () => {},
    () => {},
  )
  t.after(() => leader.detach())
  await until(() => readManaged(dir).leader.state === 'running' && leader.stream.progress, 'the turn to start')
  const { owner, pid } = readManaged(dir).leader.attempts.at(-1)!
  assert.ok(owner && pid)
  // The turn keeps its only writer. The caller hears so at once and goes on watching.
  const asked = Date.now()
  assert.equal(await leader.release(), false)
  assert.ok(Date.now() - asked < 3000)
  assert.ok(leader.connected && running(owner) && running(pid))
  fs.writeFileSync(go, '')
  // The Runtime commits idle before the host receives the reply and closes the stream.
  await until(() => !leader.stream.streaming && readManaged(dir).leader.state === 'idle', 'the host to finish the turn')
  assert.equal(readManaged(dir).leader.attempts.at(-1)!.answer, 'finished turn-1')
  assert.equal(await leader.release(), true)
  assert.equal(leader.connected, false)
  await until(() => !running(owner) && !running(pid), 'the host and its agent to exit')
})

for (const mode of ['Run', 'Conversation'])
  test('/new keeps the blank chat and draft when creation finishes late for a ' + mode, {
    skip: !typesKeys,
    timeout: 30000,
  }, async (t) => {
    const r = repo(t)
    r.init()
    if (mode === 'Conversation') {
      const go = path.join(r.tmp, 'go')
      fs.writeFileSync(go, '')
      r.stub('codex', slowCodex(path.join(r.tmp, 'starts'), go))
    } else
      r.stub(
        'codex',
        `
    console.log(JSON.stringify({type:'thread.started',thread_id:'${sid}'}))
    console.log(JSON.stringify({type:'turn.completed'}))
  `,
      )
    const screen = openScreen(autoChat, 120, 24, { cwd: r.cwd, env: { ...r.env, TERM: 'xterm-256color' } })
    t.after(() => screen.child.kill())
    await screen.see('Ask a question')
    const db = new DatabaseSync(databaseFile())
    try {
      db.exec('BEGIN IMMEDIATE')
      screen.type((mode === 'Run' ? '@leader ' : '') + 'start earlier work\r')
      assert.doesNotMatch(await screen.see('Sending…'), /Queued/)
      screen.type('/new\rkeep latest draft')
      assert.doesNotMatch(await screen.see('keep latest draft'), /Sending…|Queued/)
    } finally {
      db.close()
    }
    if (mode === 'Conversation') {
      const saved = conversations(workspace(r.cwd), 'owner')
      await until(() => saved.list()[0]?.state === 'idle', 'background reply')
      const messages = saved.history(saved.list()[0].conversation)!
      assert.equal(messages[0].body, 'start earlier work')
      assert.equal(messages[1].from, 'agent')
    } else {
      const ws = workspace(r.cwd)
      await until(
        () => {
          const runs = selectRuns(ws)
          const name = runs.list.find((name) => name !== 'demo')
          if (!name) return false
          const leader = readManaged(runs.runDir(name)).leader
          assert.equal(leader.goal, 'start earlier work')
          return leader.attempts.length === 1 && leader.state === 'idle'
        },
        'background turn',
        Boolean,
        15000,
      )
    }
    assert.match(await screen.see('keep latest draft'), /Ask a question/)
    screen.type('\x03\x04')
    assert.equal(await screen.exited, 0)
  })
