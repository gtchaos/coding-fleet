import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as wait } from 'node:timers/promises'
import { participantUsage } from '../src/runtime/orchestration/logs.ts'
import { execute, invocation, route } from '../src/agents/agents.ts'
import { olderRelease, requireRelease } from '../src/agents/acp.ts'
import { adapters } from '../src/agents/adapters.ts'
import { openLiveSession } from '../src/agents/live.ts'
import { repo, task, cli, until } from './helpers.ts'

// No transport: ACP is agy's default.
const agent = { tool: 'agy', model: 'Gemini High' }
function server(t: Pick<import('node:test').TestContext, 'after'>, mode: string) {
  const r = repo(t)
  r.env.TRACE = r.tmp + '/trace'
  r.env.MODE = mode
  r.stub(
    'agy',
    String.raw`
    const fs=require('fs'),mode=process.env.MODE
    if(process.argv.slice(2).join(' ')!=='acp')process.exit(2)
    const emit=m=>console.log(JSON.stringify({jsonrpc:'2.0',...m}))
    const sessionId='agy-123', option={id:'model',category:'model',options:[{name:'Gemini High',value:'high'}],currentValue:'low'}
    const chunk=text=>emit({method:'session/update',params:{sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text}}}})
    let pending
    require('readline').createInterface({input:process.stdin}).on('line',line=>{
      const {id,params,method,result}=JSON.parse(line)
      fs.appendFileSync(process.env.TRACE,(method||result.outcome.outcome)+'\n')
      const reply=result=>emit({id,result})
      if(method==='initialize') return reply({protocolVersion:1,agentCapabilities:{loadSession:mode!=='unsupported',sessionCapabilities:mode==='resume'?{resume:{}}:{}}})
      if(method==='session/new'||method==='session/load'||method==='session/resume'){
        if(params.cwd!==process.cwd() || params.mcpServers.length)process.exit(3)
        if(method!=='session/new'){
          if(params.sessionId!==sessionId)process.exit(4)
          chunk('old content')
          emit({method:'session/update',params:{sessionId,update:{sessionUpdate:'usage_update',used:600,size:10000}}})
        }
        return reply({sessionId,configOptions:[option]})
      }
      if(method==='session/set_config_option'){
        if(params.value!=='high'||params.configId!=='model')process.exit(5)
        option.currentValue=params.value
        return reply({configOptions:[option]})
      }
      if(id===99) return emit({id:pending,result:{stopReason:'end_turn'}})
      if(method!=='session/prompt'||params.sessionId!==sessionId||option.currentValue!=='high')process.exit(6)
      if(mode==='permission'){
        pending=id
        return emit({id:99,method:'session/request_permission',params:{sessionId}})
      }
      if(mode==='leader'){
        if(!params.prompt[0].text.includes('Fleet role: Leader'))process.exit(9)
        chunk('ready')
      }else if(mode==='review'){
        if(!params.prompt[0].text.includes('Fleet role: Reviewer'))process.exit(7)
        chunk(JSON.stringify({commit:require('child_process').execSync('git rev-parse HEAD').toString().trim(),
          verdict:'pass',findings:[],coverage:'unit',simplicity:{reuse:'API',dependencies:'none',complexity:'direct'}}))
      }else{
        if(!params.prompt[0].text.includes('Fleet role: Worker'))process.exit(8)
        if(!fs.existsSync('api')){
          fs.writeFileSync('api','draft')
          return emit({id,error:{code:-32000,message:'login'}})
        }
        fs.appendFileSync('api',' done')
        chunk('done')
      }
      reply({stopReason:'end_turn',usage:{totalTokens:17}})
    })
  `,
  )
  r.stub('codex', '')
  return r
}
function plan(r: ReturnType<typeof repo>, route = agent) {
  r.init({ tasks: [task('api', route)], reviewer: { tool: 'codex' } })
  r.call('claim', 'api')
}
test('ACP discovery is opt-in, probe never creates a session, login resumes the pinned ID', (t) => {
  const r = server(t, 'load')
  const d = r.call('doctor')
  assert.deepEqual(d.agents.find((a: Record<string, unknown>) => a.tool === 'agy').transports, ['cli', 'acp'])
  assert.ok(!fs.existsSync(r.env.TRACE!))
  assert.equal(r.call('doctor', '--agent', 'agy', '--transport', 'acp').acp.resume, 'session/load')
  assert.equal(fs.readFileSync(r.env.TRACE!, 'utf8'), 'initialize\n')
  plan(r)
  assert.equal(r.fail('dispatch', 'api', '--wait').failure, 'login_required')
  const run = r.call('resume', 'api', '--session', 'agy-123')
  assert.equal(run.evidence, 'confirmed')
  assert.equal(run.tokens, 17)
  assert.doesNotMatch(fs.readFileSync(run.log, 'utf8'), /old content|usage_update/)
  const { worktree } = r.call('status').tasks[0]
  assert.equal(fs.readFileSync(worktree + '/api', 'utf8'), 'draft done')
  r.commit(worktree)
  r.integrate()
})
test('ACP independent reviewer through audit and gate', (t) => {
  const r = server(t, 'review')
  r.init({ reviewer: agent })
  r.develop()
  assert.equal(r.call('audit').state, 'pass')
  r.call('gate')
})
for (const mode of ['permission', 'unsupported', 'wrong-model'])
  test('ACP fails closed on ' + mode, (t) => {
    const r = server(t, mode)
    plan(r, mode === 'wrong-model' ? { ...agent, model: 'Gemini Other' } : agent)
    r.fail('dispatch', 'api', '--wait')
    if (mode === 'unsupported') r.fail('resume', 'api')
    const trace = fs.readFileSync(r.env.TRACE!, 'utf8')
    if (mode === 'permission') assert.match(trace, /cancelled/)
    if (mode === 'wrong-model') assert.doesNotMatch(trace, /session\/prompt/)
    assert.equal(trace.split('session/new').length, 2)
    r.fail('finish', 'api')
  })
