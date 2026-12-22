import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {spawn} from 'node:child_process'
import {setTimeout as wait} from 'node:timers/promises'
import {repo,cli,sid} from './helpers.mjs'

function mock(r,tool,code) {
  r.stub(tool,[
    "const cli="+JSON.stringify(cli)+", sid="+JSON.stringify(sid),
    "const fs=require('fs'), cp=require('child_process')",
    "const call=(...args)=>JSON.parse(cp.execFileSync(process.execPath,[cli,...args,'--json'],{encoding:'utf8'}))",
    "const emit=e=>console.log(JSON.stringify(e))",
    "const answer=text=>emit({type:'item.completed',item:{type:'agent_message',text}})",
    "const prompt=process.argv.at(-1)",
    "const role=process.env.FLEET_ROLE==='commander'?'Commander':'Worker'",
    "if(!prompt.startsWith('Fleet role: '+role)||!prompt.includes('Prefer deletion, reuse')) process.exit(23)",
    "const events=()=>JSON.parse(prompt.split('Incoming events: ').at(-1))",
    code
  ].join('\n'))
}
async function until(fn) {
  for(let i=0;i<160;i++) {
    const result=fn()
    if (result) return result
    await wait(60)
  }
  assert.fail('event not received')
}
const state=(r,name='demo')=>JSON.parse(fs.readFileSync(path.join(r.cwd,'.git/fleet-node',name,'state.json')))

test('cold commander → init → dispatch → ask → exact reply → completion wake', async t=>{
  const r=repo(t)
  mock(r,'claude',[
    "const question=call('ask','Which shape?','--timeout','8')",
    "if(question.body!=='array') process.exit(4)",
    "fs.writeFileSync('api','[]')",
    "call('send','user','--message','shape selected')",
    "emit({type:'result',session_id:process.argv[process.argv.indexOf('--session-id')+1],is_error:false,result:'completed array'})"
  ].join('\n'))
  mock(r,'codex',[
    "emit({type:'thread.started',thread_id:sid})",
    "const e=events()[0]",
    "if(e.kind==='objective'){",
    "const plan={branch:'integration',base:'HEAD',name:process.env.FLEET_NAME,checks:{unit:['true']},tasks:[{id:'api',goal:'array',paths:['api'],agent:{tool:'claude'}}],reviewer:{tool:'codex'}}",
    "fs.writeFileSync('.git/test-plan',JSON.stringify(plan))",
    "call('init','.git/test-plan');call('claim','api');call('dispatch','api');answer('dispatched')",
    "}else{",
    "if(!process.argv.includes('resume')||!process.argv.includes(sid))process.exit(5)",
    "if(e.kind==='question') {call('reply',e.id,'--message','array');answer('answered')}",
    "else answer('worker received: '+e.body)",
    "}"
  ].join('\n'))
  const result=r.call('start','implement the feature','-f','demo')
  assert.equal(result.state,'idle')
  await until(()=>state(r).mail.some(m=>m.body.includes('worker received: passed')))
  const s=state(r)
  assert.equal(s.commander.runs.length,3)
  assert.equal(s.commander.runs.at(-1).evidence,'confirmed')
  assert.equal(s.tasks[0].state,'passed')
  assert.equal(s.mail.filter(m=>m.reply).length,1)
  assert.ok(r.call('inbox').some(m=>m.to==='user'&&m.body==='shape selected'))
  r.fail('reply',s.mail.find(m=>m.kind==='question').id,'--message','wrong')
  r.call('wake')
  assert.equal(state(r).commander.runs.length,3)
  const follow=()=>r.call('send','commander','--message','check progress','--key','progress')
  const first=follow()
  await until(()=>state(r).commander.runs.length===4 && state(r).commander.state==='idle')
  assert.equal(follow().id,first.id)
  assert.equal(r.call('wake').turns,4)
  assert.ok(state(r).mail.at(-1).body.includes('check progress'))
})

