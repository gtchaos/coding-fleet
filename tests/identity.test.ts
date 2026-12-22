import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {repo,task,sid} from './helpers.ts'

test('a zero exit without a matching resume event cannot deliver work',t=>{
  const r=repo(t)
  r.stub('codex',[
    "if(!process.argv.includes('resume')) {console.log(JSON.stringify({type:'thread.started',thread_id:'"+sid+"'}));process.exit(1)}",
    "require('fs').writeFileSync('api','draft')"
  ].join('\n'))
  r.init({tasks:[task('api',{tool:'codex'})]})
  const {worktree}=r.call('claim','api')
  r.fail('run','api')
  const result=r.fail('resume','api')
  assert.equal(result.evidence,'unverified')
  assert.equal(result.state,'inspection_required')
  r.commit(worktree)
  r.fail('finish','api')
  r.fail('gate')
  r.fail('resume','api')
  r.call('handoff','api','--tool','native','--provider','openai','--summary','inspect draft')
})

const review="const result=JSON.stringify({commit:require('child_process').execSync('git rev-parse HEAD').toString().trim(),verdict:'pass',simplicity:{reuse:'existing API',dependencies:'none',complexity:'direct'},coverage:'api',findings:[]})"
test('missing reviewer identity blocks both live audit and delivery',t=>{
  const r=repo(t)
  r.stub('claude',review+";console.log(JSON.stringify({type:'result',result,is_error:false}))")
  r.init({reviewer:{tool:'claude'}})
  r.develop()
  assert.match(r.fail('audit').error,/identity/)
  r.fail('gate')
})

test('Pi ephemeral review requires the pinned backend and restricted invocation',t=>{
  const r=repo(t)
  const stub=(model:string)=>r.stub('pi',review+";console.log(JSON.stringify({type:'message_end',message:{role:'assistant',provider:'deepseek',model:'"+model+"',stopReason:'stop',content:[{type:'text',text:result}]}}))")
  stub('wrong')
  r.init({reviewer:{tool:'pi',provider:'deepseek',model:'chat'}})
  r.develop()
  r.fail('audit')
  stub('chat')
  assert.equal(r.call('audit').run.evidence,'ephemeral')
  assert.equal(r.call('gate').state,'pass')
  const file=path.join(r.cwd,'.git/fleet-node/demo/state.json')
  const state=r.call('history')
  state.audits.at(-1).run.argv.pop()
  fs.writeFileSync(file,JSON.stringify(state))
  assert.match(r.fail('gate').message,/isolated Pi/)
})

test('requested session IDs alone do not authorize retries',t=>{
  const r=repo(t)
  r.stub('claude','process.exit(1)')
  r.init({tasks:[task('api',{tool:'claude'})],reviewer:{tool:'claude'}})
  r.call('claim','api')
  assert.equal(r.fail('run','api').evidence,'requested')
  assert.match(r.fail('resume','api').message,/session/)
  assert.equal(r.call('status','api').tasks[0].attempts,1)
})