test('managed leader can use the registered ACP transport', (t) => {
  const r = server(t, 'leader')
  const start = r.call('run', 'test', '--agent', 'agy', '--transport', 'acp', '--model', agent.model)
  assert.equal(start.answer, 'ready')
  assert.equal(r.call('status', 'leader').tasks[0].transport, 'acp')
})
test('prefer session/resume when advertised and reject unregistered transports', (t) => {
  const r = server(t, 'resume')
  assert.match(r.fail('run', 'test', '--agent', 'codex', '--transport', 'acp').message, /Unsupported transport/)
  plan(r)
  r.fail('dispatch', 'api', '--wait')
  r.call('resume', 'api')
  assert.match(fs.readFileSync(r.env.TRACE!, 'utf8'), /session\/resume/)
})
if (process.env.FLEET_SMOKE_AGY === '1')
  test('installed agy negotiates ACP v1 without a prompt', (t) => {
    const r = repo(t)
    assert.equal(r.call('doctor', '--agent', 'agy', '--transport', 'acp').acp.protocolVersion, 1)
  })

test('explicit ACP catalog reads model names without submitting a prompt', (t) => {
  const r = server(t, 'load')
  const [row] = r.call('discover', '--models', '--agent', 'agy', '--transport', 'acp')
  assert.equal(row.source, 'acp')
  assert.deepEqual(row.models, [{ provider: 'google', model: 'Gemini High' }])
  assert.equal(fs.readFileSync(r.env.TRACE!, 'utf8'), 'initialize\nsession/new\n')
})

// A minimal ACP v1 agent: one new or resumed session, one prompt, one text chunk.
const minimal = (argv: string, guard = '') => String.raw`
  const fs=require('fs')
  if(process.argv.slice(2).join(' ')!==${JSON.stringify(argv)})process.exit(2)
  ${guard}
  const emit=m=>console.log(JSON.stringify({jsonrpc:'2.0',...m})), sessionId='session_1'
  require('readline').createInterface({input:process.stdin}).on('line',line=>{
    const {id,method,params}=JSON.parse(line)
    fs.appendFileSync(process.env.HOME+'/trace',method+'\n')
    if(method==='initialize') return emit({id,result:{protocolVersion:1,agentCapabilities:{loadSession:true}}})
    if(method==='session/new'||method==='session/load') return emit({id,result:{sessionId,configOptions:[
      {id:'model',category:'model',options:[{name:'Model One',value:'model-1'}],currentValue:'model-1'}]}})
    fs.appendFileSync('api','x')
    emit({method:'session/update',params:{sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'done'}}}})
    emit({id,result:{stopReason:'end_turn',usage:{totalTokens:5}}})
  })`

for (const [tool, binary, argv, vendor, guard] of [
  ['kimi', 'kimi', 'acp', 'moonshotai', "if(process.env.KIMI_CODE_NO_AUTO_UPDATE!=='1')process.exit(3)"],
  ['qwen', 'qwen', '--acp', 'alibaba', ''],
  ['cursor', 'cursor-agent', '--disable-auto-update acp', 'cursor', ''],
])
  test(tool + ' runs over ACP without a transport flag', (t) => {
    const r = repo(t)
    r.stub(binary, minimal(argv, guard))
    assert.equal(r.call('discover')[tool], r.bin + '/' + binary)
    assert.deepEqual(r.call('doctor', '--agent', tool).agents[0].transports, ['acp'])
    assert.equal(r.call('doctor', '--agent', tool, '--transport', 'acp').acp.resume, 'session/load')
    assert.deepEqual(r.call('discover', '--models', '--agent', tool)[0].models, [
      { provider: vendor, model: 'model-1' },
    ])
    r.init({ tasks: [task('api', { tool })], reviewer: { tool: 'native', provider: vendor } })
    r.call('claim', 'api')
    const first = r.call('dispatch', 'api', '--wait')
    assert.equal(first.state, 'passed')
    assert.equal(first.session, 'session_1')
    assert.equal(first.agent.transport, 'acp')
    assert.equal(first.agent.vendor, vendor)
    assert.equal(first.tokens, 5)
    const trace = fs
      .readFileSync(r.tmp + '/trace', 'utf8')
      .trim()
      .split('\n')
    assert.deepEqual(trace.slice(-3), ['initialize', 'session/new', 'session/prompt'])
  })

