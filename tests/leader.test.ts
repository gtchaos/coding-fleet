import { runId } from '../src/store/db/runs/run-store.ts'
import type { Audit, Message, Attempt } from '../src/types.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { repo, cli, task, sid, waitForMail, openScreen, typesKeys, until } from './helpers.ts'
import { managedLeader, optionalRun, edit } from '../src/store/store.ts'
import { post, openGate, resolveGate, resting, waiting } from '../src/runtime/orchestration/protocol.ts'
import { conversations } from '../src/store/db/conversations.ts'
import { workspace } from '../src/store/workspace.ts'
import {
  startWork,
  followWork,
  chatSendLeader,
  beginLeaderTurn,
  checkTurnBudget,
  finishLeaderTurn,
} from '../src/runtime/orchestration/leader.ts'

function mock(r: ReturnType<typeof repo>, tool: string, code: string) {
  r.stub(
    tool,
    [
      'const cli=' + JSON.stringify(cli) + ', sid=' + JSON.stringify(sid),
      "const fs=require('fs'), cp=require('child_process')",
      "const call=(...args)=>JSON.parse(cp.execFileSync(process.execPath,[cli,...args,'--json'],{encoding:'utf8'}))",
      'const emit=e=>console.log(JSON.stringify(e))',
      "const answer=text=>emit({type:'item.completed',item:{type:'agent_message',text}})",
      'const prompt=process.argv.at(-1)',
      "const role=process.env.FLEET_ROLE==='leader'?'Leader':'Worker'",
      "const fullBrief=prompt.startsWith('Fleet role: '+role)&&prompt.includes('Prefer deletion, reuse')",
      "const shortBrief=role==='Leader'&&prompt.includes('holds the full rules')&&prompt.includes('If a fleet command fails')&&process.argv.some(a=>/resume/.test(a))",
      'if(fullBrief===shortBrief) process.exit(23)',
      "const events=()=>JSON.parse(prompt.split('Incoming events: ').at(-1))",
      code,
      tool === 'codex' ? "emit({type:'turn.completed'})" : '',
    ].join('\n'),
  )
}
const state = (r: ReturnType<typeof repo>, name = 'demo') => r.history(name)

test('live and background turns share progress accounting and preserve concurrent approvals', (t) => {
  const r = repo(t)
  r.init()
  for (const live of [undefined, 'session-token']) {
    const s = state(r)
    s.leader = { id: 'leader', agent: { tool: 'codex' }, attempts: [], actions: 2 }
    const message = post(s, 'user', 'leader', 'check this')
    const attempt: Attempt = { id: 'turn', state: 'running', live }
    beginLeaderTurn(s, attempt, [message], 'rules')
    assert.equal(message.status, 'claimed')
    assert.equal(s.leader.state, 'running')
    const result = { ...attempt, state: 'failed' as const, error: 'agent exited' }
    s.leader.actions++
    s.leader.attempts[0].autoApproved = 1
    finishLeaderTurn(s, result)
    const saved = s.leader.attempts[0]
    assert.equal(saved.progressed, true)
    assert.equal(saved.autoApproved, 1)
    assert.equal(saved.mark, undefined)
    assert.equal(saved.live, undefined)
    assert.equal(s.leader.state, 'blocked')
    assert.equal(message.status, 'uncertain')
  }
})

test('a human decision wakes the leader once after the store lock is released', (t) => {
  const r = repo(t)
  r.init()
  const dir = path.join(r.cwd, '.git/fleet-node/demo')
  edit(dir, (s) => {
    s.leader = { id: 'leader', goal: 'Coordinate', agent: s.tasks[0].agent, attempts: [], state: 'idle' }
  })
  const q = openGate(dir, 'api', 'Choose')
  let wakes = 0
  const wake = () =>
    edit(dir, (s) => {
      wakes++
      assert.equal(s.mail.filter((m) => m.to === 'leader' && m.gateId === q.id).length, 1)
    })
  const first = resolveGate(dir, q.id, 'yes', wake)
  assert.equal(resolveGate(dir, q.id, 'yes', wake).id, first.id)
  assert.equal(wakes, 1)
})

test('cold leader → init → dispatch → ask → exact reply → completion wake', async (t) => {
  const r = repo(t)
  mock(
    r,
    'claude',
    [
      "call('send','leader','--note','Checking shape')",
      "const question=call('ask','Which shape?','--timeout','30')",
      "if(question.body!=='array') process.exit(4)",
      "fs.writeFileSync('api','[]')",
      "call('send','user','--message','shape selected')",
      "emit({type:'result',session_id:process.argv[process.argv.indexOf('--session-id')+1],is_error:false,result:'completed array'})",
    ].join('\n'),
  )
  mock(
    r,
    'codex',
    [
      "emit({type:'thread.started',thread_id:sid})",
      'const e=events()[0]',
      "if(e.kind==='objective'){",
      "const plan={branch:'integration',base:'HEAD',name:process.env.FLEET_RUN,checks:{unit:['true']},tasks:[{id:'api',goal:'array',paths:['api'],agent:{tool:'claude'}}],reviewer:{tool:'codex'}}",
      "fs.writeFileSync('.git/test-plan',JSON.stringify(plan))",
      "process.env.GIT_DIR='/missing-agent-git-dir'",
      "call('init','.git/test-plan');call('claim','api');call('dispatch','api');answer('dispatched')",
      '}else{',
      "if(!process.argv.includes('resume')||!process.argv.includes(sid))process.exit(5)",
      "if(e.kind==='question') {call('reply',e.id,'--message','array');answer('answered')}",
      "else answer('worker received: '+e.body)",
      '}',
    ].join('\n'),
  )
  const result = r.call('run', 'implement the feature', '-f', 'demo')
  assert.equal(result.state, 'idle')
  await until(() => state(r).mail.some((m: Message) => m.body.includes('worker received: passed')))
  // The leader leaves the finished work where it is. Fleet names the next step once and accepts the second silence.
  const s = await until(
    () => state(r),
    'the reminder to be answered',
    ({ leader }) => leader.attempts.length === 4 && leader.state === 'idle',
  )
  assert.match(s.mail.at(-1).body, /Next step: inspect_required for api/)
  assert.equal(r.call('status', 'api', '--run', 'demo').tasks[0].note, 'Checking shape')
  assert.equal(s.leader.attempts.at(-1).evidence, 'confirmed')
  assert.equal(s.tasks[0].state, 'passed')
  assert.equal(s.mail.filter((m: Message) => m.reply).length, 1)
  assert.ok(r.call('inbox').some((m: Message) => m.to === 'user' && m.body === 'shape selected'))
  r.fail('reply', s.mail.find((m: Message) => m.kind === 'question').id, '--message', 'wrong')
  r.call('wake')
  assert.equal(state(r).leader.attempts.length, 4)
  const follow = () => r.call('send', 'leader', '--message', 'check progress', '--key', 'progress')
  const first = follow()
  await until(() => state(r).leader.attempts.length === 5 && state(r).leader.state === 'idle')
  assert.equal(follow().id, first.id)
  assert.equal(r.call('wake').turns, 5)
  assert.ok(state(r).mail.at(-1).body.includes('check progress'))
})

test('a linked leader receives its owner answer while another Run has a worker in flight', async (t) => {
  const r = repo(t)
  const previous = process.env.PATH
  process.env.PATH = r.env.PATH
  t.after(() => {
    process.env.PATH = previous
  })
  const ready = path.join(r.tmp, 'ready')
  const release = path.join(r.tmp, 'release')
  mock(
    r,
    'claude',
    [
      'if(/private-chat|only-A/.test(prompt))process.exit(4)',
      'fs.writeFileSync(' + JSON.stringify(ready) + ",'')",
      'const timer=setInterval(()=>{',
      'if(!fs.existsSync(' + JSON.stringify(release) + '))return',
      "clearInterval(timer);fs.writeFileSync('api','[]')",
      "emit({type:'result',session_id:process.argv[process.argv.indexOf('--session-id')+1],is_error:false,result:'completed'})",
      '},50);setTimeout(()=>process.exit(3),30000).unref()',
    ].join('\n'),
  )
  mock(
    r,
    'codex',
    [
      'const name=process.env.FLEET_RUN',
      'if(!/^run_[a-f0-9]{24}$/.test(name))process.exit(8)',
      "fs.appendFileSync('.git/'+name+'.prompts',prompt+'\\n')",
      "const session=fullBrief?require('crypto').randomUUID():process.argv.find(a=>/^[0-9a-f-]{36}$/.test(a))",
      "emit({type:'thread.started',thread_id:session})",
      'const e=events()[0]',
      "if(e.kind!=='objective')answer('received '+e.body)",
      "else if(e.body==='only-A'){call('ask','Which shape?','--owner','--key','shape');answer('asked')}",
      'else{',
      "const plan={branch:'integration',base:'HEAD',name,checks:{unit:['true']},tasks:[{id:'api',goal:'only-B',paths:['api'],agent:{tool:'claude'}}],reviewer:{tool:'codex'}}",
      "fs.writeFileSync('.git/test-plan',JSON.stringify(plan))",
      "call('init','.git/test-plan');call('claim','api');call('dispatch','api');answer('dispatched')",
      '}',
    ].join('\n'),
  )
  const chat = conversations(workspace(r.cwd), 'owner')
  const { conversation } = chat.send({ request: 'chat', body: 'private-chat' })
  const turn = chat.claim(conversation)!
  chat.submitting(turn)
  chat.accepted(turn)
  chat.settle(turn, 'ok')
  for (const goal of ['only-A', 'only-B']) {
    await startWork(r.cwd, 'owner', { conversation, goal, base: r.base, request: goal, agent: 'codex' })
  }
  const linked = () => chat.linked(conversation).runs!
  const [a, b] = linked()
  assert.equal(r.call('wake', '-f', a.name).state, 'planning_required')
  const question = linked()[0].questions[0].id
  assert.equal(r.call('wake', '-f', b.name).state, 'idle')
  await until(() => fs.existsSync(ready), 'B worker to start')
  try {
    const answer = { conversation, question, transferId: null, request: 'answer', body: 'array-for-A' }
    assert.throws(() => followWork(r.cwd, 'owner', { ...answer, run: b.run }), /Unknown or answered/)
    followWork(r.cwd, 'owner', { ...answer, run: a.run })
    assert.equal(r.call('wake', '-f', a.name).state, 'planning_required')
    assert.equal(state(r, b.name).tasks[0].state, 'running')
    assert.equal(linked()[0].questions.length, 0)
  } finally {
    fs.writeFileSync(release, '')
  }
  const finished = await until(
    () => state(r, b.name),
    'B to finish',
    (s) => s.tasks[0].state === 'passed' && s.leader.state === 'idle' && s.leader.attempts.length >= 2,
  )
  const prompts = (name: string) => fs.readFileSync(path.join(r.cwd, '.git', name + '.prompts'), 'utf8')
  assert.match(prompts(a.run), /array-for-A/)
  assert.doesNotMatch(prompts(a.run), /private-chat|only-B/)
  assert.doesNotMatch(prompts(b.run), /private-chat|only-A|array-for-A/)
  const attempts = state(r, a.name).leader.attempts
  assert.equal(attempts.length, 2)
  assert.ok(attempts[0].session)
  assert.equal(attempts[1].session, attempts[0].session)
  assert.notEqual(finished.leader.attempts[0].session, attempts[0].session)
})

