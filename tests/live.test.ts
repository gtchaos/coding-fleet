import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {repo,sid} from './helpers.ts'
import {openLiveSession} from '../src/agents/live.ts'
import {route} from '../src/agents/agents.ts'

test('codex app-server live session stays warm across two turns and streams token deltas',async t=>{
  const r=repo(t)
  const starts=path.join(r.tmp,'starts')
  r.stub('codex',String.raw`
    const fs=require('fs'), rl=require('readline')
    fs.appendFileSync(${JSON.stringify(starts)},String(process.pid)+'\n')
    if(process.argv[2]!=='app-server') process.exit(9)
    const send=m=>process.stdout.write(JSON.stringify(m)+'\n')
    let turn=0
    rl.createInterface({input:process.stdin}).on('line',line=>{
      const msg=JSON.parse(line)
      if(msg.method==='initialize') return send({id:msg.id,result:{userAgent:'codex-test'}})
      if(msg.method==='thread/start') return send({id:msg.id,result:{thread:{id:${JSON.stringify(sid)}}}})
      if(msg.method==='turn/start'){
        const id='turn-'+(++turn), text=msg.params.input[0].text
        send({id:msg.id,result:{turn:{id,status:'inProgress'}}})
        send({method:'turn/started',params:{threadId:${JSON.stringify(sid)},turn:{id,status:'inProgress'}}})
        send({method:'item/started',params:{turnId:id,item:{type:'commandExecution',command:"/bin/zsh -lc 'git status'"}}})
        send({method:'item/agentMessage/delta',params:{turnId:id,delta:'Re:'}})
        send({method:'item/agentMessage/delta',params:{turnId:id,delta:' '+text}})
        send({method:'thread/tokenUsage/updated',params:{tokenUsage:{last:{totalTokens:42*turn}}}})
        send({method:'turn/completed',params:{turn:{id,status:'completed'}}})
      }
    })`)
  const prev=process.env.PATH
  process.env.PATH=r.env.PATH
  t.after(()=>{process.env.PATH=prev})
  const session=await openLiveSession(route({tool:'codex'}),r.cwd,{...r.env,FLEET_ROLE:'leader',FLEET_TURN:'live-tok',FLEET_NAME:'demo'},{auto:true,token:'live-tok'})
  t.after(()=>session.close())
  const deltas1:string[]=[], tools1:string[]=[]
  const r1=await session.turn('first',{onDelta:d=>deltas1.push(d),onTool:x=>tools1.push(x)},5000)
  assert.equal(r1.ok,true)
  assert.equal(r1.session,sid)
  assert.deepEqual(deltas1,['Re:',' first'])
  assert.deepEqual(tools1,['$ git status'])
  assert.equal(r1.answer,'Re: first')
  assert.equal(r1.tokens,42)
  const deltas2:string[]=[]
  const r2=await session.turn('second',{onDelta:d=>deltas2.push(d)},5000)
  assert.equal(r2.ok,true)
  assert.deepEqual(deltas2,['Re:',' second'])
  assert.equal(r2.tokens,84)
  // Both turns ran inside the exact same warm process (zero cold restart).
  assert.equal(fs.readFileSync(starts,'utf8').trim().split('\n').length,1)
})

test('claude stream-json live session stays warm across two turns and streams partial text deltas',async t=>{
  const r=repo(t)
  const starts=path.join(r.tmp,'starts')
  r.stub('claude',String.raw`
    const fs=require('fs'), rl=require('readline')
    fs.appendFileSync(${JSON.stringify(starts)},String(process.pid)+'\n')
    if(!process.argv.includes('--include-partial-messages')||!process.argv.includes('stream-json')) process.exit(9)
    const id=process.argv[process.argv.indexOf('--session-id')+1]
    rl.createInterface({input:process.stdin}).on('line',line=>{
      const msg=JSON.parse(line), text=msg.message.content
      console.log(JSON.stringify({type:'system',subtype:'init',session_id:id}))
      console.log(JSON.stringify({type:'stream_event',event:{type:'content_block_start',content_block:{type:'tool_use',name:'Read'}}}))
      console.log(JSON.stringify({type:'stream_event',event:{type:'content_block_delta',delta:{type:'text_delta',text:'Hi '}}}))
      console.log(JSON.stringify({type:'stream_event',event:{type:'content_block_delta',delta:{type:'text_delta',text}}}))
      console.log(JSON.stringify({type:'result',session_id:id,is_error:false,result:'Hi '+text,usage:{input_tokens:10,output_tokens:5}}))
    })`)
  const prev=process.env.PATH
  process.env.PATH=r.env.PATH
  t.after(()=>{process.env.PATH=prev})
  const session=await openLiveSession(route({tool:'claude'}),r.cwd,{...r.env,FLEET_ROLE:'leader',FLEET_TURN:'live-tok',FLEET_NAME:'demo'},{auto:true,token:'live-tok'})
  t.after(()=>session.close())
  const deltas:string[]=[], tools:string[]=[]
  const r1=await session.turn('one',{onDelta:d=>deltas.push(d),onTool:x=>tools.push(x)},5000)
  const r2=await session.turn('two',{onDelta:d=>deltas.push(d)},5000)
  assert.equal(r1.ok,true)
  assert.equal(r2.ok,true)
  assert.deepEqual(tools,['$ Read'])
  assert.deepEqual(deltas,['Hi ','one','Hi ','two'])
  assert.equal(r1.tokens,15)
  assert.equal(fs.readFileSync(starts,'utf8').trim().split('\n').length,1)
})