for (const action of ['allow', 'stop'])
  test('ACP worker permission · ' + action, async (t) => {
    const r = repo(t)
    r.stub(
      'kimi',
      String.raw`
    const fs=require('fs'), emit=m=>console.log(JSON.stringify({jsonrpc:'2.0',...m})), sessionId='session_1'
    let prompt
    require('readline').createInterface({input:process.stdin}).on('line',line=>{
      const {id,method,result}=JSON.parse(line)
      if(method==='initialize') return emit({id,result:{protocolVersion:1,agentCapabilities:{}}})
      if(method==='session/new') return emit({id,result:{sessionId}})
      if(method==='session/prompt'){
        prompt=id
        return emit({id:99,method:'session/request_permission',params:{sessionId,toolCall:{toolCallId:'c1',title:'Write api'},
          options:[{optionId:'yes',name:'Allow once',kind:'allow_once'},{optionId:'no',name:'Reject',kind:'reject_once'}]}})
      }
      if(id===99){
        if(result.outcome.outcome==='selected' && result.outcome.optionId==='yes') fs.writeFileSync('api','written')
        emit({id:prompt,result:{stopReason:'end_turn'}})
      }
    })`,
    )
    r.init(
      { tasks: [task('api', { tool: 'kimi' })], reviewer: { tool: 'native', provider: 'moonshotai' } },
      '--permissions',
      'ask',
    )
    r.call('claim', 'api')
    // A two-second attempt clock must not run while the human decides.
    const proc = spawn(process.execPath, [cli, 'dispatch', 'api', '--wait', '--timeout', '2', '--json'], {
      cwd: r.cwd,
      env: r.env,
    })
    let out = ''
    proc.stdout.on('data', (chunk) => {
      out += chunk
    })
    const done = once(proc, 'exit')
    let gates: { id: string; body: string; options: string[] }[] = []
    gates = await until(
      () => r.call('gates'),
      'a permission request',
      (rows) => rows.length,
    )
    assert.equal(gates[0].body, 'Permission requested: Write api')
    assert.deepEqual(gates[0].options, ['Allow once', 'Reject'])
    assert.equal(r.call('status', 'api').tasks[0].state, 'input_required')
    if (action === 'stop') {
      r.call('stop', 'api')
      await done
      assert.equal(r.call('status', 'api').tasks[0].state, 'interrupted')
      assert.deepEqual(r.call('gates'), [])
      assert.equal(r.call('history').mail.find((m: { id: string }) => m.id === gates[0].id).status, 'cancelled')
      r.fail('gates', 'resolve', gates[0].id, '--message', 'Allow once')
      return
    }
    await wait(2500)
    r.fail('gates', 'resolve', gates[0].id, '--message', 'Anything')
    r.call('gates', 'resolve', gates[0].id, '--message', 'Allow once')
    await done
    assert.equal(JSON.parse(out).state, 'passed')
    assert.equal(r.call('gates').length, 0)
  })

for (const [name, chunk, state, failure] of [
  [
    'quota',
    '\n\u26a0 Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h30m0s.\n',
    'failed',
    'quota_exhausted',
  ],
  [
    'executor error',
    '\u26a0 agent executor error: generating and executing: Error 400, Message: bad request, Status: INVALID_ARGUMENT',
    'failed',
    undefined,
  ],
  ['model prose', '\u26a0 Individual quota reached is what the log said.\n\nI fixed the handler.', 'passed', undefined],
] as const)
  test('agy ACP notice: ' + name + ' ends the attempt as ' + state, (t) => {
    const r = repo(t)
    r.env.CHUNK = chunk
    r.stub(
      'agy',
      String.raw`
    const fs=require('fs'), emit=m=>console.log(JSON.stringify({jsonrpc:'2.0',...m})), sessionId='agy-9'
    const option={id:'model',category:'model',options:[{name:'Gemini High',value:'high'}],currentValue:'high'}
    require('readline').createInterface({input:process.stdin}).on('line',line=>{
      const {id,method}=JSON.parse(line)
      if(method==='initialize') return emit({id,result:{protocolVersion:1,agentCapabilities:{loadSession:true}}})
      if(method==='session/new') return emit({id,result:{sessionId,configOptions:[option]}})
      fs.writeFileSync('api','partial')
      emit({method:'session/update',params:{sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:process.env.CHUNK}}}})
      emit({id,result:{stopReason:'end_turn'}})
    })`,
    )
    r.init({ tasks: [task('api', agent)], reviewer: { tool: 'native', provider: 'google' } })
    r.call('claim', 'api')
    const run = state === 'passed' ? r.call('dispatch', 'api', '--wait') : r.fail('dispatch', 'api', '--wait')
    assert.equal(run.state, state)
    assert.equal(run.failure, failure)
    if (state === 'failed') assert.match(run.error, failure ? /Quota exhausted/ : /agent executor error/)
  })

test('agy routes default to ACP and keep an explicit CLI choice', (t) => {
  const r = repo(t)
  r.stub('agy', 'process.exit(1)')
  r.init({
    tasks: [task('api', agent), { ...task('web', { ...agent, transport: 'cli' }), after: ['api'] }],
    reviewer: { tool: 'native', provider: 'google' },
  })
  const [api, web] = r.call('history').tasks
  assert.equal(api.agent.transport, 'acp')
  assert.equal(web.agent.transport, 'cli')
})