test('busy leader batches messages and stale sessions fail closed', async (t) => {
  const r = repo(t)
  mock(
    r,
    'codex',
    [
      "if(process.argv.includes('resume')) {",
      'if(events().length!==2)process.exit(3)',
      "emit({type:'thread.started',thread_id:'22345678-1234-1234-1234-123456789abc'})",
      "} else {emit({type:'thread.started',thread_id:sid});answer('hello');" + waitForMail + '}',
    ].join('\n'),
  )
  const p = spawn(process.execPath, [cli, '-f', 'demo', 'run', 'do work'], { cwd: r.cwd, env: r.env })
  const done = new Promise((resolve) => p.once('exit', resolve))
  await until(() => optionalRun(path.join(r.cwd, '.git/fleet-node/demo'))?.leader?.state === 'running')
  r.call('send', 'leader', '--message', 'one')
  r.call('send', 'leader', '--message', 'two')
  fs.writeFileSync(path.join(r.cwd, 'sent'), '1')
  assert.equal(await done, 1)
  assert.equal(state(r).leader.attempts.length, 2)
  assert.equal(state(r).leader.attempts[1].evidence, 'mismatch')
  r.call('wake')
  assert.equal(state(r).leader.attempts.length, 2)
})

test('agent override and missing ID never trigger fallback or replay', (t) => {
  const r = repo(t)
  mock(r, 'gemini', "emit({type:'result',status:'success'})")
  mock(r, 'codex', "fs.writeFileSync('unexpected','bad')")
  assert.match(r.fail('run', 'goal', '--agent', 'unknown').message, /No direct leader/)
  assert.deepEqual(r.call('list'), [])
  r.fail('run', '开发登录功能', '--agent', 'gemini', '-f', 'demo')
  r.call('wake')
  assert.equal(state(r).leader.agent.tool, 'gemini')
  assert.equal(state(r).leader.attempts.length, 1)
  assert.ok(!fs.existsSync(path.join(r.cwd, 'unexpected')))
})

