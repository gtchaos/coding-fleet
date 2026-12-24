import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {spawn,execFileSync} from 'node:child_process'
import {repo,cli,task,sid} from './helpers.ts'
import {outcome} from '../src/tui/thread.ts'
import {route,invocation,observe} from '../src/agents/agents.ts'

test('real terminal renders, navigates and restores cursor without launching workers',
  {skip:process.platform!=='linux',timeout:12000},async t=>{
  const r=repo(t)
  r.init({tasks:[task(),task('manager')]})
  r.call('gates','create','manager','--message','Select shape','--option','array','--option','object')
  const child=spawn('script',['-qec','stty rows 24 cols 120; node "'+cli+'"','/dev/null'],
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
    const agent=route({tool,model:'Gemini Test',...(['pi','opencode'].includes(tool)?{provider:'deepseek'}:{})})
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
  {skip:process.platform!=='linux'},t=>{
  const r=repo(t)
  r.init()
  for(const width of [80,120,180]){
    const out=execFileSync('script',['-qec','stty rows 24 cols '+width+'; node "'+cli+'" status','/dev/null'],
      {cwd:r.cwd,env:r.env,encoding:'utf8'})
    assert.match(out,/TOKENS +LEFT/)
    assert.match(out,/4\/4/)
    assert.equal(out.includes('MODEL'),width>=120)
    assert.equal(out.includes('SESSION'),width>=180)
    for(const line of out.trim().split(/\r?\n/)) assert.ok(line.length<=width,line)
  }
})

test('worker chat switches drafts, returns to the roster and receives two replies in one attempt',
  {skip:process.platform!=='linux',timeout:45000},async t=>{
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
  const child=spawn('script',['-qec','stty rows 20 cols 100; node "'+cli+'" tui','/dev/null'],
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
  assert.deepEqual(preview.slice(1,3),['Review · fail','Finding · Preserve validation'])
  assert.deepEqual(outcome(history,'api',head,true),['Changed · api'])
  history.tasks[0].verification={commit:head,checks:[{name:'unit',state:'passed',code:0},{name:'integration',state:'failed',code:1}]}
  assert.deepEqual(outcome(history,'api',head,true).slice(1,3),['1/2 checks passed','  integration  failed  exit 1'])
})

for (const width of [50,80,120]) test('terminal theme and roster at '+width+' columns',
  {skip:process.platform!=='linux',timeout:20000},async t=>{
  const r=repo(t)
  r.init({tasks:[task(),task('manager')]})
  r.call('send','manager','--message','manager only')
  const env={...r.env,TERM:'xterm-256color'}
  if (width===50) Object.assign(env,{NO_COLOR:'1'})
  else Reflect.deleteProperty(env,'NO_COLOR')
  const child=spawn('script',['-qec','stty rows 14 cols '+width+'; node "'+cli+'" tui','/dev/null'],{cwd:r.cwd,env})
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
  assert.equal(first.includes(' │ '),width===120)
  assert.doesNotMatch(first,/Needs You/)
  assert.match(first,/Implement api/)
  assert.doesNotMatch(first,/manager only/)
  assert.match(first,/\? help/)
  if(width===50) assert.doesNotMatch(first,/\x1b\[[0-9;]+m/)
  else assert.ok(first.includes('\x1b[7mapi\x1b[0m'))
  assert.doesNotMatch(first,/\x1b\[(?:38|48);/)
  assert.match(out,/Navigation/)
})