for (const action of ['answer', 'stop'])
  test('ACP leader permission · ' + action, async (t) => {
    const r = repo(t)
    r.stub(
      'kimi',
      String.raw`
    const emit=m=>console.log(JSON.stringify({jsonrpc:'2.0',...m})), sessionId='session_1'
    let prompt
    require('readline').createInterface({input:process.stdin}).on('line',line=>{
      const {id,method,result}=JSON.parse(line)
      if(method==='initialize') return emit({id,result:{protocolVersion:1,agentCapabilities:{}}})
      if(method==='session/new') return emit({id,result:{sessionId}})
      if(method==='session/prompt'){
        prompt=id
        return emit({id:99,method:'session/request_permission',params:{sessionId,toolCall:{toolCallId:'c1',title:'Run fleet status'},
          options:[{optionId:'yes',name:'Allow once',kind:'allow_once'},{optionId:'no',name:'Reject',kind:'reject_once'}]}})
      }
      if(id===99){
        emit({method:'session/update',params:{sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'picked '+result.outcome.optionId}}}})
        emit({id:prompt,result:{stopReason:'end_turn'}})
      }
    })`,
    )
    const proc = spawn(
      process.execPath,
      [cli, 'run', 'Plan it', '--agent', 'kimi', '--run', 'demo', '--permissions', 'ask', '--json'],
      { cwd: r.cwd, env: r.env },
    )
    let out = ''
    proc.stdout.on('data', (chunk) => {
      out += chunk
    })
    const done = once(proc, 'exit')
    let gates: { id: string; body: string; task: string }[] = []
    gates = await until(
      () => {
        const result = r.invoke('gates', '--json')
        return result.status === 0 ? JSON.parse(result.stdout) : []
      },
      'a permission request',
      (rows) => rows.length,
    )
    assert.equal(gates[0].body, 'Permission requested: Run fleet status')
    assert.equal(gates[0].task, 'leader')
    const view = r.call('status')
    assert.equal(view.tasks[0].state, 'input_required')
    assert.deepEqual(view.progress.input, ['leader'])
    if (action === 'stop') {
      r.call('stop', 'leader')
      await done
      assert.deepEqual(r.call('gates'), [])
      assert.equal(r.call('history').leader.attempts.length, 1)
      return
    }
    r.call('gates', 'resolve', gates[0].id, '--message', 'Reject')
    await done
    const result = JSON.parse(out)
    assert.equal(result.lastTurn, 'passed')
    assert.equal(result.answer, 'picked no')
    await wait(1500)
    const history = r.call('history')
    assert.equal(history.leader.attempts.length, 1)
    assert.equal(history.leader.gate, undefined)
    assert.equal(r.call('gates').length, 0)
  })

test('a leader request to run its own Fleet command is allowed once without a decision', (t) => {
  const r = repo(t)
  r.env.OWN = process.execPath + ' ' + cli + ' -f demo status --json'
  r.stub(
    'kimi',
    String.raw`
    const emit=m=>console.log(JSON.stringify({jsonrpc:'2.0',...m})), sessionId='session_1'
    let prompt
    require('readline').createInterface({input:process.stdin}).on('line',line=>{
      const {id,method,result}=JSON.parse(line)
      if(method==='initialize') return emit({id,result:{protocolVersion:1,agentCapabilities:{}}})
      if(method==='session/new') return emit({id,result:{sessionId}})
      if(method==='session/prompt'){
        prompt=id
        return emit({id:99,method:'session/request_permission',params:{sessionId,toolCall:{toolCallId:'c1',title:'Run',kind:'execute',rawInput:{command:process.env.OWN}},
          options:[{optionId:'always',name:'Always',kind:'allow_always'},{optionId:'yes',name:'Allow once',kind:'allow_once'},{optionId:'no',name:'Reject',kind:'reject_once'}]}})
      }
      if(id===99){
        emit({method:'session/update',params:{sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'picked '+result.outcome.optionId}}}})
        emit({id:prompt,result:{stopReason:'end_turn'}})
      }
    })`,
  )
  const result = r.call('run', 'Plan it', '--agent', 'kimi', '--run', 'demo', '--permissions', 'ask')
  assert.equal(result.answer, 'picked yes')
  const history = r.call('history')
  assert.equal(history.leader.attempts[0].autoApproved, 1)
  assert.equal(
    history.mail.some((m: { kind: string }) => m.kind === 'decision_gate'),
    false,
  )
})

test('gemini keeps its CLI path and runs over ACP only when asked', (t) => {
  const r = repo(t)
  r.stub('gemini', 'process.exit(1)')
  r.init({
    tasks: [task('api', { tool: 'gemini' }), { ...task('web', { tool: 'gemini', transport: 'acp' }), after: ['api'] }],
    reviewer: { tool: 'native', provider: 'google' },
  })
  const [api, web] = r.call('history').tasks
  assert.equal(api.agent.transport, undefined)
  assert.equal(web.agent.transport, 'acp')
  assert.deepEqual(r.call('doctor').agents.find((a: { tool: string }) => a.tool === 'gemini').transports, [
    'cli',
    'acp',
  ])
})

// Exercise the real stdio transport without a provider account.
for (const mode of ['wrong-session', 'missing-session', 'human', 'automatic'])
  test('ACP permission budget and identity · ' + mode, async (t) => {
    const r = repo(t)
    const script = `
    const emit=m=>console.log(JSON.stringify({jsonrpc:'2.0',...m}))
    const mode=process.argv[1], sid='current'
    require('readline').createInterface({input:process.stdin}).on('line',line=>{
      const {id,method}=JSON.parse(line)
      if(method==='initialize') return emit({id,result:{protocolVersion:1,agentCapabilities:{}}})
      if(method==='session/new') return emit({id,result:{sessionId:sid}})
      if(method==='session/prompt') return setTimeout(()=>emit({id:99,method:'session/request_permission',
        params:{sessionId:mode==='wrong-session'?'other':mode==='missing-session'?undefined:sid}}),mode.endsWith('session')?0:1100)
      if(id===99) setTimeout(()=>emit({id:3,result:{stopReason:'end_turn'}}),1100)
    })`
    let requests = 0
    const result = await execute(
      [process.execPath, '-e', script, mode, 'prompt'],
      r.cwd,
      r.tmp + '/budget',
      2,
      undefined,
      r.env,
      {},
      async (_request, _signal, pause) => {
        requests++
        if (mode === 'human') {
          pause()
          await wait(300)
        }
        return 'yes'
      },
    )
    if (mode.endsWith('session')) {
      assert.equal(requests, 0)
      assert.equal(result.state, 'failed')
      assert.ok('error' in result)
      assert.match(result.error!, /session mismatch/)
    } else {
      assert.equal(requests, 1)
      assert.equal(result.state, 'timed_out')
    }
  })

