import type {Fields} from '../src/types.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {setTimeout as wait} from 'node:timers/promises'
import {repo,task,sid,native} from './helpers.ts'

const codex={tool:'codex'}, agy={tool:'agy',model:'Gemini High'}
const verify={...task('check'),type:'verify'}
const emit="console.log(JSON.stringify({type:'thread.started',thread_id:'"+sid+"'}));"
function bind(r:ReturnType<typeof repo>) {
  const {brief}=r.call('claim','check')
  r.call('bind','check','--session','test','--brief',brief.id)
}
test('verify paths never authorize integration changes or repair scope',t=>{
  const r=repo(t)
  r.init({tasks:[verify]})
  bind(r)
  r.call('finish','check','--session','test')
  fs.writeFileSync(r.cwd+'/check','outside')
  const head=r.commit(r.cwd)
  assert.match(r.fail('audit','--review',r.review(head)).error,/scoped/)
  r.fail('gate')
  const plan=r.file({tasks:[{...task('fix'),paths:['check']}]})
  assert.match(r.fail('repair','--plan',plan,'--reason','fix','--commit',head).message,/contract/)
})

test('failed verification retries pinned checks and runs again after scoped repair',t=>{
  const r=repo(t)
  r.init({tasks:[task(),{...verify,after:['api']}],
    checks:{unit:[process.execPath,'-e',"if(require('fs').readFileSync('api','utf8')!=='fixed')process.exit(1)"]}})
  const head=r.develop()
  bind(r)
  for (let i=0;i<4;i++) assert.match(r.fail('finish','check','--session','test').message,/Failed check/)
  assert.equal(r.call('status').tasks[1].state,'verification_failed')
  assert.equal(r.call('status').progress.nextAction,'repair_required')
  assert.match(r.fail('finish','check','--session','test').message,/budget/)
  r.fail('gate')
  r.call('repair','--plan',r.file({tasks:[{...task('fix'),paths:['api']}]}),'--commit',head,'--reason','repair')
  r.fail('claim','check')
  const {worktree,brief}=r.call('claim','fix')
  r.call('bind','fix','--session','fix','--brief',brief.id)
  fs.writeFileSync(worktree+'/api','fixed')
  r.commit(worktree)
  const next=r.integrate('fix','--session','fix')
  bind(r)
  assert.equal(r.call('finish','check','--session','test').commit,next)
  r.call('audit','--review',r.review(next))
  r.call('gate')
})

function setup(t:Pick<import('node:test').TestContext,'after'>,code:string,fields:Fields={}) {
  const r=repo(t)
  r.stub('agy',code)
  r.stub('codex',emit)
  r.stub('claude','')
  r.init({tasks:[{...task('api',agy),...fields}],reviewer:{tool:'claude'},alternates:[codex]})
  r.call('claim','api')
  return r
}
const failure=(error:string)=>"console.log(JSON.stringify({event:'result',result:{conversation_id:'"+sid+"',status:'ERROR',error:'"+error+"'}}));process.exit(1)"
const draft="require('fs').writeFileSync('api','draft');"
const switchArgs=['handoff','api','--tool','codex','--summary','verify existing changes']
test('login pause survives a modified verification checkout',t=>{
  const r=setup(t,draft+failure('session expired'),{type:'verify'})
  assert.equal(r.fail('run','api').state,'modified')
  assert.deepEqual(r.call('status').progress.login,['api'])
  Object.assign(r.env,{FLEET_ROLE:'leader',FLEET_NAME:'demo'})
  assert.match(r.fail(...switchArgs,'--reason','switch').message,/human/)
})
test('login retry without an ID keeps the previously verified target only',t=>{
  const r=setup(t,draft+failure('session expired'))
  r.fail('run','api')
  r.stub('agy',failure('session expired').replace(sid,''))
  assert.equal(r.fail('resume','api').evidence,'unverified')
  assert.equal(r.call('status').tasks[0].resumable,true)
  r.fail('finish','api')
  r.stub('agy',"if(!process.argv.includes('"+sid+"'))process.exit(2);require('fs').appendFileSync('api','done');console.log(JSON.stringify({event:'result',result:{conversation_id:'"+sid+"',status:'SUCCESS'}}))")
  assert.equal(r.call('resume','api','--session',sid).evidence,'confirmed')
})
for (const cmd of ['run','dispatch']) test(cmd+' verification handoff accepts existing work without another edit',async t=>{
  const r=setup(t,draft+failure('quota exhausted'))
  r.fail('run','api')
  const {worktree}=r.call(...switchArgs)
  r.call(cmd,'api','--verify-only')
  let state
  for(let i=0;i<40;i++){
    state=r.call('status','api').tasks[0].state
    if(!['dispatching','running'].includes(state))break
    await wait(100)
  }
  assert.equal(state,'passed')
  assert.equal(fs.readFileSync(worktree+'/api','utf8'),'draft')
  r.commit(worktree)
  r.integrate()
})
test('explicit Codex failure outweighs exit zero and partial output',t=>{
  const r=repo(t)
  r.stub('codex',emit+draft+"console.log(JSON.stringify({type:'turn.failed',error:{message:'internal error'}}))")
  r.init({tasks:[task('api',codex)],reviewer:native})
  r.call('claim','api')
  r.fail('run','api','--verify-only')
  assert.equal(r.fail('run','api').state,'failed')
  r.fail('finish','api')
})
