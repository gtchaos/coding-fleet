import test from 'node:test'
import {once} from 'node:events'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {spawn,execFileSync} from 'node:child_process'
import {repo,cli,task,sid,pty,openTerminal,hasTerminal,typesKeys} from './helpers.ts'
import {outcome,unreadMail} from '../src/tui/thread.ts'
import {publicationHint} from '../src/store/view.ts'
import {route,invocation,observe} from '../src/agents/agents.ts'

test('real terminal renders, navigates and restores cursor without launching workers',
  {skip:!typesKeys,timeout:12000},async t=>{
  const r=repo(t)
  r.init({tasks:[task(),task('manager')]})
  r.call('gates','create','manager','--message','Select shape','--option','array','--option','object')
  const child=openTerminal('stty rows 24 cols 120; node "'+cli+'"',
    {cwd:r.cwd,env:{...r.env,TERM:'xterm-256color'}})
  t.after(()=>{if(child.exitCode===null) child.kill()})
  let out='', step=0
  await new Promise<void>((resolve,reject)=>{
    child.stdout.on('data',chunk=>{
      out+=chunk
      if (step===0 && out.includes('Needs You 1')) {step++;child.stdin.write('!garray\r')}
      if (step===1 && out.includes('Decision recorded')) {step++;child.stdin.write('\r')}
      if (step===2 && out.includes('Implement manager') && out.includes('reportedTokens')) {
        step++
        child.stdin.write('q')
      }
    })
    child.on('exit',code=>code===0?resolve():reject(Error(out)))
  })
  assert.equal(step,3)
  assert.match(out,/Select shape/)
  assert.doesNotMatch(out.slice(out.lastIndexOf('CODING FLEET',out.indexOf('Decision recorded'))),/Needs You/)
  assert.deepEqual(r.call('gates'),[])
  assert.match(out,/\x1b\[\?25h/)
  assert.equal(r.call('history').tasks[1].runs.length,0)
})

for (const tool of ['codex','claude','agy','gemini','pi','opencode']) {
  test(tool+' selects exact session and rejects drift',t=>{
    const r=repo(t)
    r.stub(tool,'process.exit(1)')
    const previous=process.env.PATH
    process.env.PATH=r.env.PATH
    t.after(()=>{process.env.PATH=previous})
    const agent=route({tool,model:'Gemini Test',...(tool==='agy'?{transport:'cli'}:{}),...(['pi','opencode'].includes(tool)?{provider:'deepseek'}:{})})
    const session=tool==='opencode'?'ses_123':sid
    const event={
      codex:{type:'thread.started',thread_id:session},claude:{type:'result',session_id:session},
      gemini:{type:'init',session_id:session},agy:{event:'init',conversation_id:session},
      pi:{type:'session',id:session},opencode:{sessionID:session}
    }[tool]
    const run={...invocation(agent,{session,evidence:'observed'}),log:r.file(event)}
    assert.ok(run.argv.includes(session))
    assert.ok(!run.argv.includes('--continue'))
    observe(tool,run)
    assert.equal(run.evidence,'confirmed')
    run.requested='different'
    observe(tool,run)
    assert.equal(run.evidence,'mismatch')
    assert.throws(()=>invocation(agent,run))
    assert.throws(()=>invocation(agent,{}))
  })
}
test('read-only CLI lists fleets, requires explicit selection and escapes terminal controls',t=>{
  const r=repo(t)
  r.init()
  r.init({name:'second',tasks:[task('docs')]})
  assert.deepEqual(r.call('list').map((row:{fleet:string})=>row.fleet).sort(),['demo','second'])
  assert.equal(r.call('status','--run','second').fleet,'second')
  r.fail('status')
  assert.equal(r.call('status','-f','demo').fleet,'demo')
  assert.equal(r.invoke('status','--watch').status,2)
  assert.equal(r.invoke('status','-f','demo').status,0)
  assert.match(r.invoke('--help').stdout,/resume/)
})

test('status fits the terminal and keeps tokens visible at 80 columns',
  {skip:!hasTerminal},t=>{
  const r=repo(t)
  r.init()
  for(const width of [80,120,180]){
    const out=execFileSync(...pty('stty rows 24 cols '+width+'; node "'+cli+'" status'),
      {cwd:r.cwd,env:r.env,encoding:'utf8'})
    assert.match(out,/TOKENS +LEFT/)
    assert.match(out,/3\/3/)
    assert.equal(out.includes('MODEL'),width>=120)
    assert.equal(out.includes('SESSION'),width>=180)
    for(const line of out.trim().split(/\r?\n/)) assert.ok(line.length<=width,line)
  }
})

test('worker chat switches drafts, returns to the roster and receives two replies in one attempt',
  {skip:!typesKeys,timeout:45000},async t=>{
  const r=repo(t)
  r.stub('codex',`
    const fs=require('fs'),cp=require('child_process')
    const call=(...args)=>JSON.parse(cp.execFileSync(process.execPath,[${JSON.stringify(cli)},...args,'--json'],{encoding:'utf8'}))
    console.log(JSON.stringify({type:'thread.started',thread_id:'${sid}'}))
    let count=0
    const timer=setInterval(()=>{
      for(const m of call('inbox','--take')){
        call('send','user','--message','answer '+m.body)
        call('ack',m.id)
        if(++count===2){
          clearInterval(timer)
          fs.writeFileSync('api','updated')
          console.log(JSON.stringify({type:'turn.completed'}))
        }
      }
    },500)
  `)
  r.init({tasks:[task('api',{tool:'codex'}),task('manager')]})
  r.call('claim','api')
  r.call('dispatch','api','--timeout','35')
  const child=openTerminal('stty rows 20 cols 100; node "'+cli+'" tui',
    {cwd:r.cwd,env:{...r.env,TERM:'xterm-256color'}})
  t.after(()=>{if(child.exitCode===null) child.kill()})
  const flow=[
    ['running','mfirst\t'],['manager  🟢','unused\t'],['Read only','\t'],
    ['> first','\r\x1b'],['•','m'],['answer first','\x1b'],['m chat','msecond\r'],
    ['answer second','\x1b'],['m chat','q']
  ]
  let out=''
  await new Promise<void>((resolve,reject)=>{
    child.stdout.on('data',chunk=>{
      out+=chunk
      if(flow.length && out.includes(flow[0][0])) {
        child.stdin.write(flow.shift()![1])
        out=''
      }
    })
    child.on('exit',code=>code===0?resolve():reject(Error(out.slice(-500))))
  })
  assert.equal(flow.length,0)
  const s=r.call('history')
  assert.equal(s.tasks[0].runs.length,1)
  assert.deepEqual(s.mail.filter((m:{from:string})=>m.from==='user').map((m:{body:string})=>m.body),['first','second'])
})

test('status shows the recorded check, reviewer verdict and findings without another review',t=>{
  const r=repo(t)
  r.init()
  const head=r.develop()
  r.fail('audit','--review',r.review(head,{verdict:'fail',findings:['Preserve validation']}))
  const text=r.invoke('status','review').stdout
  assert.match(text,/unit  passed  exit 0/)
  assert.match(text,/Review · fail/)
  assert.match(text,/Finding · Preserve validation/)
  const history=r.call('history')
  assert.equal(history.audits.length,1)
  const preview=outcome(history,'review','another-head',true)
  assert.match(preview[0],/different HEAD/)
  assert.equal(preview.length,1)
  assert.deepEqual(outcome(history,'review',head,true).slice(1,3),['Review · fail','Finding · Preserve validation'])
  assert.deepEqual(outcome(history,'api',head,true),['Changed · api'])
  history.tasks[0].verification={commit:head,checks:[{name:'unit',state:'passed',code:0},{name:'integration',state:'failed',code:1}]}
  assert.deepEqual(outcome(history,'api',head,true).slice(1,3),['1/2 checks passed','  integration  failed  exit 1'])
  const api=history.tasks[0]
  api.checking={id:'retry'}
  assert.doesNotMatch(outcome(history,'api',head,true).join(' '),/integration/)
  delete api.checking
  api.verification.attempt='previous'
  assert.doesNotMatch(outcome(history,'api',head,true).join(' '),/integration/)
  history.leader={}
  history.audits[0].state='pass'
  history.gated=history.audits[0].id
  assert.match(publicationHint(history,head)!,/pr allow/)
  assert.equal(publicationHint(history,'other'),undefined)
  history.publication={head,audit:history.gated}
  assert.equal(publicationHint(history,head),undefined)
})

for (const width of [50,80,110,120,160,200]) test('terminal theme and roster at '+width+' columns',
  {skip:!typesKeys,timeout:20000},async t=>{
  const r=repo(t)
  r.init({tasks:[task(),task('manager')]})
  r.call('send','manager','--message','manager only')
  const env={...r.env,TERM:'xterm-256color'}
  if (width===50) Object.assign(env,{NO_COLOR:'1'})
  else Reflect.deleteProperty(env,'NO_COLOR')
  const child=openTerminal('stty rows 14 cols '+width+'; node "'+cli+'" tui',{cwd:r.cwd,env})
  t.after(()=>{if(child.exitCode===null) child.kill()})
  let out='',first='',closing=false
  await new Promise<void>((resolve,reject)=>{
    child.stdout.on('data',chunk=>{
      out+=chunk
      if(!first && out.includes('q quit')) {first=out;child.stdin.write('?')}
      else if(!closing && out.includes('Navigation')) {closing=true;child.stdin.write('q')}
    })
    child.on('exit',code=>code===0?resolve():reject(Error(out)))
  })
  assert.match(first,/0\/2 done/)
  assert.match(first,/TOKENS/)
  assert.equal(first.includes(' │ '),width>=110)
  if (width>=110) {
    const header=first.split('\n').find(line=>line.includes('TOKENS'))!.replace(/\x1b\[[0-9;]*m/g,'')
    const ratio=header.indexOf(' │ ')/width
    assert.ok(ratio>=0.40 && ratio<=0.45,header)
  }
  if (width===80 || width>=180) assert.match(first,/VENDOR/)
  else if (width>=110) assert.match(first,/🟢/)
  assert.doesNotMatch(first,/Needs You/)
  assert.match(first,/Implement api/)
  assert.doesNotMatch(first,/manager only/)
  assert.match(first,/\? help/)
  if(width===50) assert.doesNotMatch(first,/\x1b\[[0-9;]+m/)
  else assert.ok(first.includes('\x1b[7mapi\x1b[0m'))
  assert.doesNotMatch(first,/\x1b\[(?:38|48);/)
  assert.match(out,/Navigation/)
})

test('chat leaves leader questions untouched and restores the reading position',
  {skip:!typesKeys,timeout:45000},async t=>{
  const r=repo(t)
  r.init()
  const {brief}=r.call('claim','api')
  r.call('bind','api','--brief',brief.id,'--session','host-api')
  const dir=path.join(r.cwd,'.git/fleet-node/demo')
  const state=r.call('history')
  state.leader={id:'leader',agent:{tool:'codex',vendor:'openai'},state:'idle',goal:'Coordinate',runs:[]}
  state.mail=Array.from({length:20},(_,i)=>({id:'note'+i,from:'api',to:'user',kind:'message',body:'line '+i}))
  state.mail.push({id:'ask',kind:'question',from:'api',to:'leader',body:'Which schema?',attempt:state.tasks[0].runs.at(-1).id})
  fs.writeFileSync(path.join(dir,'state.json'),JSON.stringify(state))
  assert.ok(unreadMail(dir,state.mail).has('api'))
  const child=openTerminal('stty rows 12 cols 120; node "'+cli+'" tui',{cwd:r.cwd,env:{...r.env,TERM:'xterm',NO_COLOR:'1'}})
  t.after(()=>{if(child.exitCode===null)child.kill()})
  const flow=[['├─',' '],['▸ ',' '],['├─','jm'],['Which schema?','\x1b[A'],['line 12','\t'],['Read only','\t'],['Live session','\t'],['line 12','progress?\r'],['user → api','\x03']]
  let out=''
  await new Promise<void>((resolve,reject)=>{
    child.stdout.on('data',chunk=>{
      out+=chunk
      if(flow.length && out.includes(flow[0][0])) {
        child.stdin.write(flow.shift()![1])
        out=''
      }
    })
    child.on('exit',code=>code===0?resolve():reject(Error(out)))
  })
  assert.equal(flow.length,0)
  const mail=r.call('history').mail
  assert.equal(mail.at(-1).kind,'message')
  assert.equal(mail.at(-1).body,'progress?')
  assert.equal(mail.at(-2).ack,undefined)
  assert.equal(unreadMail(dir,mail).size,0)
})

test('a blocked leader is flagged under Needs You',{skip:!hasTerminal,timeout:15000},async t=>{
  const r=repo(t)
  r.stub('claude','process.exit(1)')
  r.fail('run','do work','--agent','claude','-f','demo')
  assert.equal(r.call('history').leader.state,'blocked')
  const child=openTerminal('stty rows 24 cols 120; node "'+cli+'"',
    {cwd:r.cwd,env:{...r.env,TERM:'xterm-256color'}})
  t.after(()=>{if(child.exitCode===null) child.kill()})
  let out=''
  await new Promise<void>((resolve,reject)=>{
    const timer=setTimeout(()=>reject(Error('No Needs You: '+out.slice(-400))),10000)
    child.stdout.on('data',chunk=>{
      out+=chunk
      if (out.includes('Needs You 1') && out.includes('fleet resume leader')) {clearTimeout(timer);resolve()}
    })
  })
  // End the terminal and wait for it, so nothing is written or read after the test.
  child.stdin.on('error',()=>{})
  const exit=once(child,'exit')
  child.kill()
  await exit
})

test('a quota-blocked leader points to fleet handoff leader instead of resume',t=>{
  const r=repo(t)
  r.stub('codex',"console.log(JSON.stringify({type:'thread.started',thread_id:'"+sid+"'}));console.log(JSON.stringify({type:'turn.failed',error:{code:'quota_exhausted'}}))")
  r.fail('run','do work','--agent','codex','-f','demo')
  const leader=r.call('status','leader').tasks[0]
  assert.match(leader.attention,/fleet handoff leader/)
  assert.doesNotMatch(leader.attention,/fleet resume leader/)
})

test('fit and measure count terminal columns, not code points',async()=>{
  const {fit,measure}=await import('../src/tui/format.ts')
  const family='\u{1f469}\u200d\u{1f469}\u200d\u{1f467}\u200d\u{1f466}', thumb='\u{1f44d}\u{1f3fd}'
  assert.equal(fit(family+'ab',4),family+'ab')
  assert.equal(fit(thumb+thumb+'x',4),thumb+thumb)
  assert.equal(fit(thumb+thumb,3),thumb+' ')
  assert.equal(fit('\u2601ab',3),'\u2601ab')
  assert.equal(fit('\u2601\ufe0fab',3),'\u2601\ufe0fa')
  assert.equal(fit('e\u0301x',2),'e\u0301x')
  assert.equal(fit('漢字a',4),'漢字')
  assert.equal(fit('ab',4),'ab  ')
  assert.equal(measure('> 你好a'),7)
  assert.equal(measure(family+thumb+'e\u0301'),5)
})

test('a decision takes the number of an option and a long roster pages without losing its place',
  {skip:!typesKeys,timeout:20000},async t=>{
  const r=repo(t)
  const names=Array.from({length:30},(_,i)=>'t'+String(i+1).padStart(2,'0'))
  r.init({tasks:names.map(name=>task(name))})
  r.call('gates','create','t01','--message','Select shape','--option','array','--option','object')
  const child=openTerminal('stty rows 16 cols 120; node "'+cli+'"',
    {cwd:r.cwd,env:{...r.env,TERM:'xterm-256color',NO_COLOR:'1'}})
  t.after(()=>{if(child.exitCode===null) child.kill()})
  let out='', step=0, mark=0
  const since=()=>out.slice(mark)
  const next=(keys:string)=>{step++;mark=out.length;child.stdin.write(keys)}
  await new Promise<void>((resolve,reject)=>{
    child.stdout.on('data',chunk=>{
      out+=chunk
      if (step===0 && out.includes('1/31') && out.includes('q quit')) next('\x1b[F')
      else if (step===1 && since().includes('31/31') && since().includes('review')) next('\x1b[5~')
      else if (step===2 && /\b2\d\/31\b/.test(since())) next('\x1b[H')
      else if (step===3 && /(^|\D)1\/31/.test(since())) next('g')
      else if (step===4 && since().includes('[1 array / 2 object]')) next('2\r')
      else if (step===5 && since().includes('Decision recorded')) next('q')
    })
    child.on('exit',code=>code===0?resolve():reject(Error(out)))
  })
  assert.equal(step,6)
  const answer=r.call('history').mail.find((m:{kind:string})=>m.kind==='decision_resolved')
  assert.equal(answer.body,'object')
})

test('liveActivity extracts sanitized progress steps from active logs without leaking output',async t=>{
  const {liveActivity}=await import('../src/orchestration/logs.ts')
  const r=repo(t)
  const log=path.join(r.tmp,'live.log')
  fs.writeFileSync(log,[
    JSON.stringify({type:'item.completed',item:{type:'agent_message',phase:'commentary',text:'Checking lock recovery'}}),
    JSON.stringify({type:'item.started',item:{type:'command_execution',command:"/bin/zsh -lc 'git status'",aggregated_output:'SECRET_OUT'}}),
    JSON.stringify({type:'item.completed',item:{type:'agent_message',phase:'final_answer',text:'Final answer'}})
  ].join('\n'))
  const lines=liveActivity({name:'demo',root:r.cwd,base:r.base,limit:1,tasks:[],routes:[],reviewer:{tool:'native',provider:'openai',vendor:'openai'},checks:{},audits:[],mail:[],
    leader:{id:'leader',agent:{tool:'codex',provider:'openai',vendor:'openai'},runs:[{id:'r1',log}]}} as any,'leader',5)
  assert.deepEqual(lines,['· Checking lock recovery','$ git status'])
  assert.ok(lines.every(l=>!l.includes('SECRET_OUT')))
})

test('split chat keeps the selected participant visible across both ends of a long team',
  {skip:!typesKeys,timeout:25000},async t=>{
  const r=repo(t)
  r.init({tasks:Array.from({length:30},(_,i)=>task('t'+(i+1)))})
  const child=openTerminal('stty rows 16 cols 120; node "'+cli+'" tui',
    {cwd:r.cwd,env:{...r.env,TERM:'xterm',NO_COLOR:'1'}})
  t.after(()=>{if(child.exitCode===null) child.kill()})
  let out='',i=0
  const expected=[/q quit/,/›[^\r\n│]*review\s+│/,/›[^\r\n│]*t1\s+│/,/›[^\r\n│]*review\s+│/]
  const keys=['\x1b[Fm','\t','\x1b[Z','\x03']
  await new Promise<void>((resolve,reject)=>{
    child.stdout.on('data',c=>{
      out+=c
      if(expected[i]?.test(out)) {child.stdin.write(keys[i++]);out=''}
    })
    child.on('exit',code=>code===0?resolve():reject(Error(out)))
  })
  assert.equal(i,keys.length)
})