test('a permission request whose controller was killed shows stale and cannot be answered', async (t) => {
  const r = repo(t)
  r.stub(
    'kimi',
    String.raw`
    const emit=m=>console.log(JSON.stringify({jsonrpc:'2.0',...m})), sessionId='session_1'
    require('readline').createInterface({input:process.stdin}).on('line',line=>{
      const {id,method}=JSON.parse(line)
      if(method==='initialize') return emit({id,result:{protocolVersion:1,agentCapabilities:{}}})
      if(method==='session/new') return emit({id,result:{sessionId}})
      if(method==='session/prompt') return emit({id:99,method:'session/request_permission',params:{sessionId,toolCall:{toolCallId:'c1',title:'Write api'},
        options:[{optionId:'yes',name:'Allow once',kind:'allow_once'},{optionId:'no',name:'Reject',kind:'reject_once'}]}})
    })`,
  )
  r.init(
    { tasks: [task('api', { tool: 'kimi' })], reviewer: { tool: 'native', provider: 'moonshotai' } },
    '--permissions',
    'ask',
  )
  const proc = spawn(process.execPath, [cli, 'dispatch', 'api', '--wait', '--json'], {
    cwd: r.cwd,
    env: r.env,
    stdio: 'ignore',
  })
  const done = once(proc, 'exit')
  let gates: { id: string }[] = []
  gates = await until(
    () => r.call('gates'),
    'a permission request',
    (rows) => rows.length,
  )
  assert.equal(gates.length, 1)
  const run = r.call('history').tasks[0].attempts[0]
  proc.kill('SIGKILL')
  await done
  try {
    process.kill(-run.pid, 'SIGKILL')
  } catch {}
  for (let i = 0; i < 60; i++) {
    try {
      process.kill(-run.pid, 0)
      await wait(50)
    } catch {
      break
    }
  }
  const row = r.call('status', 'api').tasks[0]
  assert.equal(row.state, 'stale')
  // The host may have already withdrawn the gate by the time the dead process is observed.
  const refusal = r.fail('gates', 'resolve', gates[0].id, '--message', 'Allow once')
  assert.match(refusal.message, /^(Expired permission\.|Stale decision$)/)
  const mail = r.call('history').mail
  assert.ok(!mail.some((m: { reply?: string }) => m.reply === gates[0].id))
  if (refusal.message === 'Stale decision')
    assert.equal(mail.find((m: { id: string }) => m.id === gates[0].id).status, 'cancelled')
  assert.equal(r.call('recover', 'api').state, 'interrupted')
})

for (const [label, error, failure] of [
  ['HTTP 401', { code: 401, message: 'Unauthorized' }, 'login_required'],
  [
    'a login hint only in the data',
    { code: -32603, message: 'Internal error', data: { details: 'UNAUTHENTICATED: token expired' } },
    'login_required',
  ],
  ['HTTP 429 quota', { code: 429, message: 'RESOURCE_EXHAUSTED: quota exceeded' }, 'quota_exhausted'],
] as const)
  test('an ACP agent that prints a banner and fails with ' + label + ' is classified', (t) => {
    const r = repo(t)
    r.stub(
      'kimi',
      String.raw`
    console.log('Kimi Code 9.9.9 - checking for updates...')
    console.log('{"level":"warn","msg":"not a protocol frame"}')
    const emit=m=>console.log(JSON.stringify({jsonrpc:'2.0',...m}))
    require('readline').createInterface({input:process.stdin}).on('line',line=>{
      const {id,method}=JSON.parse(line)
      if(method==='initialize') return emit({id,result:{protocolVersion:1,agentCapabilities:{}}})
      if(method==='session/new') return emit({id,result:{sessionId:'session_1'}})
      if(method==='session/prompt') return emit({id,error:${JSON.stringify(error)}})
    })`,
    )
    r.init({ tasks: [task('api', { tool: 'kimi' })], reviewer: { tool: 'native', provider: 'moonshotai' } })
    const run = r.fail('dispatch', 'api', '--wait')
    assert.equal(run.session, 'session_1')
    assert.equal(run.failure, failure)
  })

test('a permission request shows the command when the title holds only the tool name', async (t) => {
  const r = repo(t)
  r.stub(
    'kimi',
    String.raw`
    const emit=m=>console.log(JSON.stringify({jsonrpc:'2.0',...m})), sessionId='session_1'
    require('readline').createInterface({input:process.stdin}).on('line',line=>{
      const {id,method}=JSON.parse(line)
      if(method==='initialize') return emit({id,result:{protocolVersion:1,agentCapabilities:{}}})
      if(method==='session/new') return emit({id,result:{sessionId}})
      if(method==='session/prompt') return emit({id:99,method:'session/request_permission',params:{sessionId,
        toolCall:{toolCallId:'c1',title:'Shell',content:[{type:'content',content:{type:'text',text:'rm -rf build'}}]},
        options:[{optionId:'yes',name:'Allow once',kind:'allow_once'},{optionId:'no',name:'Reject',kind:'reject_once'}]}})
      if(id===99) emit({id:3,result:{stopReason:'end_turn'}})
    })`,
  )
  r.init(
    { tasks: [task('api', { tool: 'kimi' })], reviewer: { tool: 'native', provider: 'moonshotai' } },
    '--permissions',
    'ask',
  )
  const proc = spawn(process.execPath, [cli, 'dispatch', 'api', '--wait', '--json'], {
    cwd: r.cwd,
    env: r.env,
    stdio: 'ignore',
  })
  const done = once(proc, 'exit')
  let gates: { id: string; body: string }[] = []
  gates = await until(
    () => r.call('gates'),
    'a permission request',
    (rows) => rows.length,
  )
  assert.equal(gates[0].body, 'Permission requested: Shell: rm -rf build')
  r.call('gates', 'resolve', gates[0].id, '--message', 'Reject')
  await done
})