test('an explicit leader instruction keeps follow-up questions in the same Run without workers, branches or worktrees', {
  skip: !typesKeys,
  timeout: 35000,
}, async (t) => {
  const r = repo(t)
  const branches = r.git(r.cwd, 'branch', '--list')
  mock(
    r,
    'codex',
    "if(!prompt.includes('reply directly') || process.env.FLEET_ROLE!=='leader')process.exit(12);emit({type:'thread.started',thread_id:sid});answer('echo '+events()[0].body)",
  )
  const s = openScreen('node "' + cli + '" --permissions auto', 124, 26, {
    cwd: r.cwd,
    env: { ...r.env, TERM: 'xterm-256color' },
  })
  t.after(() => s.child.kill())
  await s.see('Ask a question')
  for (const [i, question] of ['what is a queue?', 'question 2', 'question 3'].entries()) {
    s.type((i === 0 ? '@leader ' : '') + question + '\r')
    await s.see('echo ' + question)
  }
  s.type('\x18a')
  assert.match(await s.see('enter open · → back'), /Command Center/)
  s.type('\x1b')
  await s.see(/^(?![\s\S]*Command Center)[\s\S]*echo question 3/)
  s.type('\x04')
  assert.equal(await s.exited, 0)
  assert.doesNotMatch(s.raw(), /TEAM \(Tab switch/)
  assert.deepEqual(
    r
      .call('history')
      .mail.filter((m: Message) => m.from === 'user')
      .map((m: Message) => m.body),
    ['what is a queue?', 'question 2', 'question 3'],
  )
  const history = r.call('history')
  assert.equal(history.leader.attempts.length, 3)
  assert.deepEqual(history.tasks, [])
  assert.deepEqual(history.audits, [])
  assert.equal(history.ref, undefined)
  assert.equal(r.git(r.cwd, 'branch', '--list'), branches)
  assert.equal(r.git(r.cwd, 'worktree', 'list', '--porcelain').split('worktree ').length, 2)
})

// An event nobody typed, such as a worker's report. Turns spent on these are the ones the limit counts.
const report = (r: ReturnType<typeof repo>, body: string, name = 'demo') => {
  edit(path.join(r.cwd, '.git/fleet-node', name), (s) => {
    post(s, 'api', 'leader', body)
  })
  r.call('-f', name, 'wake')
}

test('invalid native model and overflowing usage cannot strand a leader turn', (t) => {
  const r = repo(t)
  mock(
    r,
    'claude',
    [
      "const session_id=process.argv[process.argv.indexOf('--session-id')+1]",
      "emit({type:'system',subtype:'init',session_id,model:{name:'bad'}})",
      "emit({type:'result',session_id,is_error:false,result:'done',usage:{total_tokens:Number.MAX_SAFE_INTEGER}})",
      "emit({type:'result',session_id,is_error:false,result:{},usage:{total_tokens:1}})",
    ].join('\n'),
  )
  r.call('run', 'start', '--agent', 'claude', '-f', 'demo')
  const { leader } = state(r)
  assert.equal(leader.state, 'idle')
  assert.equal(leader.attempts[0].actual, undefined)
  assert.equal(leader.attempts[0].tokens, undefined)
  assert.equal(leader.attempts[0].answer, 'done')
})

test('last successful direct tool wins and only eight turns nobody asked for may run', async (t) => {
  const r = repo(t)
  mock(
    r,
    'claude',
    "emit({type:'result',session_id:process.argv[process.argv.indexOf(process.argv.includes('--resume')?'--resume':'--session-id')+1],is_error:false,result:'ack'})",
  )
  mock(r, 'codex', "fs.writeFileSync('unexpected','bad')")
  r.call('run', 'initial', '--agent', 'claude', '-f', 'prior')
  r.call('run', 'next', '-f', 'demo')
  assert.equal(state(r).leader.agent.tool, 'claude')
  for (let i = 2; i <= 9; i++) {
    report(r, 'report ' + i)
    await until(() => state(r).leader.attempts.length === i && state(r).leader.state !== 'running')
  }
  assert.equal(state(r).leader.state, 'blocked')
  report(r, 'one more report')
  assert.equal(state(r).leader.attempts.length, 9)
  const row = r.call('-f', 'demo', 'status', 'leader').tasks[0]
  assert.equal(row.remaining, 0)
  assert.match(row.attention, /Paused after 8 turns without progress/)
  const args = ['-f', 'demo', 'resume', 'leader', '--attempt', row.attempt]
  r.fail(...args)
  const extended = r.call(...args, '--once')
  assert.equal(extended.lastTurn, 'passed')
  assert.equal(extended.remaining, 0)
  assert.equal(extended.turns, 10)
  r.fail(...args, '--once')
  r.call('-f', 'demo', 'wake')
  const attempts = state(r).leader.attempts
  assert.equal(attempts.length, 10)
  assert.equal(attempts[9].session, attempts[8].session)
  assert.ok(!fs.existsSync(path.join(r.cwd, 'unexpected')))
})

test('a conversation never runs out of turns and a message restarts a leader that ran out by itself', async (t) => {
  const r = repo(t)
  mock(
    r,
    'claude',
    "emit({type:'result',session_id:process.argv[process.argv.indexOf(process.argv.includes('--resume')?'--resume':'--session-id')+1],is_error:false,result:'ack'})",
  )
  r.call('run', 'start', '--agent', 'claude', '-f', 'demo')
  const settled = (n: number) =>
    until(() => state(r).leader.attempts.length === n && state(r).leader.state !== 'running')
  for (let i = 2; i <= 11; i++) {
    r.call('-f', 'demo', 'send', 'leader', '--message', 'question ' + i)
    await settled(i)
  }
  assert.equal(state(r).leader.state, 'idle')
  assert.equal(r.call('-f', 'demo', 'status', 'leader').tasks[0].remaining, 8)
  for (let i = 12; i <= 19; i++) {
    report(r, 'report ' + i)
    await settled(i)
  }
  assert.equal(state(r).leader.state, 'blocked')
  // What a person sends while the leader is paused is what resumes it, and it is answered ahead of the limit.
  const dir = path.join(r.cwd, '.git/fleet-node/demo')
  chatSendLeader(dir, 'carry on')
  r.call('-f', 'demo', 'wake')
  await settled(20)
  const leader = state(r).leader
  assert.equal(leader.state, 'idle')
  assert.equal(leader.attempts[19].asked, true)
  assert.equal(r.call('-f', 'demo', 'status', 'leader').tasks[0].remaining, 8)
})

test('worker mail is task-scoped and worker replies stay in private history', (t) => {
  const r = repo(t)
  const sibling = path.join(r.tmp, 'sibling')
  r.git(r.cwd, 'worktree', 'add', '--detach', sibling, 'HEAD')
  mock(
    r,
    'codex',
    [
      "emit({type:'thread.started',thread_id:sid})",
      "const mail=call('inbox','-f','demo')",
      'const deny=(extra,env,cwd)=>{',
      "  const result=cp.spawnSync(process.execPath,[cli,'inbox','--json',...extra],{env:{...process.env,...env},cwd})",
      '  if(result.status!==2) process.exit(17)',
      '}',
      'const sibling=' + JSON.stringify(sibling),
      "deny(['--repo',sibling])",
      "deny([],{GIT_WORK_TREE:process.cwd(),GIT_DIR:fs.readFileSync('.git','utf8').slice(8).trim()},sibling)",
      "const marker=fs.readFileSync('.git')",
      "try{fs.copyFileSync(sibling+'/.git','.git');deny([])}finally{fs.writeFileSync('.git',marker)}",
      "deny(['-f','wrong'])",
      "deny([],{FLEET_RUN:'demo'})",
      "deny([],{FLEET_TURN:'expired'})",
      "deny([],{FLEET_RUN:'run_'+ '0'.repeat(24)})",
      'deny([],{},' + JSON.stringify(r.cwd) + ')',
      'fs.writeFileSync(' + JSON.stringify(path.join(r.tmp, 'worker-run')) + ',process.env.FLEET_RUN)',
      "if(mail.length!==1 || mail[0].body!=='only api' || prompt.includes('only ui')) process.exit(5)",
      "call('send','user','--message','api reply')",
      "fs.writeFileSync('api','ok')",
    ].join('\n'),
  )
  r.init({ tasks: ['api', 'ui'].map((id) => ({ id, goal: id, paths: [id], agent: { tool: 'codex' } })) })
  r.call('send', 'api', '--message', 'only api')
  r.call('send', 'ui', '--message', 'only ui')
  r.call('claim', 'api')
  r.call('dispatch', 'api', '--wait')
  assert.equal(fs.readFileSync(path.join(r.tmp, 'worker-run'), 'utf8'), runId(path.join(r.cwd, '.git/fleet-node/demo')))
  assert.ok(r.call('inbox').some((m: Message) => m.from === 'api' && m.body === 'api reply'))
  r.fail('send', 'review', '--message', 'approve')
  r.fail('send', 'api', '--message', 'after completion')
  r.fail('send', 'leader', '--message', 'no leader')
  assert.equal(r.call('history').tasks[1].attempts.length, 0)
})

test('doctor runs the local probe without a model and denies a blocked leader before bootstrap', (t) => {
  const r = repo(t)
  const unexpected = "require('fs').writeFileSync('unexpected','model')"
  // The two questions doctor may ask the CLI itself. Anything else would be a model call.
  const checked =
    "const asked=process.argv.slice(2).join(' ');if (asked==='login status') {console.log('Logged in using ChatGPT');process.exit(0)};" +
    "if (asked==='--version') {console.log('codex-cli 0.0.1');process.exit(0)};" +
    unexpected
  r.stub(
    'codex',
    checked,
    "const a=process.argv.slice(process.argv.indexOf('--')+1);require('child_process').execFileSync(a.shift(),a,{stdio:'inherit'});process.exit(0)",
  )
  r.stub('gh', "process.exit(process.argv.slice(2).join(' ')==='auth status --hostname github.com'?0:1)")
  const d = r.call('doctor')
  assert.equal(d.codex, 'ok')
  assert.equal(d.github, 'ok')
  assert.equal(d.agents.find((a: { tool: string }) => a.tool === 'codex').authorization, 'Signed in')
  r.stub('gh', 'process.exit(1)')
  assert.match(r.call('doctor').github, /auth status/)
  r.stub('codex', checked, "process.stdout.write('Git refs: write denied');process.exit(0)")
  assert.match(r.call('doctor').codex, /Git refs/)
  assert.match(r.fail('run', 'add feature', '--agent', 'codex', '--permissions', 'ask').message, /fleet doctor/)
  r.stub('codex', unexpected, 'process.exit(1)')
  assert.match(r.fail('run', 'add feature', '--agent', 'codex', '--permissions', 'ask').message, /unavailable/)
  assert.deepEqual(r.call('list'), [])
  assert.ok(!fs.existsSync(path.join(r.cwd, 'unexpected')))
  // Default --permissions auto uses danger-full-access and does not require a workspace-write probe.
  r.stub(
    'codex',
    "console.log(JSON.stringify({type:'thread.started',thread_id:'" +
      sid +
      "'}));console.log(JSON.stringify({type:'turn.completed'}))",
    "process.stdout.write('Git refs: write denied');process.exit(0)",
  )
  assert.equal(r.call('run', 'add feature', '--agent', 'codex', '-f', 'demo').lastTurn, 'passed')
  const argv: string[] = state(r).leader.attempts[0].argv
  assert.equal(argv[argv.indexOf('--sandbox') + 1], 'danger-full-access')
})

test('codex runs pass FLEET_* via shell_environment_policy so subcommands keep their role', (t) => {
  const r = repo(t)
  r.stub(
    'codex',
    [
      'const args=process.argv.slice(2)',
      "for (const k of ['FLEET_ROLE','FLEET_TURN','FLEET_RUN']) {",
      "  const want='shell_environment_policy.set.'+k+'='+JSON.stringify(process.env[k])",
      '  if(!args.includes(want)) process.exit(19)',
      '}',
      "console.log(JSON.stringify({type:'thread.started',thread_id:'" + sid + "'}))",
      "console.log(JSON.stringify({type:'turn.completed'}))",
    ].join('\n'),
  )
  assert.equal(r.call('run', 'verify env', '--agent', 'codex', '-f', 'demo').lastTurn, 'passed')
})

test('leader initial prompt includes installed agents and fleet attach resolves native resume argv', (t) => {
  const r = repo(t)
  r.stub('claude', '')
  r.stub(
    'codex',
    [
      'const prompt=process.argv.at(-1)',
      "if(!prompt.includes('Installed local agents:')||!prompt.includes('codex')||!prompt.includes('claude')) process.exit(21)",
      "if(!prompt.includes('Do not run fleet doctor or fleet discover')) process.exit(22)",
      "console.log(JSON.stringify({type:'thread.started',thread_id:'" + sid + "'}))",
      "console.log(JSON.stringify({type:'turn.completed'}))",
    ].join('\n'),
  )
  assert.equal(r.call('run', 'review repo', '--agent', 'codex', '-f', 'demo').lastTurn, 'passed')
  const spec = r.call('attach')
  assert.equal(spec.task, 'leader')
  assert.equal(spec.tool, 'codex')
  assert.deepEqual(spec.argv.slice(-2), ['resume', sid])
  r.env.FLEET_ROLE = 'leader'
  assert.match(r.invoke('attach').stderr, /Only a user/)
  delete r.env.FLEET_ROLE
})

test('user resumes a failed leader once without replaying the original event', (t) => {
  const r = repo(t)
  mock(
    r,
    'codex',
    [
      "emit({type:'thread.started',thread_id:sid})",
      "if(!process.argv.includes('resume')) process.exit(1)",
      "if(!process.argv.includes(sid)||process.env.FLEET_ROLE!=='leader'||events().length!==1||events()[0].type!=='resume')process.exit(3)",
      "answer('reconciled')",
    ].join('\n'),
  )
  r.fail('run', 'do work', '-f', 'demo')
  r.fail('resume', 'leader', '--session', 'wrong')
  assert.equal(r.call('wake').turns, 1)
  const resumed = r.call('resume', 'leader')
  assert.equal(resumed.answer, 'reconciled')
  assert.equal(resumed.turns, 2)
  const updated = state(r)
  assert.equal(updated.leader.id, 'leader')
  assert.equal(updated.mail[0].to, 'leader')
  assert.equal(updated.mail[0].body, 'do work')
  assert.equal(updated.mail[0].status, 'uncertain')
  assert.equal(updated.leader.attempts[1].evidence, 'confirmed')
  assert.equal(r.call('status', 'leader').tasks[0].session, sid)
  r.fail('resume', 'leader')
})

test('extra mail waits for a pending audit at the turn limit', (t) => {
  const r = repo(t)
  r.init()
  const s = state(r)
  const run = { id: 'a', state: 'running' as const }
  s.leader = { id: 'leader', attempts: [{ ...run }], turnLimit: 1, state: 'running' }
  s.audits.push({ id: 'audit', state: 'running', owner: process.pid })
  finishLeaderTurn(s, { ...run, state: 'passed' })
  post(s, 'api', 'leader', 'more')
  assert.equal(checkTurnBudget(s, waiting(s)), false)
  assert.equal(managedLeader(s).state, 'idle')
  s.audits[0].state = 'fail'
  assert.equal(checkTurnBudget(s, waiting(s)), false)
  assert.equal(managedLeader(s).state, 'blocked')
})

test('repeated failed audit receipts cannot extend the leader turn budget', async (t) => {
  const r = repo(t)
  mock(r, 'claude', 'process.exit(2)')
  mock(
    r,
    'codex',
    `
    emit({type:'thread.started',thread_id:sid})
    const count=process.env.HOME+'/count'
    fs.appendFileSync(count,'x')
    if(events()[0].kind==='objective'||fs.readFileSync(count,'utf8').length>4)answer('stop')
    else answer(call('audit').state)
  `,
  )
  r.call('run', 'implement', '--agent', 'codex', '-f', 'demo')
  r.init({ tasks: [task('api', { tool: 'claude' })], reviewer: { tool: 'codex' } })
  edit(path.join(r.cwd, '.git/fleet-node/demo'), (s) => {
    managedLeader(s).turnLimit = 2
  })
  report(r, 'try review')
  const s = await until(
    () => state(r),
    'turn budget',
    (s) => s.leader.state === 'blocked' || s.leader.attempts.length > 3,
  )
  assert.equal(s.leader.error, 'Turn budget exhausted')
  assert.equal(s.audits.length, 2)
  assert.ok(s.audits.every((a: Audit) => a.state === 'fail' && a.error?.includes('Integrate every task')))
  assert.ok(s.leader.attempts.slice(1).every((r: Attempt) => !r.progressed))
})

test('managed host relays native briefs for work and independent SHA review', async (t) => {
  const r = repo(t)
  const plan = r.file({
    name: 'demo',
    branch: 'integration',
    base: r.base,
    checks: { unit: ['node', '--version'] },
    tasks: [{ id: 'api', agent: { tool: 'native', provider: 'openai' }, goal: 'build', paths: ['api'] }],
    reviewer: { tool: 'native', provider: 'openai' },
  })
  mock(
    r,
    'codex',
    [
      "emit({type:'thread.started',thread_id:sid})",
      "if(events().some(e=>e.kind==='audit_done')){answer(call('gate').state);emit({type:'turn.completed'});process.exit(0)}",
      "if(!prompt.includes('fleet brief review'))process.exit(5)",
      "call('init'," + JSON.stringify(plan) + ')',
      "const t=call('claim','api')",
      'function delegate(text,role){',
      " if(!text.startsWith('Fleet role: '+role)||!text.includes('Justify new dependencies'))process.exit(6)",
      " return text.split(' ').at(-1)",
      '}',
      "const brief=delegate(t.brief.prompt,'Worker')",
      "const self=cp.spawnSync(process.execPath,[cli,'bind','api','--session',sid,'--brief',brief,'--json'],{encoding:'utf8'})",
      "if(!self.status || !JSON.parse(self.stdout).message.includes('Leader session cannot bind'))process.exit(7)",
      "call('bind','api','--session','worker','--brief',brief)",
      "const resumed=call('brief','api')",
      "call('bind','api','--session','worker','--brief',delegate(resumed.prompt,'Worker'))",
      "fs.writeFileSync(t.worktree+'/api','done')",
      "const git=(cwd,...args)=>cp.execFileSync('git',args,{cwd})",
      "git(t.worktree,'add','api');git(t.worktree,'commit','-qm','done')",
      "const done=call('finish','api','--session','worker')",
      "git(process.cwd(),'merge','--ff-only',done.branch)",
      "const review=call('brief','review')",
      "const file=process.env.HOME+'/review.json'",
      "fs.writeFileSync(file,JSON.stringify({session:'peer',brief:delegate(review.prompt,'Reviewer'),commit:done.commit,verdict:'pass',simplicity:{reuse:'existing API',dependencies:'none',complexity:'direct'},coverage:'api',findings:[]}))",
      "answer(call('audit','--review',file).state)",
    ].join('\n'),
  )
  assert.equal(r.call('run', 'native workflow', '--agent', 'codex', '-f', 'demo').turns >= 1, true)
  const turns = await until(
    () => state(r).leader.attempts,
    'the leader to gate the audited commit',
    (attempts: Attempt[]) => attempts.length === 2 && attempts[1].state === 'passed',
  )
  assert.deepEqual(
    turns.map((attempt: Attempt) => attempt.answer),
    ['running', 'pass'],
  )
})

test('leader continues a quota-stopped agy draft with pinned DeepSeek via Pi, then audits', async (t) => {
  const r = repo(t)
  const plan = r.file({
    name: 'demo',
    base: r.base,
    branch: 'integration',
    checks: {
      unit: ['node', '-e', "if(require('fs').readFileSync('api','utf8')!=='partial complete')process.exit(1)"],
    },
    tasks: [
      {
        id: 'api',
        paths: ['api'],
        goal: 'implement API',
        agent: { tool: 'agy', model: 'Gemini High', transport: 'cli' },
      },
    ],
    reviewer: { tool: 'codex' },
    alternates: [{ tool: 'pi', provider: 'deepseek', model: 'chat' }],
  })
  r.stub(
    'agy',
    [
      "require('fs').writeFileSync('api','partial')",
      "console.log(JSON.stringify({event:'result',result:{status:'ERROR',error:'Model quota exhausted',conversation_id:'22345678-1234-1234-1234-123456789abc'}}))",
      'process.exit(1)',
    ].join('\n'),
  )
  r.stub(
    'pi',
    [
      "const fs=require('fs'),a=process.argv",
      "if(a.includes('--session')||fs.readFileSync('api','utf8')!=='partial'||!a.at(-1).includes('continue API'))process.exit(2)",
      "fs.appendFileSync('api',' complete')",
      "console.log(JSON.stringify({type:'session',id:a[a.indexOf('--session-id')+1]}))",
      "console.log(JSON.stringify({type:'message_end',message:{role:'assistant',provider:'deepseek',model:'chat',stopReason:'stop'}}))",
    ].join('\n'),
  )
  r.stub(
    'codex',
    [
      "const fs=require('fs'),cp=require('child_process'),emit=x=>console.log(JSON.stringify(x))",
      'const call=(...a)=>JSON.parse(cp.execFileSync(process.execPath,[' + JSON.stringify(cli) + ",...a,'--json']))",
      "if(process.env.FLEET_ROLE==='review'){",
      "emit({type:'thread.started',thread_id:'32345678-1234-1234-1234-123456789abc'})",
      "const commit=cp.execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim()",
      "emit({type:'item.completed',item:{type:'agent_message',text:JSON.stringify({commit,coverage:'api',findings:[],verdict:'pass',simplicity:{reuse:'draft',dependencies:'none',complexity:'direct'}})}})",
      '}else{',
      "emit({type:'thread.started',thread_id:'" + sid + "'})",
      "const [m]=JSON.parse(process.argv.at(-1).split('Incoming events: ')[1])",
      "if(m.kind==='objective'){call('init'," + JSON.stringify(plan) + ");call('claim','api');call('dispatch','api')}",
      "else if(m.failure==='quota_exhausted'){call('handoff','api','--agent','pi','--provider','deepseek','--model','chat','--summary','continue API');call('dispatch','api')}",
      "else if(m.kind==='worker_done'&&m.phase==='passed'){",
      "const work=call('status','api').tasks[0].worktree",
      "cp.execFileSync('git',['commit','-am','done'],{cwd:work})",
      "const task=call('finish','api');cp.execFileSync('git',['merge','--ff-only',task.branch]);call('audit')",
      "}else if(m.kind==='audit_done'&&m.outcome==='succeeded'){call('gate')",
      '}else process.exit(8)',
      "call('ack',m.id)}",
      "emit({type:'turn.completed'})",
    ].join('\n'),
  )
  r.call('run', 'complete API', '-f', 'demo', '--vendors', 'openai,google,deepseek')
  await until(() => {
    const s = state(r)
    return (s.gated && s.leader.state === 'idle') || s.leader.state === 'blocked'
  })
  const s = state(r),
    task = s.tasks[0]
  assert.equal(s.leader.state, 'idle', s.leader.error)
  assert.equal(s.leader.attempts.length, 4)
  assert.equal(task.transfer.reason, 'quota_exhausted')
  assert.equal(fs.readFileSync(path.join(task.retained[0], 'api'), 'utf8'), 'partial')
  assert.equal(fs.readFileSync(path.join(r.cwd, 'api'), 'utf8'), 'partial complete')
  assert.deepEqual(
    task.attempts.map((x: Attempt) => x.agent?.vendor),
    ['google', 'deepseek'],
  )
  assert.equal(r.call('status').progress.nextAction, 'ready')
})

test('registry picks an eligible agy leader and reuses its confirmed model', (t) => {
  const r = repo(t)
  mock(
    r,
    'agy',
    "if(!process.argv.includes('Gemini High'))process.exit(7);emit({event:'result',result:{conversation_id:sid,status:'SUCCESS',response:'ok'}})",
  )
  r.fail('run', 'first', '--vendors', 'google', '--effort', 'high', '--transport', 'cli')
  r.stub(
    'agy',
    "if(process.argv[2]==='models'){console.log('Gemini High');process.exit(0)};if(!process.argv.includes('Gemini High'))process.exit(5);console.log(JSON.stringify({event:'result',result:{conversation_id:'" +
      sid +
      "',status:'SUCCESS',response:'ok'}}))",
  )
  r.call('run', 'first', '--vendors', 'google', '--effort', 'high', '--transport', 'cli', '-f', 'demo')
  assert.equal(state(r).leader.agent.tool, 'agy')
  r.call('run', 'second', '--effort', 'high', '--transport', 'cli', '-f', 'next')
  assert.equal(state(r, 'next').leader.agent.model, 'Gemini High')
})

test('explicit leader transfer keeps work and starts a new vendor session after quota', (t) => {
  const r = repo(t)
  mock(
    r,
    'codex',
    "emit({type:'thread.started',thread_id:sid});emit({type:'turn.completed',usage:{total_tokens:80}});emit({type:'turn.failed',error:{code:'quota_exhausted'}})",
  )
  mock(r, 'gemini', 'process.exit(7)')
  mock(
    r,
    'claude',
    [
      "if(events()[0].goal!=='finish api'||prompt.includes('PRIVATE_SESSION')||process.argv.includes('--resume'))process.exit(7)",
      "if(call('status','api').tasks[0].state!=='host_change_required')process.exit(8)",
      "emit({type:'result',session_id:process.argv[process.argv.indexOf('--session-id')+1],is_error:false,result:'continued',usage:{total_tokens:20}})",
    ].join('\n'),
  )
  r.fail('run', 'finish api', '--agent', 'codex', '-f', 'demo', '--vendors', 'openai,anthropic')
  r.init({ reviewer: { tool: 'claude' } })
  const { worktree } = r.call('claim', 'api')
  fs.writeFileSync(path.join(worktree, 'api'), 'draft')
  const args = ['handoff', 'leader', '--agent', 'claude']
  r.fail('handoff', 'leader', '--agent', 'gemini')
  r.fail(...args, '--attempt', 'old')
  r.fail('resume', 'leader')
  fs.unlinkSync(path.join(r.bin, 'codex'))
  const result = r.call(...args, '--session', sid)
  assert.equal(result.answer, 'continued')
  const leader = r.call('status', 'leader').tasks[0]
  assert.deepEqual(leader.tokensByVendor, { openai: 80, anthropic: 20 })
  assert.equal(leader.reportedTokens, 100)
  assert.match(r.fail('bind', 'api', '--brief', 'old', '--session', 'wrong').message, /original host/)
  const s = state(r)
  assert.equal(s.leader.attempts.length, 2)
  assert.notEqual(s.leader.attempts[1].session, sid)
  assert.equal(s.leader.attempts[0].session, sid)
  assert.equal(s.tasks[0].worktree, worktree)
  assert.equal(fs.readFileSync(path.join(worktree, 'api'), 'utf8'), 'draft')
  assert.equal(r.call('status', 'api').tasks[0].remaining, 3)
  r.fail(...args)
})

test('leader handoff preserves Run-level --publish while clearing single-audit pr allow grants', (t) => {
  const r = repo(t)
  mock(
    r,
    'codex',
    "emit({type:'thread.started',thread_id:sid});emit({type:'turn.failed',error:{code:'quota_exhausted'}})",
  )
  mock(
    r,
    'claude',
    "emit({type:'result',session_id:process.argv[process.argv.indexOf('--session-id')+1],is_error:false,result:'handed off'})",
  )
  r.fail('run', 'finish api', '--agent', 'codex', '-f', 'demo', '--vendors', 'openai,anthropic', '--publish', 'ready')
  const before = r.history()
  before.publication = { repo: 'o/r', branch: 'integration', base: 'main', head: r.base, draft: false, audit: 'a1' }
  r.replaceState(before)
  assert.equal(r.call('handoff', 'leader', '--agent', 'claude').answer, 'handed off')
  const after = state(r)
  assert.equal(after.autoPublish, 'ready')
  assert.equal(after.publication, undefined)
})

test('login expiry cannot be overridden by a leader transfer', (t) => {
  const r = repo(t)
  mock(r, 'claude', 'process.exit(7)')
  mock(
    r,
    'codex',
    "emit({type:'thread.started',thread_id:sid});emit({type:'turn.failed',error:{code:'login_expired'}})",
  )
  r.fail('run', 'goal', '-f', 'demo', '--agent', 'codex')
  assert.match(r.fail('handoff', 'leader', '--agent', 'claude', '--reason', 'override').message, /Sign in/)
  assert.equal(state(r).leader.attempts.length, 1)
})

test('model hints precede history and ambiguous routes never launch', (t) => {
  const r = repo(t)
  mock(r, 'codex', "emit({type:'thread.started',thread_id:sid})")
  mock(r, 'gemini', 'process.exit(7)')
  mock(r, 'agy', "emit({event:'result',result:{conversation_id:sid,status:'SUCCESS',response:'ok'}})")
  r.call('run', 'initial', '-f', 'first')
  r.call('run', 'scoped', '--model', 'Gemini Neon High', '--vendors', 'google', '--transport', 'cli', '-f', 'demo')
  assert.equal(state(r).leader.agent.tool, 'agy')
  r.call('run', 'unscoped', '--model', 'Gemini Neon High', '--transport', 'cli', '-f', 'next')
  assert.equal(state(r, 'next').leader.agent.tool, 'agy')
  for (const model of ['custom-model', 'gemini-2.5-pro'])
    assert.match(r.fail('run', 'ambiguous', '--model', model).message, /--agent/)
  assert.equal(r.call('list').length, 3)
})

test('most recent access failure demotes a previously successful leader', (t) => {
  const r = repo(t)
  mock(r, 'codex', "emit({type:'thread.started',thread_id:sid})")
  r.call('run', 'ok', '-f', 'first')
  mock(r, 'codex', "emit({type:'turn.failed',error:{code:'quota_exhausted'}})")
  r.fail('run', 'quota', '-f', 'second')
  mock(
    r,
    'claude',
    "emit({type:'result',session_id:process.argv[process.argv.indexOf('--session-id')+1],is_error:false,result:'ok'})",
  )
  r.call('run', 'choose', '-f', 'demo')
  assert.equal(state(r).leader.agent.tool, 'claude')
})

test('first login rejection retries the unchanged objective once without a phantom session', (t) => {
  const r = repo(t)
  r.stub('codex', "console.log(JSON.stringify({type:'turn.failed',error:{code:'login_expired'}}))")
  r.fail('run', 'original objective', '-f', 'demo')
  const attempt = state(r).leader.attempts[0].id
  const objective = r.history().mail[0]
  r.call('wake')
  mock(
    r,
    'codex',
    `if(process.argv.includes('resume')||events()[0].id!=='${objective.id}'||events()[0].body!=='original objective')process.exit(2);emit({type:'thread.started',thread_id:sid})`,
  )
  r.call('resume', 'leader', '--attempt', attempt)
  r.fail('resume', 'leader', '--attempt', attempt)
  assert.equal(state(r).leader.attempts.length, 2)
})

for (const activity of ['edit', 'output'])
  test('first login rejection refuses replay after ' + activity, (t) => {
    const r = repo(t)
    r.stub(
      'codex',
      (activity === 'edit' ? "require('fs').writeFileSync('draft','work');" : "console.log('unrecognized output');") +
        "console.log(JSON.stringify({type:'turn.failed',error:{code:'login_expired'}}))",
    )
    r.fail('run', 'goal', '-f', 'demo')
    r.fail('resume', 'leader')
    assert.equal(state(r).leader.attempts.length, 1)
  })

for (const failure of ['login_expired', 'quota_exhausted', 'stop'])
  test('crash recovery preserves pause for ' + failure, (t) => {
    const r = repo(t)
    mock(r, 'codex', "emit({type:'thread.started',thread_id:sid})")
    r.call('run', 'goal', '-f', 'demo')
    const s = state(r),
      run = s.leader.attempts[0]
    s.leader.state = 'running'
    Object.assign(run, { state: 'running', owner: 99999999, pid: 99999999 })
    if (failure === 'stop') fs.writeFileSync(run.log + '.stop', '')
    else fs.appendFileSync(run.log, JSON.stringify({ type: 'turn.failed', error: { code: failure } }) + '\n')
    r.replaceState(s)
    const result = r.call('recover', 'leader')
    assert.equal(result.state, 'blocked')
    assert.match(
      result.next,
      failure === 'login_expired'
        ? /Sign in/
        : failure === 'quota_exhausted'
          ? /fleet handoff leader/
          : /fleet resume leader/,
    )
    assert.deepEqual(
      state(r).leader.attempts.map((x: Attempt) => x.id),
      [run.id],
    )
    r.fail('send', 'leader', '--message', 'follow up')
    r.call('wake')
    assert.equal(state(r).leader.attempts.length, 1)
  })

test('cross-host native work requires explicit reassignment and a fresh brief', (t) => {
  const r = repo(t)
  mock(
    r,
    'codex',
    "emit({type:'thread.started',thread_id:sid});emit({type:'turn.failed',error:{code:'quota_exhausted'}})",
  )
  mock(
    r,
    'claude',
    "emit({type:'result',session_id:process.argv[process.argv.indexOf('--session-id')+1],is_error:false,result:'ok'})",
  )
  r.fail('run', 'goal', '-f', 'demo', '--agent', 'codex')
  r.init({ singleVendorReason: 'native host' })
  const old = r.call('claim', 'api')
  r.call('handoff', 'leader', '--agent', 'claude')
  r.fail('bind', 'api', '--brief', old.brief.id, '--session', 'other')
  r.fail('brief', 'review')
  const target = ['--agent', 'native', '--provider', 'anthropic', '--summary', 'authorize new host']
  r.call('handoff', 'api', ...target)
  r.fail('bind', 'api', '--brief', old.brief.id, '--session', 'other')
  const fresh = r.call('brief', 'api')
  assert.notEqual(fresh.id, old.brief.id)
  const receipt = r.call('bind', 'api', '--brief', fresh.id, '--session', 'other')
  assert.equal(receipt.agent.vendor, 'anthropic')
  assert.equal(state(r).tasks[0].worktree, old.worktree)
  r.call('handoff', 'review', ...target)
  assert.ok(r.call('brief', 'review').id)
})

test('recover keeps a managed fleet quiet until an explicit resume publishes completion', async (t) => {
  const r = repo(t)
  mock(
    r,
    'codex',
    [
      "emit({type:'thread.started',thread_id:sid})",
      "fs.appendFileSync(process.env.HOME+'/calls',role+' ')",
      "if(role==='Worker'){",
      "  if(!process.argv.includes('resume') || !process.argv.includes(sid)) process.exit(4)",
      "  fs.appendFileSync('api',' done')",
      '}',
    ].join('\n'),
  )
  r.call('run', 'implement api', '-f', 'demo')
  r.init({ tasks: [{ id: 'api', goal: 'build', paths: ['api'], agent: { tool: 'codex' } }] })
  const { worktree } = r.call('claim', 'api')
  const s = state(r),
    worker = s.tasks[0],
    log = path.join(r.tmp, 'worker.log')
  fs.writeFileSync(
    log,
    JSON.stringify({ type: 'thread.started', thread_id: sid }) +
      '\n' +
      JSON.stringify({ type: 'turn.completed', usage: { total_tokens: 42 } }),
  )
  fs.writeFileSync(path.join(worktree, 'api'), 'draft')
  worker.state = 'running'
  worker.attempts.push({ id: 'lost', state: 'running', agent: worker.agent, log, owner: 99999999, pid: 99999999 })
  r.replaceState(s)
  assert.match(r.fail('resume', 'api').message, /fleet recover api/)
  r.fail('recover', 'api', '--attempt', 'wrong')
  const result = r.call('recover', 'api', '--attempt', 'lost')
  assert.match(result.next, /fleet resume api --attempt lost/)
  assert.equal(result.session, sid)
  assert.equal(r.call('wake').turns, 1)
  const after = state(r)
  assert.deepEqual(after.mail, s.mail)
  assert.deepEqual(after.leader, s.leader)
  assert.equal(after.tasks[0].attempts.length, 1)
  assert.equal(after.tasks[0].attempts[0].tokens, 42)
  assert.equal(fs.readFileSync(path.join(r.tmp, 'calls'), 'utf8'), 'Leader ')
  assert.equal(r.call('resume', 'api', '--attempt', 'lost').evidence, 'confirmed')
  // One turn for the result and one for the reminder that nobody finished it.
  await until(() => state(r).leader.attempts.length === 3 && state(r).leader.state === 'idle')
  assert.equal(fs.readFileSync(path.join(r.tmp, 'calls'), 'utf8'), 'Leader Worker Leader Leader ')
  assert.equal(fs.readFileSync(path.join(worktree, 'api'), 'utf8'), 'draft done')
  assert.equal(state(r).mail.filter((m: Message) => m.kind === 'worker_done').length, 1)
})

test('a leader hears of a worker whose host died, with no dashboard open', async (t) => {
  const r = repo(t)
  mock(r, 'claude', 'setTimeout(()=>{},20000)')
  mock(r, 'codex', "emit({type:'thread.started',thread_id:sid});answer(events()[0].body)")
  r.call('run', 'implement api', '-f', 'demo')
  r.init({
    reviewer: { tool: 'codex' },
    tasks: [{ id: 'api', goal: 'build', paths: ['api'], agent: { tool: 'claude' } }],
  })
  r.call('dispatch', 'api')
  const attempt = await until(
    () => state(r).tasks[0].attempts.at(-1),
    'the worker to start',
    (last: Attempt | undefined) => last?.pid,
  )
  for (const pid of [attempt!.owner!, -attempt!.pid!]) process.kill(pid, 'SIGKILL')
  const { attempts } = await until(
    () => state(r).leader,
    'the leader to be woken',
    (leader) => leader.attempts.length === 2 && leader.state === 'idle',
  )
  assert.match(attempts[1].answer, /exited without reporting. Run fleet recover api/)
  assert.equal(state(r).tasks[0].attempts.length, 1)
})

test('an outage pauses the leader and the same session continues, a few times at most', async (t) => {
  const r = repo(t)
  mock(
    r,
    'codex',
    [
      "emit({type:'thread.started',thread_id:sid})",
      "if(!process.argv.includes('resume')){emit({type:'turn.failed',error:{message:'unexpected status 503 Service Unavailable'}});process.exit(1)}",
      'answer(events().map(e=>e.kind).join())',
    ].join('\n'),
  )
  assert.equal(r.call('run', 'implement api', '-f', 'demo').answer, 'resume')
  const s = state(r)
  assert.deepEqual(
    s.leader.attempts.map((attempt: Attempt) => [attempt.state, attempt.failure, attempt.session]),
    [
      ['failed', 'unavailable', sid],
      ['passed', undefined, sid],
    ],
  )
  assert.equal(s.leader.error, undefined)
  // The same rule for both transports: each try waits longer, and a person decides after the last.
  s.leader.attempts = []
  s.mail = []
  const seconds = [10, 60, 300].map((expected) => {
    const attempt: Attempt = { id: 'try-' + expected, state: 'running', session: sid, requested: sid, resuming: true }
    beginLeaderTurn(s, attempt, waiting(s), 'rules')
    finishLeaderTurn(s, { ...attempt, state: 'failed', evidence: 'confirmed', failure: 'unavailable', error: '503' })
    assert.equal(s.leader.state, 'idle')
    assert.deepEqual(waiting(s), [])
    const held = s.mail.at(-1)
    assert.ok(resting(s) > (expected - 5) * 1000 && resting(s) <= expected * 1000)
    // Whatever else starts a turn takes the held event along, so it cannot start another later.
    const asked = post(s, 'user', 'leader', 'any news?')
    assert.deepEqual(waiting(s), [held, asked])
    return expected
  })
  assert.equal(seconds.length, 3)
  const last: Attempt = { id: 'last', state: 'running', session: sid, requested: sid, resuming: true }
  beginLeaderTurn(s, last, waiting(s), 'rules')
  finishLeaderTurn(s, { ...last, state: 'failed', evidence: 'confirmed', failure: 'unavailable', error: '503' })
  assert.equal(managedLeader(s).state, 'blocked')
  assert.equal(resting(s), 0)
})

test('a background leader whose process died continues its session', async (t) => {
  const r = repo(t)
  mock(
    r,
    'codex',
    [
      "emit({type:'thread.started',thread_id:sid})",
      "if(events().some(e=>e.body==='hang'))setTimeout(()=>{},20000)",
      'else{answer(events().map(e=>e.kind).join())',
    ].join('\n') + '\n',
  )
  fs.appendFileSync(path.join(r.bin, 'codex'), '\n}')
  r.call('run', 'implement api', '-f', 'demo')
  r.call('send', 'leader', '--message', 'hang')
  const lost = await until(
    () => state(r).leader.attempts[1],
    'the second turn to start',
    (attempt: Attempt | undefined) => attempt?.pid,
  )
  for (const pid of [lost!.owner!, -lost!.pid!]) process.kill(pid, 'SIGKILL')
  const { attempts } = await until(
    () => state(r).leader,
    'the leader to continue',
    (leader) => leader.attempts.length === 3 && leader.state === 'idle',
  )
  assert.equal(attempts[1].state, 'interrupted')
  assert.deepEqual([attempts[2].answer, attempts[2].evidence], ['resume', 'confirmed'])
})

test('a leader hears of an audit whose host died and may audit again after recovery', async (t) => {
  const r = repo(t)
  mock(r, 'codex', "emit({type:'thread.started',thread_id:sid});answer(events()[0].body)")
  r.call('run', 'implement api', '-f', 'demo')
  r.init({ checks: { unit: ['sleep', '20'] } })
  const head = r.develop()
  const file = r.review(head)
  spawn(process.execPath, [cli, 'audit', '--review', file], { cwd: r.cwd, env: r.env })
  const audit = await until(
    () => state(r).audits.at(-1),
    'the audit to run its check',
    (last) => last?.pid,
  )
  for (const pid of [audit.owner, -audit.pid]) process.kill(pid, 'SIGKILL')
  const { attempts } = await until(
    () => state(r).leader,
    'the leader to be woken',
    (leader) => leader.attempts.length === 2 && leader.state === 'idle',
  )
  assert.match(attempts[1].answer, /audit stopped without a result. Run fleet recover review/)
  const status = r.call('status')
  assert.equal(status.progress.nextAction, 'inspect_required')
  assert.match(status.tasks.at(-1).attention, /fleet recover review/)
  r.call('recover', 'review')
  assert.equal(r.call('status').progress.nextAction, 'repair_required')
})

test('manual worker stop leaves no immediate or deferred leader wake', async (t) => {
  const r = repo(t)
  mock(
    r,
    'codex',
    `emit({type:'thread.started',thread_id:sid})
    if(role==='Worker'){ fs.writeFileSync('api','draft'); setTimeout(()=>{},30000) }`,
  )
  r.call('run', 'implement api', '-f', 'demo')
  r.init({ tasks: [{ id: 'api', goal: 'build', paths: ['api'], agent: { tool: 'codex' } }] })
  const { worktree } = r.call('claim', 'api')
  const child = spawn(process.execPath, [cli, 'dispatch', 'api', '--wait'], { cwd: r.cwd, env: r.env })
  const done = new Promise((resolve) => child.once('exit', resolve))
  await until(() => fs.existsSync(path.join(worktree, 'api')))
  r.call('stop', 'api', '--session', sid)
  assert.equal(await done, 1)
  assert.equal(r.call('wake').turns, 1)
  assert.equal(state(r).tasks[0].state, 'interrupted')
  assert.equal(
    state(r).mail.some((m: Message) => m.kind === 'worker_done'),
    false,
  )
})

test('restored CLI resumes only the pending wake on the confirmed leader session', async (t) => {
  const r = repo(t)
  mock(r, 'codex', "emit({type:'thread.started',thread_id:sid})")
  r.call('run', 'goal', '-f', 'demo')
  fs.unlinkSync(path.join(r.bin, 'codex'))
  const event = r.call('send', 'leader', '--message', 'follow up')
  await until(() => state(r).leader.state === 'blocked')
  assert.equal(r.call('status', 'leader').tasks[0].resumable, true)
  mock(
    r,
    'codex',
    `if(!process.argv.includes(sid)||events().length!==1||events()[0].id!=='${event.id}')process.exit(2)
    emit({type:'thread.started',thread_id:sid})`,
  )
  assert.equal(r.call('wake').turns, 1)
  r.fail('resume', 'leader', '--attempt', 'stale')
  assert.equal(r.call('resume', 'leader', '--session', sid).turns, 2)
  assert.equal(r.call('wake').turns, 2)
  r.fail('resume', 'leader')
})

test('handoff login rejection permits one manual retry of the same unchanged batch', (t) => {
  const r = repo(t)
  mock(
    r,
    'codex',
    "emit({type:'thread.started',thread_id:sid});emit({type:'turn.failed',error:{code:'quota_exhausted'}})",
  )
  r.stub('gemini', "console.log(JSON.stringify({type:'result',status:'error',error:{code:'login_expired'}}))")
  r.fail('run', 'goal', '-f', 'demo', '--agent', 'codex')
  r.fail('handoff', 'leader', '--agent', 'gemini', '--summary', 'keep draft')
  const rejected = state(r).leader.attempts[1]
  assert.equal(rejected.authRejected, true)
  assert.equal(r.call('wake').turns, 2)
  fs.writeFileSync(path.join(r.cwd, 'change'), 'edit')
  r.fail('resume', 'leader')
  fs.unlinkSync(path.join(r.cwd, 'change'))
  mock(
    r,
    'gemini',
    `if(process.argv.includes('--resume')||events()[0].summary!=='keep draft'||events()[0].id!=='${rejected.handoff}')process.exit(2)
    emit({type:'init',session_id:'22345678-1234-1234-1234-123456789abc'})
    emit({type:'result',status:'success'})`,
  )
  assert.equal(r.call('resume', 'leader', '--attempt', rejected.id).turns, 3)
  assert.equal(state(r).leader.agent.tool, 'gemini')
  assert.equal(state(r).leader.attempts[2].resuming, false)
  r.fail('resume', 'leader')
})

test('a resumed leader session gets a short brief and a new session gets the full one', async (t) => {
  const r = repo(t)
  mock(
    r,
    'codex',
    ["emit({type:'thread.started',thread_id:sid})", "answer((shortBrief?'short ':'full ')+prompt.length)"].join('\n'),
  )
  const first = r.call('run', 'do work', '-f', 'demo')
  r.call('send', 'leader', '--message', 'Next step')
  // The send wakes the leader in the background, so wait for that turn instead of starting one.
  const second = (await until(() => {
    const l = state(r).leader
    return l.attempts.length === 2 && l.attempts[1].state === 'passed' && l.attempts[1]
  })) as { answer: string }
  const [a, b] = [first.answer, second.answer].map((x) => x.split(' '))
  assert.equal(a[0], 'full')
  assert.equal(b[0], 'short')
  assert.ok(Number(b[1]) < Number(a[1]) / 2, b[1] + ' vs ' + a[1])
  const attempts = state(r).leader.attempts
  assert.equal(attempts[0].briefed, true)
  assert.equal(attempts[1].briefed, undefined)
  // An agent compacts a long session. Ten turns after the last full brief the rules go out again.
  // The process that ran the last turn may still be writing. Take the same lock, or this change can be lost.
  edit(path.join(r.cwd, '.git/fleet-node/demo'), (s) => {
    for (let i = 0; i < 9; i++)
      s.leader!.attempts.push({ ...s.leader!.attempts[1], id: 'filler-' + i, progressed: true })
  })
  r.call('send', 'leader', '--message', 'Later step')
  const later = (await until(() => {
    const l = state(r).leader
    return l.attempts.length === 12 && l.attempts[11].state === 'passed' && l.attempts[11]
  })) as { answer: string; briefed?: boolean }
  assert.equal(later.answer.split(' ')[0], 'full')
  assert.equal(later.briefed, true)
})

test('a leader turn that moves the work clears the idle count', async (t) => {
  const r = repo(t)
  const plan = r.file({
    name: 'demo',
    branch: 'integration',
    base: r.base,
    checks: { unit: ['node', '--version'] },
    tasks: [{ id: 'api', agent: { tool: 'native', provider: 'anthropic' }, goal: 'build', paths: ['api'] }],
    reviewer: { tool: 'native', provider: 'anthropic' },
  })
  mock(
    r,
    'claude',
    [
      "if(events().some(e=>e.body==='plan now'))call('init'," + JSON.stringify(plan) + ')',
      "emit({type:'result',session_id:process.argv[process.argv.indexOf(process.argv.includes('--resume')?'--resume':'--session-id')+1],is_error:false,result:'ack'})",
    ].join('\n'),
  )
  r.call('run', 'start', '--agent', 'claude', '-f', 'demo')
  const idle = async (i: number) => {
    report(r, 'report ' + i)
    await until(() => state(r).leader.attempts.length === i && state(r).leader.state !== 'running')
  }
  for (let i = 2; i <= 8; i++) await idle(i)
  assert.equal(r.call('-f', 'demo', 'status', 'leader').tasks[0].remaining, 1)
  r.call('-f', 'demo', 'send', 'leader', '--message', 'plan now')
  // The plan leaves a ready task, so a reminder takes the first turn of the new count.
  await until(() => state(r).leader.attempts.length === 10 && state(r).leader.state !== 'running')
  const l = state(r).leader
  assert.equal(l.attempts[8].progressed, true)
  assert.equal(l.state, 'idle')
  assert.equal(r.call('-f', 'demo', 'status', 'leader').tasks[0].remaining, 7)
  await idle(11)
  assert.equal(state(r).leader.state, 'idle')
  assert.equal(r.call('-f', 'demo', 'status', 'leader').tasks[0].remaining, 6)
})

test('the leader hears of checks that died, and once more if it ignores them, without anyone running a command', async (t) => {
  const r = repo(t)
  const plan = r.file({
    name: 'demo',
    branch: 'integration',
    base: r.base,
    checks: { unit: ['node', '--version'] },
    tasks: [{ id: 'api', agent: { tool: 'native', provider: 'anthropic' }, goal: 'build', paths: ['api'] }],
    reviewer: { tool: 'native', provider: 'anthropic' },
  })
  mock(
    r,
    'claude',
    [
      "if(events().some(e=>e.kind==='objective'))call('init'," + JSON.stringify(plan) + ')',
      "fs.appendFileSync('seen',events().map(e=>e.kind+':'+e.from).join()+'\\n')",
      "emit({type:'result',session_id:process.argv[process.argv.indexOf(process.argv.includes('--resume')?'--resume':'--session-id')+1],is_error:false,result:'ack'})",
    ].join('\n'),
  )
  r.call('run', 'start', '--agent', 'claude', '-f', 'demo')
  const dir = path.join(r.cwd, '.git/fleet-node/demo')
  edit(dir, (s) => {
    s.tasks[0].checking = {
      id: 'lost',
      commit: s.base,
      owner: 99999999,
      startedAt: new Date().toISOString(),
      checks: [],
    }
  })
  r.call('-f', 'demo', 'wake')
  await until(() => state(r).leader.attempts.length === 4 && state(r).leader.state !== 'running')
  r.call('-f', 'demo', 'wake')
  assert.equal(state(r).leader.attempts.length, 4)
  assert.deepEqual(fs.readFileSync(path.join(r.cwd, 'seen'), 'utf8').trim().split('\n'), [
    'objective:user',
    'next_step:user',
    'stalled:api',
    'stalled:api',
  ])
})

test("leader worker instructions and a person's message both clear the idle count", async (t) => {
  const r = repo(t)
  const plan = r.file({
    name: 'demo',
    branch: 'integration',
    base: r.base,
    checks: { unit: ['node', '--version'] },
    tasks: [{ id: 'api', agent: { tool: 'native', provider: 'anthropic' }, goal: 'build', paths: ['api'] }],
    reviewer: { tool: 'native', provider: 'anthropic' },
  })
  mock(
    r,
    'claude',
    [
      'for (const e of events()) {',
      "  if(e.kind==='objective') call('init'," + JSON.stringify(plan) + ')',
      "  if(e.kind==='message'&&e.body==='chat only') call('-f','demo','send','user','--message','still thinking')",
      "  if(e.kind==='message'&&e.body==='guide worker') call('-f','demo','send','api','--message','check edge cases')",
      '}',
      "emit({type:'result',session_id:process.argv[process.argv.indexOf(process.argv.includes('--resume')?'--resume':'--session-id')+1],is_error:false,result:'ack'})",
    ].join('\n'),
  )
  r.call('run', 'start', '--agent', 'claude', '-f', 'demo')
  const turn = async (i: number, text: string) => {
    r.call('-f', 'demo', 'send', 'leader', '--message', text)
    await until(() => state(r).leader.attempts.length === i && state(r).leader.state !== 'running')
  }
  // Turn two is the reminder that the plan leaves a ready task. The same state never brings another.
  report(r, 'report')
  await until(() => state(r).leader.attempts.length === 3 && state(r).leader.state !== 'running')
  assert.equal(r.call('-f', 'demo', 'status', 'leader').tasks[0].remaining, 6)
  await turn(4, 'chat only')
  assert.deepEqual([state(r).leader.attempts[3].progressed, state(r).leader.attempts[3].asked], [false, true])
  assert.equal(r.call('-f', 'demo', 'status', 'leader').tasks[0].remaining, 8)
  report(r, 'report again')
  await until(() => state(r).leader.attempts.length === 5 && state(r).leader.state !== 'running')
  assert.equal(r.call('-f', 'demo', 'status', 'leader').tasks[0].remaining, 7)
  await turn(6, 'guide worker')
  assert.equal(state(r).leader.attempts[5].progressed, true)
  assert.equal(r.call('-f', 'demo', 'status', 'leader').tasks[0].remaining, 8)
})

const completed =
  "console.log(JSON.stringify({type:'thread.started',thread_id:'" +
  sid +
  "'}));console.log(JSON.stringify({type:'turn.completed'}))"

test('interactive run starts in chat and a new objective drops publication permission', {
  skip: !typesKeys,
  timeout: 40000,
}, async (t) => {
  const r = repo(t)
  r.stub('codex', completed)
  const s = openScreen('node "' + cli + '" run one --agent codex -f demo --publish ready', 120, 24, {
    cwd: r.cwd,
    env: { ...r.env, TERM: 'xterm', NO_COLOR: '1' },
  })
  t.after(() => s.child.kill())
  await s.see('Ask Fleet anything')
  await until(() => state(r).leader.state === 'idle')
  s.type('/new second\r')
  await s.see('Agent permissions for new chats')
  assert.equal(r.call('list').length, 1)
  s.type('\r')
  await s.see('❯ second')
  const name = fs.readdirSync(path.join(r.cwd, '.git/fleet-node')).find((n) => n.startsWith('run-'))!
  // Leaving interrupts a turn, so let the new leader finish first.
  await until(() => state(r, name).leader.state === 'idle')
  s.type('/quit\r')
  assert.equal(await s.exited, 0)
  assert.equal(state(r).autoPublish, 'ready')
  assert.equal(state(r, name).permissions, 'ask')
  assert.equal(state(r, name).autoPublish, undefined)
})

test('leader attach reserves the session and drains pending mail on return', async (t) => {
  const r = repo(t)
  r.stub(
    'codex',
    "if(process.argv[2]==='resume'){require('fs').writeFileSync('entered','');" +
      waitForMail +
      '}else{' +
      completed +
      '}',
  )
  r.call('run', 'review repo', '--agent', 'codex', '-f', 'demo')
  const child = spawn(process.execPath, [cli, 'attach'], { cwd: r.cwd, env: r.env, stdio: 'ignore' })
  t.after(() => {
    if (child.exitCode === null) child.kill()
  })
  await until(() => fs.existsSync(path.join(r.cwd, 'entered')))
  assert.match(r.fail('attach').message, /already attached/)
  r.call('send', 'leader', '--message', 'next')
  r.call('wake')
  assert.equal(state(r).leader.attempts.length, 1)
  fs.writeFileSync(path.join(r.cwd, 'sent'), '')
  await until(() => state(r).leader.attempts.length === 2 && state(r).leader.state === 'idle')
  assert.equal(child.exitCode, 0)
  assert.equal(state(r).leader.attachment, undefined)
})

test('worker attach rejects stale routes and missing worktrees and flags interactive edits', (t) => {
  const r = repo(t)
  r.stub('codex', "require('fs').writeFileSync('api',process.argv[2]);" + completed)
  r.init({ tasks: [task('api', { tool: 'codex' })] })
  r.call('dispatch', 'api', '--wait')
  const worker = state(r).tasks[0]
  assert.equal(r.call('attach', 'api').cwd, worker.worktree)
  assert.equal(r.invoke('attach', 'api').status, 0)
  assert.equal(state(r).tasks[0].state, 'inspection_required')
  // A damaged task record must never fall back to the leader's checkout.
  const saved = state(r)
  delete saved.tasks[0].type
  r.replaceState(saved)
  assert.equal(r.call('attach', 'api').cwd, worker.worktree)
  saved.tasks[0].type = worker.type
  r.replaceState(saved)
  fs.renameSync(worker.worktree, worker.worktree + '-moved')
  assert.match(r.fail('attach', 'api').message, /worktree unavailable/)
  fs.renameSync(worker.worktree + '-moved', worker.worktree)
  r.call('handoff', 'api', '--agent', 'codex', '--summary', 'inspect changes')
  assert.match(r.fail('attach', 'api').message, /Assignment changed/)
})

test('leader-selected complex development requires an independent design review before dispatch', (t) => {
  const r = repo(t)
  r.stub('codex', completed)
  r.call('run', 'migrate API and UI', '-f', 'demo')
  const tasks = ['api', 'ui'].map((id) => task(id, { tool: 'codex' }))
  const plan = { tasks, reviewer: { tool: 'codex' }, complexity: 'complex' }
  assert.throws(() => r.init(plan), /one-line design/)
  assert.deepEqual(r.init({ ...plan, design: 'Migrate API and UI together' }).tasks, ['api', 'ui'])
  assert.match(r.fail('dispatch', 'api').message, /audit --design/)
  assert.match(r.fail('dispatch', 'ui', '--wait').message, /audit --design/)
  const peer = (session: string) =>
    r.stub(
      'codex',
      [
        "const fs=require('fs'), prompt=process.argv.at(-1)",
        "const input=JSON.parse(fs.readFileSync(fs.readdirSync('.').find(n=>n.startsWith('.review-'))))",
        "if(!prompt.includes('proposed design')||input.tasks.length!==2||input.design!=='Migrate API and UI together')process.exit(4)",
        'const emit=e=>console.log(JSON.stringify(e))',
        "emit({type:'thread.started',thread_id:'" + session + "'})",
        "emit({type:'item.completed',item:{type:'agent_message',text:JSON.stringify({commit:input.base,coverage:'design',verdict:'pass',findings:[],simplicity:{reuse:'existing',dependencies:'none',complexity:'direct'}})}})",
        "emit({type:'turn.completed'})",
      ].join('\n'),
    )
  peer(sid)
  assert.match(r.fail('audit', '--design').error, /Leader session/)
  peer('32345678-1234-1234-1234-123456789abc')
  assert.equal(r.call('audit', '--design').state, 'pass')
  assert.deepEqual(r.call('status').progress.ready, ['api', 'ui'])
  assert.equal(r.call('claim', 'api').state, 'claimed')
})

test('discussion can become delegated work in the same confirmed leader session', async (t) => {
  const r = repo(t)
  const plan = r.file({
    name: 'demo',
    base: r.base,
    branch: 'integration',
    complexity: 'standard',
    checks: { unit: ['true'] },
    tasks: [task('api', { tool: 'claude' })],
    reviewer: { tool: 'codex' },
  })
  mock(
    r,
    'claude',
    [
      "fs.writeFileSync('api','implemented')",
      "emit({type:'result',session_id:process.argv[process.argv.indexOf('--session-id')+1],is_error:false,result:'implemented'})",
    ].join('\n'),
  )
  mock(
    r,
    'codex',
    [
      "emit({type:'thread.started',thread_id:sid})",
      "if(events()[0].kind!=='worker_done'&&(!prompt.includes('discussion only')||!prompt.includes('explicit user requests to delegate')))process.exit(4)",
      "if(events()[0].kind==='objective')answer('proposal')",
      "else if(events()[0].body==='Start a team'){",
      "if(!process.argv.includes('resume')||!process.argv.includes(sid))process.exit(5)",
      "call('init'," + JSON.stringify(plan) + ");call('dispatch','api');answer('assigned')",
      "}else answer('worker reported')",
    ].join('\n'),
  )
  assert.equal(r.call('run', 'Discuss only', '-f', 'demo').answer, 'proposal')
  assert.equal(state(r).tasks.length, 0)
  r.call('send', 'leader', '--message', 'Start a team')
  await until(
    () =>
      state(r).tasks[0]?.state === 'passed' &&
      state(r).leader.attempts.length === 3 &&
      state(r).leader.state === 'idle',
  )
  const s = state(r)
  assert.equal(s.leader.attempts[1].session, sid)
  assert.equal(s.tasks[0].attempts.length, 1)
  // The team is the one the leader planned. Fleet adds no tester of its own.
  assert.deepEqual(
    s.tasks.map((t: { id: string }) => t.id),
    ['api'],
  )
})

test('a blank /new isolates leader and same-name worker sessions and clears the publication grant', {
  skip: !typesKeys,
  timeout: 30000,
}, async (t) => {
  const r = repo(t)
  r.stub(
    'claude',
    `
    const session_id=process.argv[process.argv.indexOf('--session-id')+1]
    const done=()=>console.log(JSON.stringify({type:'result',session_id,is_error:false,result:'finished'}))
    if (process.env.FLEET_ROLE==='leader') require('readline').createInterface({input:process.stdin}).on('line',done)
    else {require('fs').writeFileSync('api','managed');done()}
  `,
  )
  async function dispatch(name: string) {
    await until(() => state(r, name).leader.state === 'idle')
    const agent = { tool: 'claude' }
    r.init({ name, branch: undefined, tasks: [task('api', agent)], reviewer: agent })
    r.call('dispatch', 'api', '--wait', '-f', name)
    await until(() => state(r, name).leader.attempts.length === 2 && state(r, name).leader.state === 'idle')
  }
  const s = openScreen(
    'node "' + cli + '" run first --permissions auto --agent claude -f demo --publish ready',
    120,
    24,
    {
      cwd: r.cwd,
      env: { ...r.env, TERM: 'xterm', NO_COLOR: '1' },
    },
  )
  t.after(() => s.child.kill())
  await s.see('Ask Fleet anything')
  await dispatch('demo')
  s.type('/new\r')
  assert.doesNotMatch(await s.see('Ask a question'), /TEAM \(Tab switch/)
  assert.equal(r.call('list').length, 1)
  s.type('@leader another question\r')
  await s.see('❯ another question')
  const name = fs.readdirSync(path.join(r.cwd, '.git/fleet-node')).find((n) => n.startsWith('run-'))!
  await dispatch(name)
  const sessions = new Set<string>()
  for (const run of [state(r), state(r, name)]) {
    const [leader, followup] = run.leader.attempts
    assert.equal(followup.session, leader.session)
    for (const attempt of [leader, run.tasks[0].attempts[0]]) {
      assert.equal(attempt.state, 'passed')
      assert.ok(attempt.session && !attempt.resuming)
      sessions.add(attempt.session)
    }
  }
  assert.equal(sessions.size, 4)
  assert.equal(state(r, name).autoPublish, undefined)
  assert.equal(state(r).autoPublish, 'ready')
  s.type('/quit\r')
  assert.equal(await s.exited, 0)
})

test('the same native ID in different Runs has one writer until the first CLI exits', async (t) => {
  const r = repo(t)
  r.stub(
    'codex',
    `
    if(process.argv[2]==='resume') {
      require('fs').appendFileSync('writers','attached\\n')
      ${waitForMail}
    } else {${completed}}
  `,
  )
  for (const name of ['one', 'two']) r.call('run', 'work', '--agent', 'codex', '-f', name)
  const child = spawn(process.execPath, [cli, 'attach', '-f', 'one'], { cwd: r.cwd, env: r.env, stdio: 'ignore' })
  t.after(() => {
    if (child.exitCode === null) child.kill()
  })
  const writers = path.join(r.cwd, 'writers')
  await until(() => fs.existsSync(writers))
  assert.match(r.invoke('attach', '-f', 'two').stderr, /already controlled/)
  assert.equal(fs.readFileSync(writers, 'utf8'), 'attached\n')
  assert.equal(state(r, 'two').leader.attachment, undefined)
  fs.writeFileSync(path.join(r.cwd, 'sent'), '')
  await until(() => child.exitCode === 0)
  assert.equal(r.invoke('attach', '-f', 'two').status, 0)
  assert.equal(fs.readFileSync(writers, 'utf8'), 'attached\nattached\n')
})

test('external Claude owners and uncertain session lists block worker resume without spending an attempt', async (t) => {
  const r = repo(t)
  r.stub(
    'claude',
    `
    if (process.argv[2]==='agents') return console.log(process.env.SESSIONS)
    if (process.argv[2]==='--resume' && process.env.EXTERNAL) {
      require('fs').writeFileSync('external','ready')
      return setTimeout(()=>process.exit(),15000)
    }
    const resume=process.argv.includes('--resume')
    const session_id=process.argv[process.argv.indexOf(resume?'--resume':'--session-id')+1]
    console.log(JSON.stringify({type:'result',session_id,is_error:!resume,result:'work'}))
    if (resume) require('fs').writeFileSync('api','done')
    else process.exitCode=1
  `,
  )
  r.init({ tasks: [task('api', { tool: 'claude' })], reviewer: { tool: 'claude' } })
  r.fail('dispatch', 'api', '--wait')
  const original = state(r).tasks[0].attempts[0]
  fs.mkdirSync(path.join(r.tmp, '.claude', 'sessions'), { recursive: true })
  r.env.SESSIONS = JSON.stringify([{ sessionId: original.session, pid: process.pid, status: 'idle' }])
  assert.match(r.invoke('attach', 'api').stderr, /active outside Fleet/)
  assert.match(r.fail('resume', 'api').message, /active outside Fleet/)
  r.env.SESSIONS = 'unavailable'
  assert.match(r.fail('resume', 'api').message, /Cannot verify active/)
  assert.deepEqual(state(r).tasks[0].attempts, [original])
  r.env.SESSIONS = '[]'
  const child = spawn(path.join(r.bin, 'claude'), ['--resume', original.session], {
    cwd: r.cwd,
    env: { ...r.env, EXTERNAL: 'yes' },
    stdio: 'ignore',
  })
  t.after(() => {
    if (child.exitCode === null && !child.killed) child.kill()
  })
  await until(() => fs.existsSync(path.join(r.cwd, 'external')))
  assert.match(r.fail('resume', 'api').message, /active outside Fleet/)
  child.kill()
  await until(() => child.signalCode !== null)
  assert.equal(r.call('resume', 'api').session, original.session)
})

test('Pi external resume blocks a second writer, but an explicit fork does not', async (t) => {
  const r = repo(t)
  r.stub(
    'pi',
    `
    const fs=require('fs')
    if (process.env.EXTERNAL) {
      fs.writeFileSync(process.env.EXTERNAL,'ready')
      return setTimeout(()=>process.exit(),20000)
    }
    if (process.argv[2]==='--session') return
    const id=process.argv[process.argv.indexOf('--session-id')+1]
    console.log(JSON.stringify({type:'session',id}))
    console.log(JSON.stringify({type:'message_end',message:{role:'assistant',provider:'minimax',
      model:'test',stopReason:'stop',content:[{type:'text',text:'ready'}]}}))
  `,
  )
  r.call('run', 'draft', '-f', 'demo', '--agent', 'pi', '--provider', 'minimax', '--model', 'test')
  const id = state(r).leader.attempts[0].session
  for (const flag of ['--session', '--fork']) {
    const child = spawn(path.join(r.bin, 'pi'), [flag, id], {
      cwd: r.cwd,
      env: { ...r.env, EXTERNAL: flag },
      stdio: 'ignore',
    })
    try {
      await until(() => fs.existsSync(path.join(r.cwd, flag)))
      const result = r.invoke('attach')
      if (flag === '--session') assert.match(result.stderr, /active outside Fleet/)
      else assert.equal(result.status, 0, result.stderr)
    } finally {
      child.kill()
    }
    await until(() => child.signalCode !== null)
  }
})

test('losing the attach client preserves the lease through the terminal child’s final edit', async (t) => {
  const r = repo(t)
  r.stub(
    'codex',
    `
 const fs=require('fs')
 if(process.argv[2]==='resume'){
   fs.writeFileSync(process.env.HOME+'/entered','')
   const loop=setInterval(()=>{
    if(!fs.existsSync(process.env.HOME+'/release'))return
    fs.writeFileSync('api','late edit')
    clearInterval(loop)
   },50)
   setTimeout(()=>process.exit(1),30000).unref()
 }else{fs.writeFileSync('api','initial');${completed}}`,
  )
  r.init({ tasks: [task('api', { tool: 'codex' })] })
  r.call('dispatch', 'api', '--wait')
  const worker = () => state(r).tasks[0]
  const cwd = worker().worktree
  const child = spawn(process.execPath, [cli, 'attach', 'api'], { cwd: r.cwd, env: r.env, stdio: 'ignore' })
  t.after(() => child.kill())
  await until(() => fs.existsSync(path.join(r.tmp, 'entered')))
  child.kill('SIGKILL')
  await until(() => child.signalCode !== null)
  assert.match(r.fail('attach', 'api').message, /already attached/)
  assert.ok(worker().attachment)
  fs.writeFileSync(path.join(r.tmp, 'release'), '')
  await until(() => !worker().attachment)
  assert.equal(fs.readFileSync(path.join(cwd, 'api'), 'utf8'), 'late edit')
  assert.equal(worker().state, 'inspection_required')
})

test('A pending worker pane survives a lost launch response and releases only on its exact exit', async (t) => {
  const r = repo(t)
  const { reservePane, reconcilePane, openPane } = await import('../src/runtime/orchestration/panes.ts')
  const { paneOwners } = await import('../src/runtime/agent-session/owners.ts')
  const { claimSession } = await import('../src/runtime/agent-session/session.ts')
  const { nativeEpoch, callNative } = await import('../src/runtime/terminal/client.ts')
  const { read } = await import('../src/store/store.ts')
  r.stub(
    'codex',
    "if(process.argv[2]==='resume'){require('fs').writeFileSync('manual','edit');setTimeout(()=>process.exit(1),30000).unref();process.stdin.resume()}else{require('fs').writeFileSync('api','managed');" +
      completed +
      '}',
  )
  r.init({ tasks: [task('api', { tool: 'codex' })] })
  r.call('dispatch', 'api', '--wait')
  // Only this test should reconcile the lost launch. Retire the setup Runtime
  // before it can discover the reservation in its background sweep.
  const { callRuntime } = await import('../src/runtime/rpc/client.ts')
  const { endpoint } = await import('../src/runtime/rpc/endpoint.ts')
  const ws = workspace(r.cwd)
  const status = await callRuntime({ method: 'runtimeStatus', workspace: ws, args: {} })
  const { instance } = status.value as { instance: string }
  const retired = await callRuntime({ method: 'restartIdle', workspace: ws, args: { instance } })
  assert.equal((retired.value as { retiring: boolean }).retiring, true)
  await until(() => !fs.existsSync(endpoint().socket), 'setup Runtime exit')
  const dir = path.join(r.cwd, '.git/fleet-node/demo')
  const worker = () => read(dir).tasks[0]
  const attempt = worker().attempts.at(-1)!
  const target = { name: 'api', attempt: attempt.id, cwd: dir }
  const handle = {
    terminalId: crypto.randomUUID(),
    daemonEpoch: await nativeEpoch(),
    reservationId: crypto.randomUUID(),
  }
  const { owner, argv } = reservePane(target, r.env, handle)
  assert.equal(worker().attachment?.kind, 'pane')
  const { pane } = owner
  const conflict = () => claimSession(dir, 'api', worker().agent, attempt.session, { env: r.env })
  assert.throws(conflict, /already controlled/)
  await assert.rejects(reconcilePane(owner), /Missing native exit/)
  const launch = {
    cwd: pane.cwd,
    directory: pane.directory,
    argv,
    env: { HOME: r.tmp, PATH: r.env.PATH! },
    size: [80, 20, true] as [number, number, boolean],
  }
  const result = await callNative({ ...handle, op: 'launch', launch })
  assert.equal(result.status, 'running')
  await until(() => fs.existsSync(path.join(pane.cwd, 'manual')))
  const [pending] = paneOwners()
  assert.equal(pending.pane.child, undefined)
  const resumed = await openPane(target, r.env, [60, 12, true], handle.reservationId)
  assert.equal(resumed.pane.child?.pid, result.pid)
  const attachment = worker().attachment
  assert.ok(attachment?.kind === 'pane')
  assert.equal(attachment.child?.pid, result.pid)
  assert.throws(conflict, /already controlled/)
  await assert.rejects(openPane(target, r.env, [60, 12, true], crypto.randomUUID()), /changed/)
  const writer = await callNative({ ...handle, op: 'attach' })
  assert.equal(writer.status, 'attached')
  await callNative({
    ...handle,
    op: 'command',
    controllerId: writer.controllerId,
    generation: writer.generation,
    sequence: 0,
    command: { stop: true },
  })
  let exit = await callNative({ ...handle, op: 'lookup' })
  for (let i = 0; i < 100 && exit.status !== 'exited'; i++) {
    await new Promise((r) => setTimeout(r, 20))
    exit = await callNative({ ...handle, op: 'lookup' })
  }
  assert.equal(exit.status, 'exited')
  await assert.rejects(reconcilePane(resumed, { ...exit, pid: exit.pid + 1 }), /changed/)
  assert.equal(worker().attachment?.id, handle.reservationId)
  // Lose the transport after the exit has been verified. Retain the
  // acknowledgment to retry without a second edit of the worker.
  const { discover, terminalDirectory } = await import('../src/runtime/terminal/endpoint.ts')
  const { socket } = discover(terminalDirectory())!
  fs.renameSync(socket, socket + '.offline')
  try {
    await assert.rejects(reconcilePane(resumed, exit), /ENOENT/)
    assert.equal(paneOwners()[0].pane.settled, true)
    assert.equal(worker().attachment, undefined)
    assert.equal(worker().state, 'inspection_required')
    assert.throws(conflict, /already controlled/)
  } finally {
    fs.renameSync(socket + '.offline', socket)
  }
  await reconcilePane(paneOwners()[0])
  assert.deepEqual(paneOwners(), [])
  const next = conflict()
  await reconcilePane(resumed, exit)
  assert.throws(conflict, /already controlled/)
  next?.release()
})
