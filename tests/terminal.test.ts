import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {spawn,execFileSync} from 'node:child_process'
import {repo,cli,task,sid} from './helpers.ts'
import {route,invocation,observe} from '../src/agents/agents.ts'

test('real terminal renders, navigates and restores cursor without launching workers',
  {skip:process.platform!=='linux',timeout:12000},async t=>{
  const r=repo(t)
  r.init({tasks:[task(),task('manager')]})
  r.call('gates','create','api','--message','Select shape','--option','array','--option','object')
  const child=spawn('script',['-qec','stty rows 24 cols 120; node "'+cli+'"','/dev/null'],
    {cwd:r.cwd,env:{...r.env,TERM:'xterm-256color'}})
  t.after(()=>{if(child.exitCode===null) child.kill()})
  let out='', step=0
  await new Promise<void>((resolve,reject)=>{
    child.stdout.on('data',chunk=>{
      out+=chunk
      if (step===0 && out.includes('Select shape')) {step++;child.stdin.write('garray\r')}
      if (step===1 && out.includes('Decision recorded')) {step++;child.stdin.write('\x1b[B\r')}
      if (step===2 && out.includes('Implement manager') && out.includes('reportedTokens')) {
        step++
        child.stdin.write('q')
      }
    })
    child.on('exit',code=>code===0?resolve():reject(Error(out)))
  })
  assert.equal(step,3)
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