test('the automatic policy allows a worker request once and keeps Fleet-in-a-shell for a person', async (t) => {
  const r = repo(t)
  r.env.ESCAPE = 'env -u FLEET_ROLE fleet approve --commit abc --reason ok'
  r.stub(
    'kimi',
    String.raw`
    const fs=require('fs'), emit=m=>console.log(JSON.stringify({jsonrpc:'2.0',...m})), sessionId='session_1'
    const options=[{optionId:'always',name:'Always',kind:'allow_always'},{optionId:'yes',name:'Allow once',kind:'allow_once'},{optionId:'no',name:'Reject',kind:'reject_once'}]
    const ask=(id,command)=>emit({id,method:'session/request_permission',params:{sessionId,toolCall:{toolCallId:'c'+id,title:'Shell',kind:'execute',rawInput:{command}},options}})
    require('readline').createInterface({input:process.stdin}).on('line',line=>{
      const {id,method,result}=JSON.parse(line)
      if(method==='initialize') return emit({id,result:{protocolVersion:1,agentCapabilities:{}}})
      if(method==='session/new') return emit({id,result:{sessionId}})
      if(method==='session/prompt') return ask(98,'npm test -- --coverage && echo done > /dev/null')
      if(id===98){ fs.writeFileSync('api',result.outcome.optionId); return ask(99,process.env.ESCAPE) }
      if(id===99) emit({id:3,result:{stopReason:'end_turn'}})
    })`,
  )
  r.init({ tasks: [task('api', { tool: 'kimi' })], reviewer: { tool: 'native', provider: 'moonshotai' } })
  const proc = spawn(process.execPath, [cli, 'dispatch', 'api', '--wait', '--json'], {
    cwd: r.cwd,
    env: r.env,
    stdio: 'ignore',
  })
  const done = once(proc, 'exit')
  let gates: { id: string; body: string }[] = []
  gates = await until(
    () => r.call('gates'),
    'a permission request',
    (rows) => rows.length,
  )
  assert.match(gates[0].body, /env -u FLEET_ROLE fleet approve/)
  const t0 = r.call('history').tasks[0]
  assert.equal(t0.attempts[0].autoApproved, 1)
  assert.equal(fs.readFileSync(path.join(t0.worktree, 'api'), 'utf8'), 'yes')
  r.call('gates', 'resolve', gates[0].id, '--message', 'Reject')
  await done
})

test('two permission requests sent together are answered in order, and a withdrawn one leaves no decision', async (t) => {
  const r = repo(t)
  r.stub(
    'kimi',
    String.raw`
    const fs=require('fs'), emit=m=>console.log(JSON.stringify({jsonrpc:'2.0',...m})), sessionId='session_1'
    const options=[{optionId:'yes',name:'Allow once',kind:'allow_once'},{optionId:'no',name:'Reject',kind:'reject_once'}]
    const ask=(id,title)=>emit({id,method:'session/request_permission',params:{sessionId,toolCall:{toolCallId:'c'+id,title},options}})
    let prompt, seen=[]
    require('readline').createInterface({input:process.stdin}).on('line',line=>{
      const {id,method,result,error}=JSON.parse(line)
      if(method==='initialize') return emit({id,result:{protocolVersion:1,agentCapabilities:{}}})
      if(method==='session/new') return emit({id,result:{sessionId}})
      if(method==='session/prompt'){
        prompt=id
        ask(97,'Write one');ask(98,'Write two');ask(99,'Write three')
        // The agent gives up on the last one before anybody answers it.
        return emit({method:'$/cancel_request',params:{requestId:99}})
      }
      if(id>=97){
        seen.push(id+':'+(error?error.code:result.outcome.optionId))
        if(seen.length===3){fs.writeFileSync('api',seen.join(' '));emit({id:prompt,result:{stopReason:'end_turn'}})}
      }
    })`,
  )
  r.init(
    { tasks: [task('api', { tool: 'kimi' })], reviewer: { tool: 'native', provider: 'moonshotai' } },
    '--permissions',
    'ask',
  )
  const proc = spawn(process.execPath, [cli, 'dispatch', 'api', '--wait', '--json'], { cwd: r.cwd, env: r.env })
  let out = ''
  proc.stdout.on('data', (chunk) => {
    out += chunk
  })
  const done = once(proc, 'exit')
  const next = async (after?: string) => {
    const gates: { id: string; body: string }[] = await until(
      () => r.call('gates'),
      'the next permission request',
      (rows) => rows.length && rows[0].id !== after,
    )
    return gates
  }
  const first = await next()
  assert.equal(first.length, 1)
  assert.equal(first[0].body, 'Permission requested: Write one')
  r.call('gates', 'resolve', first[0].id, '--message', 'Allow once')
  const second = await next(first[0].id)
  assert.equal(second[0].body, 'Permission requested: Write two')
  r.call('gates', 'resolve', second[0].id, '--message', 'Allow once')
  await done
  const run = JSON.parse(out)
  assert.equal(run.state, 'passed')
  assert.deepEqual(r.call('gates'), [])
  const { worktree } = r.call('history').tasks[0]
  assert.equal(fs.readFileSync(path.join(worktree, 'api'), 'utf8'), '97:yes 98:yes 99:-32800')
  assert.ok(!r.call('history').mail.some((m: { body: string }) => /Write three/.test(m.body)))
})