test('busy commander batches messages and stale sessions fail closed',async t=>{
  const r=repo(t)
  mock(r,'codex',[
    "if(process.argv.includes('resume')) {",
    "if(events().length!==2)process.exit(3)",
    "emit({type:'thread.started',thread_id:'22345678-1234-1234-1234-123456789abc'})",
    "} else {emit({type:'thread.started',thread_id:sid});setTimeout(()=>answer('hello'),1400)}"
  ].join('\n'))
  const p=spawn(process.execPath,[cli,'-f','demo','start','do work'],{cwd:r.cwd,env:r.env})
  const done=new Promise(resolve=>p.once('exit',resolve))
  await until(()=>fs.existsSync(path.join(r.cwd,'.git/fleet-node/demo/state.json')) && state(r).commander.state==='running')
  r.call('send','commander','--message','one')
  r.call('send','commander','--message','two')
  assert.equal(await done,1)
  assert.equal(state(r).commander.runs.length,2)
  assert.equal(state(r).commander.runs[1].evidence,'mismatch')
  r.call('wake')
  assert.equal(state(r).commander.runs.length,2)
})

test('agent override and missing ID never trigger fallback or replay',t=>{
  const r=repo(t)
  mock(r,'gemini',"emit({type:'result',status:'success'})")
  mock(r,'codex',"fs.writeFileSync('unexpected','bad')")
  r.fail('开发登录功能','--agent','gemini','-f','demo')
  r.call('wake')
  assert.equal(state(r).commander.agent.tool,'gemini')
  assert.equal(state(r).commander.runs.length,1)
  assert.ok(!fs.existsSync(path.join(r.cwd,'unexpected')))
})

test('TUI starts on an empty repo and sends text in the same conversation',
  {skip:process.platform!=='linux',timeout:16000},async t=>{
  const r=repo(t)
  mock(r,'codex',"emit({type:'thread.started',thread_id:sid});answer('echo '+events()[0].body)")
  const child=spawn('script',['-qec','stty rows 26 cols 124; node "'+cli+'"','/dev/null'],
    {cwd:r.cwd,env:{...r.env,TERM:'xterm-256color'}})
  t.after(()=>{if(child.exitCode===null)child.kill()})
  let out='',step=0
  await new Promise((resolve,reject)=>{
    child.stdout.on('data',chunk=>{
      out+=chunk
      if(step===0 && out.includes('enter objective')) {step++;child.stdin.write('make queue\r')}
      if(step===1 && out.includes('echo make queue')) {step++;child.stdin.write('mquestion 2\r')}
      if(step===2 && out.includes('echo question 2')) {step++;child.stdin.write('q')}
    })
    child.on('exit',code=>code===0?resolve():reject(Error(out)))
  })
  assert.equal(step,3)
  assert.equal(r.call('history').commander.runs.length,2)
})


test('last successful direct tool wins and only eight turns may run',async t=>{
  const r=repo(t)
  mock(r,'claude',"emit({type:'result',session_id:process.argv[process.argv.indexOf(process.argv.includes('--resume')?'--resume':'--session-id')+1],is_error:false,result:'ack'})")
  mock(r,'codex',"fs.writeFileSync('unexpected','bad')")
  r.call('start','initial','--agent','claude','-f','prior')
  r.call('start','next','-f','demo')
  assert.equal(state(r).commander.agent.tool,'claude')
  for (let i=2;i<=8;i++) {
    r.call('-f','demo','send','commander','--message','turn '+i)
    await until(()=>state(r).commander.runs.length===i && state(r).commander.state!=='running')
  }
  assert.equal(state(r).commander.state,'blocked')
  r.fail('-f','demo','send','commander','--message','ninth turn')
  r.call('-f','demo','wake')
  assert.equal(state(r).commander.runs.length,8)
  assert.ok(!fs.existsSync(path.join(r.cwd,'unexpected')))
})

test('worker mail is task-scoped and worker replies stay in private history',t=>{
  const r=repo(t)
  mock(r,'codex',[
    "emit({type:'thread.started',thread_id:sid})",
    "const mail=call('inbox')",
    "if(mail.length!==1 || mail[0].body!=='only api' || prompt.includes('only ui')) process.exit(5)",
    "call('send','user','--message','api reply')",
    "fs.writeFileSync('api','ok')"
  ].join('\n'))
  r.init({tasks:['api','ui'].map(id=>({id,goal:id,paths:[id],agent:{tool:'codex'}}))})
  r.call('send','api','--message','only api')
  r.call('send','ui','--message','only ui')
  r.call('claim','api')
  r.call('run','api')
  assert.ok(r.call('inbox').some(m=>m.from==='api'&&m.body==='api reply'))
  r.fail('send','review','--message','approve')
  r.fail('send','api','--message','after completion')
  r.fail('send','commander','--message','no commander')
  assert.equal(r.call('history').tasks[1].runs.length,0)
})