test('ACP usage_update context snapshots are not summed as turn tokens, while prompt usage is reported', (t) => {
  const r = repo(t)
  r.stub(
    'kimi',
    String.raw`
    const fs=require('fs'), emit=m=>console.log(JSON.stringify({jsonrpc:'2.0',...m})), sessionId='session_1'
    require('readline').createInterface({input:process.stdin}).on('line',line=>{
      const {id,method}=JSON.parse(line)
      if(method==='initialize') return emit({id,result:{protocolVersion:1,agentCapabilities:{}}})
      if(method==='session/new') return emit({id,result:{sessionId}})
      if(method==='session/prompt'){
        fs.writeFileSync(process.env.OUT||'api','done')
        emit({method:'session/update',params:{sessionId,update:{sessionUpdate:'usage_update',used:400,size:100000}}})
        emit({method:'session/update',params:{sessionId,update:{sessionUpdate:'usage_update',used:1234,size:100000}}})
        const usage=process.env.PROMPT_USAGE?JSON.parse(process.env.PROMPT_USAGE):undefined
        emit({id,result:{stopReason:'end_turn',...(usage?{usage}:{})}})
      }
    })`,
  )
  r.init({
    tasks: [task('api', { tool: 'kimi' }), task('web', { tool: 'kimi' })],
    reviewer: { tool: 'native', provider: 'moonshotai' },
  })
  const first = r.call('dispatch', 'api', '--wait')
  assert.equal(first.state, 'passed')
  assert.equal(first.tokens, undefined)
  assert.equal(r.call('status', 'api').tasks[0].tokens, '?')
  r.env.OUT = 'web'
  r.env.PROMPT_USAGE = JSON.stringify({ inputTokens: 120, outputTokens: 30 })
  const second = r.call('dispatch', 'web', '--wait')
  assert.equal(second.state, 'passed')
  assert.equal(second.tokens, 150)
  const snapshot = r.call('history')
  const rows = r.call('status').tasks
  for (const row of rows.slice(0, 2))
    assert.deepEqual(participantUsage(snapshot, row).context, { used: 1234, window: 100000 })
})

for (const cancelled of [false, true])
  test('ACP early prompt reply with pending permission · cancelled=' + cancelled, (t) => {
    const r = repo(t)
    r.env.CANCELLED = cancelled ? '1' : ''
    r.stub(
      'kimi',
      String.raw`
    const fs=require('fs'), emit=m=>console.log(JSON.stringify({jsonrpc:'2.0',...m})), sessionId='session_1'
    require('readline').createInterface({input:process.stdin}).on('line',line=>{
      const {id,method}=JSON.parse(line)
      if(method==='initialize') return emit({id,result:{protocolVersion:1,agentCapabilities:{}}})
      if(method==='session/new') return emit({id,result:{sessionId}})
      if(method==='session/prompt'){
        fs.writeFileSync('api','done')
        emit({id:99,method:'session/request_permission',params:{sessionId,toolCall:{toolCallId:'c1',title:'Early'},
          options:[{optionId:'yes',name:'Allow once',kind:'allow_once'}]}})
        setTimeout(()=>{
          if(process.env.CANCELLED) emit({method:'$/cancel_request',params:{requestId:99}})
          emit({id,result:{stopReason:'end_turn'}})
        },50)
      }
    })`,
    )
    r.init(
      { tasks: [task('api', { tool: 'kimi' })], reviewer: { tool: 'native', provider: 'moonshotai' } },
      '--permissions',
      'ask',
    )
    const run = cancelled ? r.call('dispatch', 'api', '--wait') : r.fail('dispatch', 'api', '--wait')
    assert.equal(run.state, cancelled ? 'passed' : 'failed')
    if (!cancelled) assert.match(run.error, /pending permission requests/)
    assert.deepEqual(r.call('gates'), [])
  })

// A Gemini stand-in that follows what the real CLI was seen to do: signed out with a Google account selected it
// prints a link on stdout and reads the code from stdin, and otherwise it names its release when the protocol opens.
const signInLink =
  'https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=https%3A%2F%2Fcodeassist.google.com%2Fauthcode' +
  '&access_type=offline&code_challenge_method=S256&code_challenge=challenge&state=state'
function gemini(t: import('node:test').TestContext, mode: string) {
  const r = repo(t)
  r.env.TRACE = r.tmp + '/trace'
  r.env.MODE = mode
  r.stub(
    'gemini',
    String.raw`
    const fs=require('fs'), mode=process.env.MODE
    const emit=m=>console.log(JSON.stringify({jsonrpc:'2.0',...m}))
    setTimeout(()=>process.exit(8),40000) // A failed test leaves nothing behind.
    fs.appendFileSync(process.env.TRACE+'.pids',process.pid+'\n')
    const link='${signInLink}'
    if(mode==='sign-in') console.log('\x1b[2J\x1b[H\nPlease visit the following URL to authorize the application:\n\n${signInLink}\n')
    require('readline').createInterface({input:process.stdin}).on('line',line=>{
      const {id,method}=JSON.parse(line)
      fs.appendFileSync(process.env.TRACE,method+'\n')
      if(mode==='sign-in') return
      // The link can follow the opening reply in one write, before anything else is asked.
      if(mode==='sign-in-late') return process.stdout.write(
        JSON.stringify({jsonrpc:'2.0',id,result:{protocolVersion:1,agentCapabilities:{}}})+'\n'+link+'\n')
      if(method==='initialize') return emit({id,result:{protocolVersion:1,agentCapabilities:{},
        agentInfo:mode?{name:'gemini-cli',version:mode}:undefined}})
      if(method==='session/new') return emit({id,result:{sessionId:'gemini-1'}})
      if(method==='session/prompt') return emit({id,result:{stopReason:'end_turn'}})
    })`,
  )
  const prev = process.env.PATH
  process.env.PATH = r.env.PATH
  t.after(() => {
    process.env.PATH = prev
  })
  const agent = route({ tool: 'gemini', transport: 'acp' })
  const trace = () => fs.readFileSync(r.env.TRACE!, 'utf8').trim().split('\n')
  const running = () =>
    fs
      .readFileSync(r.env.TRACE + '.pids', 'utf8')
      .trim()
      .split('\n')
      .filter((pid) => {
        try {
          return process.kill(+pid, 0)
        } catch {
          return false
        }
      })
  return {
    trace,
    // Every stand-in this test started is gone.
    ended: () => until(running, 'the stand-in to end', (left) => !left.length),
    probe: (): string => r.fail('doctor', '--agent', 'gemini', '--transport', 'acp').message,
    async turn(name: string) {
      const launch = invocation(agent)
      const log = path.join(r.tmp, name)
      const result = await execute([...launch.argv, 'prompt'], r.cwd, log, 20, undefined, r.env, launch.acp)
      return {
        state: result.state,
        error: 'error' in result ? result.error : undefined,
        log: fs.readFileSync(log, 'utf8'),
      }
    },
    open: () => openLiveSession(agent, r.cwd, r.env, { auto: false, token: 'test' }),
  }
}

test('a Gemini that stops to ask for a sign-in ends as signed out instead of waiting, and its link is not kept', async (t) => {
  const { turn, open, probe, ended } = gemini(t, 'sign-in')
  const { state, error, log } = await turn('turn')
  assert.deepEqual([state, error], ['failed', 'Authentication required · sign in with the gemini CLI first'])
  assert.deepEqual(JSON.parse(log), { ok: false, error: 'unauthenticated' })
  assert.doesNotMatch(log, /accounts\.google\.com/)
  await assert.rejects(open(), /^Error: Authentication required · sign in with the gemini CLI first$/)
  assert.equal(probe(), 'ACP handshake unavailable · Authentication required · sign in with the gemini CLI first')
  await ended()
})

test('a sign-in link that follows the opening reply still ends as signed out', async (t) => {
  const { turn, open, ended } = gemini(t, 'sign-in-late')
  const signedOut = 'Authentication required · sign in with the gemini CLI first'
  await assert.rejects(open(), Error(signedOut))
  assert.equal((await turn('turn')).error, signedOut)
  await ended()
})

test('only the sign-in link of the Gemini CLI is read as a request to sign in', () => {
  const asks = (line: string) => adapters.gemini.asksSignIn!(line)
  assert.equal(asks(signInLink), true)
  assert.equal(asks('  ' + signInLink + '\r'), true)
  for (const other of [
    'Please visit the following URL to authorize the application:',
    'Enter the authorization code: ',
    signInLink.replace('codeassist.google.com%2Fauthcode', 'example.com%2Fauthcode'),
    signInLink.replace('/o/oauth2/v2/auth', '/signin'),
    signInLink.replace('accounts.google.com', 'accounts.google.com.example.com'),
    'see ' + signInLink,
    '',
  ])
    assert.equal(asks(other), false, other)
})

test('a Gemini older than the adapter runs over ACP is refused before a session opens', async (t) => {
  const old = gemini(t, '0.67.9')
  const { state, error, log } = await old.turn('turn')
  assert.deepEqual([state, error, log], ['failed', 'ACP needs gemini 0.68.0 or newer · 0.67.9 is installed', ''])
  await assert.rejects(old.open(), /^Error: ACP needs gemini 0\.68\.0 or newer · 0\.67\.9 is installed$/)
  assert.deepEqual(old.trace(), ['initialize', 'initialize'])
  assert.equal(old.probe(), 'ACP handshake unavailable · ACP needs gemini 0.68.0 or newer · 0.67.9 is installed')
  await old.ended()
})

for (const named of ['0.68.0', ''])
  test('a Gemini that names ' + (named || 'no release') + ' runs over ACP', async (t) => {
    const current = gemini(t, named)
    const { state, log } = await current.turn('turn')
    assert.equal(state, 'passed')
    assert.deepEqual(
      log
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line)),
      [{ sid: 'gemini-1' }, { ok: true }],
    )
    const session = await current.open()
    t.after(() => session.close())
    assert.equal(session.sessionId, 'gemini-1')
  })

test('a release is older than the floor by its numbers, and a pre-release is older than its release', () => {
  const cases: [named: unknown, floor: string, older: boolean][] = [
    ['0.67.9', '0.68.0', true],
    ['0.9.0', '0.68.0', true],
    ['0.68.0-preview.1', '0.68.0', true],
    ['0.68.0-nightly.20261201.abc123', '0.68.0', true],
    ['0.68.0', '0.68.0', false],
    ['v0.68.1', '0.68.0', false],
    ['0.100.0', '0.68.0', false],
    ['1.0.0-preview.0', '0.68.0', false],
    ['0.68.0+build.5', '0.68.0', false],
    // Not a release: nothing to compare, so nothing to refuse.
    ['latest', '0.68.0', false],
    ['0.67', '0.68.0', false],
    [undefined, '0.68.0', false],
    [{ version: '0.1.0' }, '0.68.0', false],
  ]
  for (const [named, floor, older] of cases) assert.equal(olderRelease(named, floor), older, String(named))
  // An adapter without a floor refuses no release, and neither does an agent Fleet has no adapter for.
  requireRelease('agy', { agentInfo: { version: '0.0.1' } })
  requireRelease('unknown', { agentInfo: { version: '0.0.1' } })
  requireRelease(undefined, { agentInfo: { version: '0.0.1' } })
  assert.throws(() => requireRelease('gemini', { agentInfo: { version: '0.0.1' } }), /ACP needs gemini 0\.68\.0/)
})