test('reserved participant IDs, bad routes and missing binaries fail before launch',t=>{
  const r=repo(t)
  r.fail('start','goal','--agent','unknown')
  assert.deepEqual(r.call('list'),[])
  for(const id of ['commander','user','review']) {
    r.fail('init',r.file({name:'demo',branch:'integration',base:r.base,tasks:[{id,goal:'x',paths:['api'],agent:{tool:'native',provider:'openai'}}]}))
  }
})

test('doctor runs the local probe without a model and denies a blocked commander before bootstrap',t=>{
  const r=repo(t)
  const unexpected="require('fs').writeFileSync('unexpected','model')"
  r.stub('codex',unexpected,"const a=process.argv.slice(process.argv.indexOf('--')+1);require('child_process').execFileSync(a.shift(),a,{stdio:'inherit'});process.exit(0)")
  r.stub('gh',"process.exit(process.argv.slice(2).join(' ')==='auth status --hostname github.com'?0:1)")
  const d=r.call('doctor')
  assert.equal(d.codex,'ok')
  assert.equal(d.github,'ok')
  r.stub('gh','process.exit(1)')
  assert.match(r.call('doctor').github,/auth status/)
  r.stub('codex',unexpected,"process.stdout.write('Git refs: write denied');process.exit(0)")
  assert.match(r.fail('doctor').codex,/Git refs/)
  assert.match(r.fail('start','add feature','--agent','codex').message,/fleet doctor/)
  r.stub('codex',unexpected,"process.exit(1)")
  assert.match(r.fail('start','add feature','--agent','codex').message,/unavailable/)
  assert.deepEqual(r.call('list'),[])
  assert.ok(!fs.existsSync(path.join(r.cwd,'unexpected')))
})

test('user resumes a failed commander once without replaying the original event',t=>{
  const r=repo(t)
  mock(r,'codex',[
    "emit({type:'thread.started',thread_id:sid})",
    "if(!process.argv.includes('resume')) process.exit(1)",
    "if(!process.argv.includes(sid)||events().length!==1||events()[0].type!=='resume')process.exit(3)",
    "answer('reconciled')"
  ].join('\n'))
  r.fail('start','do work','-f','demo')
  r.fail('resume','commander','--session','wrong')
  assert.equal(r.call('wake').turns,1)
  const resumed=r.call('resume','commander')
  assert.equal(resumed.answer,'reconciled')
  assert.equal(resumed.turns,2)
  assert.equal(state(r).mail[0].status,'uncertain')
  assert.equal(state(r).commander.runs[1].evidence,'confirmed')
  r.fail('resume','commander')
})

test('managed host relays native briefs for work and independent SHA review',t=>{
  const r=repo(t)
  const plan=r.file({name:'demo',branch:'integration',base:r.base,
    checks:{unit:['node','--version']},tasks:[{id:'api',agent:{tool:'native',provider:'openai'},goal:'build',paths:['api']}],
    reviewer:{tool:'native',provider:'openai'}})
  mock(r,'codex',[
    "emit({type:'thread.started',thread_id:sid})",
    "if(!prompt.includes('fleet brief review'))process.exit(5)",
    "call('init',"+JSON.stringify(plan)+")",
    "const t=call('claim','api')",
    "function delegate(text,role){",
    " if(!text.startsWith('Fleet role: '+role)||!text.includes('Justify new dependencies'))process.exit(6)",
    " return text.split(' ').at(-1)",
    "}",
    "const brief=delegate(t.brief.prompt,'Worker')",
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
    "fs.writeFileSync(file,JSON.stringify({session:'peer',brief:delegate(review.prompt,'Reviewer'),commit:done.commit,verdict:'pass',coverage:'api',findings:[]}))",
    "call('audit','--review',file)",
    "answer(call('gate').state)"
  ].join('\n'))
  assert.equal(r.call('start','native workflow','--agent','codex','-f','demo').answer,'pass')
})
