import {readFileSync} from 'node:fs'
import type {Fields,Route,Tool,ImageFile} from '../types.ts'
import {spawn} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {createInterface} from 'node:readline'
import {adapters} from './adapters.ts'
import {discover,turnEnv} from './agents.ts'
import {autoAllow} from '../governance/approval.ts'
import {need} from '../governance/git.ts'

export interface LiveHooks {
  onSession?: (sid:string)=>void
  onProgress?: (text:string)=>void
  onDelta?: (text:string)=>void
  onTool?: (label:string,id?:string)=>void
  onPhase?: (phase:string)=>void
  onLog?: (event:Fields)=>void
}

export interface LiveTurnResult {
  ok:boolean
  session?:string
  answer:string
  tokens?:number
  error?:string
  failure?:'login_required'|'quota_exhausted'
}

export interface LiveSession {
  readonly tool:string
  readonly token:string
  readonly sessionId?:string
  readonly requestedId?:string
  readonly pid?:number
  readonly closed:boolean
  turn(prompt:string,hooks:LiveHooks,timeoutMs:number,images?:ImageFile[]):Promise<LiveTurnResult>
  interrupt():void
  close():void
}

export function supportsLive(agent?:Route) {
  return !!agent && (agent.tool==='codex' || agent.tool==='claude' || agent.transport==='acp')
}

function unwrapShell(cmd:string) {
  const m=/^\/(?:usr\/)?bin\/(?:z|ba)?sh\s+-[a-z]*c\s+(['"])([\s\S]*)\1$/.exec(cmd.trim())
  return m?m[2]:cmd.trim()
}

/** One line for a Claude tool call: the shell command itself, or the tool with what it works on. */
export function toolLabel(name:string,input:Fields|undefined) {
  const text=(v:unknown)=>typeof v==='string' && v.trim()?v.trim().split('\n')[0]:undefined
  const command=name==='Bash'?text(input?.command):undefined
  const file=text(input?.file_path)??text(input?.path)??text(input?.notebook_path)
  const detail=command??(file?file.split('/').slice(-2).join('/'):undefined)??text(input?.pattern)??text(input?.url)??
    text(input?.query)??text(input?.description)
  const label=command??name+(detail?' '+detail:'')
  return label.length>100?label.slice(0,99)+'…':label
}

function classifyFailure(detail:string):'login_required'|'quota_exhausted'|undefined {
  if (/\b(?:unauthenticated|authentication_error|(?:login|session|token|credentials?)[ _-](?:has |have )?expired|invalid_grant|please (?:log|sign) in again|authentication required)\b/i.test(detail))
    return 'login_required'
  if (/\b(?:quota[ _-](?:has been |is )?(?:exhausted|exceeded|depleted)|insufficient[ _-]quota|out of quota|exhausted (?:your |the )?(?:model )?quota|resource_exhausted)\b/i.test(detail))
    return 'quota_exhausted'
}

export function extractTokens(usage:Fields|undefined) {
  if (!usage || typeof usage!=='object') return undefined
  const input=usage.input_tokens??usage.inputTokens??usage.input
  const output=usage.output_tokens??usage.outputTokens??usage.output
  const count=usage.totalTokens??usage.total_tokens??usage.total??(typeof input==='number' && typeof output==='number'?input+output:undefined)
  return Number.isSafeInteger(count) && count>=0?count:undefined
}

function killGroup(pid?:number) {
  if (!pid) return
  try {process.kill(-pid,'SIGTERM')} catch {}
  setTimeout(()=>{try {process.kill(-pid,'SIGKILL')} catch {}},400).unref()
}

async function openCodexLive(agent:Route,cwd:string,env:NodeJS.ProcessEnv,opts:{old?:string,auto:boolean,token:string,signal?:AbortSignal}):Promise<LiveSession> {
  const binary=discover().codex
  need(binary && (!agent.binary || binary===agent.binary),'CLI unavailable or changed')
  const args=['app-server',
    ...turnEnv.flatMap(k=>env[k]?['-c',`shell_environment_policy.set.${k}=${JSON.stringify(env[k])}`]:[]),
    ...(agent.effort?['-c','model_reasoning_effort='+JSON.stringify(agent.effort)]:[])
  ]
  const child=spawn(binary,args,{cwd,env,detached:true,stdio:['pipe','pipe','pipe']})
  const onAbort=()=>killGroup(child.pid)
  opts.signal?.addEventListener('abort',onAbort,{once:true})
  let closed=false, seq=0, threadId:string|undefined, activeTurnId:string|undefined
  const pending=new Map<number,{resolve:(v:Fields)=>void,reject:(e:Error)=>void,timer:NodeJS.Timeout}>()
  let activeTurn:{
    hooks:LiveHooks,streamed:string,commentary?:string,finalText?:string,ended?:boolean,tokens?:number,
    resolve:(r:LiveTurnResult)=>void,timer:NodeJS.Timeout
  }|undefined
  const send=(frame:Fields)=>{if(!closed && child.stdin.writable) child.stdin.write(JSON.stringify(frame)+'\n')}
  const request=(method:string,params:Fields,timeoutMs=10000)=>new Promise<Fields>((resolve,reject)=>{
    const id=++seq
    const timer=setTimeout(()=>{pending.delete(id);reject(Error('Codex app-server timeout: '+method))},timeoutMs)
    pending.set(id,{resolve,reject,timer})
    send({id,method,params})
  })
  const cleanup=(reason:string)=>{
    if (closed) return
    closed=true
    for (const p of pending.values()) {clearTimeout(p.timer);p.reject(Error(reason))}
    pending.clear()
    if (activeTurn) {
      clearTimeout(activeTurn.timer)
      const done=activeTurn
      activeTurn=undefined
      done.resolve({ok:false,session:threadId,answer:done.finalText??done.streamed,tokens:done.tokens,error:reason,failure:classifyFailure(reason)})
    }
  }
  child.once('error',e=>cleanup(e.message))
  child.once('exit',code=>cleanup('Codex app-server exited ('+(code??'signal')+')'))
  child.stdin.on('error',()=>cleanup('Codex app-server stdin closed'))
  const lines=createInterface({input:child.stdout,crlfDelay:Infinity})
  lines.on('line',line=>{
    let msg:Fields
    try {msg=JSON.parse(line)} catch {return}
    if (!msg || typeof msg!=='object') return
    if (msg.id!==undefined && msg.method===undefined) {
      const p=pending.get(msg.id)
      if (!p) return
      pending.delete(msg.id)
      clearTimeout(p.timer)
      if (msg.error) p.reject(Error(String(msg.error.message??'Codex app-server error')))
      else p.resolve(msg.result??{})
      return
    }
    if (msg.id!==undefined && typeof msg.method==='string') {
      if (/approval/i.test(msg.method)) {
        const decision=opts.auto?'accept':'decline'
        send({id:msg.id,result:{decision}})
      } else send({id:msg.id,error:{code:-32601,message:'Unsupported client method'}})
      return
    }
    const method=msg.method, params=msg.params??{}
    if (!activeTurn || typeof method!=='string') return
    activeTurn.hooks.onLog?.(msg)
    if (method==='turn/started' && typeof params.turn?.id==='string') {
      activeTurnId=params.turn.id
      activeTurn.hooks.onPhase?.('thinking')
    } else if (method==='mcpServer/startupStatus/updated' && typeof params.name==='string') {
      if (params.status==='starting') activeTurn.hooks.onPhase?.('starting MCP '+params.name)
    } else if ((method==='item/reasoning/summaryTextDelta'||method==='item/reasoning/textDelta') && typeof params.delta==='string') {
      activeTurn.hooks.onPhase?.('reasoning')
    } else if (method==='item/started' && params.item?.type==='agentMessage') {
      activeTurn.commentary=params.item.phase==='commentary'?'':undefined
    } else if (method==='item/agentMessage/delta' && typeof params.delta==='string') {
      // Codex marks progress separately. Never promote it to an answer on interrupt.
      if (activeTurn.commentary!==undefined) {
        activeTurn.commentary+=params.delta
        activeTurn.hooks.onProgress?.(activeTurn.commentary)
        return
      }
      // Each message the agent finishes is a paragraph of its own, so a preamble does not run into the answer.
      const delta=(activeTurn.ended && activeTurn.streamed?'\n\n':'')+params.delta
      activeTurn.ended=false
      activeTurn.streamed+=delta
      activeTurn.hooks.onDelta?.(delta)
    } else if (method==='item/started' && (params.item?.type==='commandExecution'||params.item?.type==='command_execution') && typeof params.item?.command==='string') {
      activeTurn.hooks.onTool?.('$ '+unwrapShell(params.item.command),params.item.id)
    } else if (method==='item/completed' && (params.item?.type==='agentMessage'||params.item?.type==='agent_message') && typeof params.item?.text==='string') {
      if (params.item.phase==='commentary' || (activeTurn.commentary!==undefined && !params.item.phase)) {
        if (activeTurn.commentary!==params.item.text) activeTurn.hooks.onProgress?.(params.item.text)
        activeTurn.commentary=undefined
        return
      }
      activeTurn.finalText=params.item.text
      activeTurn.ended=true
      if (!activeTurn.streamed) activeTurn.hooks.onDelta?.(params.item.text)
    } else if (method==='thread/tokenUsage/updated') {
      const count=extractTokens(params.tokenUsage?.last??params.tokenUsage?.total??params.usage)
      if (count!==undefined) activeTurn.tokens=count
    } else if (method==='turn/completed') {
      clearTimeout(activeTurn.timer)
      const done=activeTurn
      activeTurn=undefined
      activeTurnId=undefined
      const status=params.turn?.status
      const errMsg=params.turn?.error?.message??(typeof params.turn?.error==='string'?params.turn.error:undefined)
      const ok=!errMsg && (!status || status==='completed')
      const detail=errMsg??(ok?'':'Turn '+status)
      done.resolve({ok,session:threadId,answer:done.finalText??done.streamed,tokens:done.tokens,
        error:ok?undefined:detail,failure:ok?undefined:classifyFailure(detail)})
    }
  })
  try {
    await request('initialize',{clientInfo:{name:'coding_fleet',title:'Coding Fleet',version:'0.3.0'},capabilities:{experimentalApi:true}},8000)
    send({method:'initialized'})
    const policy={cwd,sandbox:opts.auto?'danger-full-access':'workspace-write',approvalPolicy:opts.auto?'never':'on-request',...(agent.model?{model:agent.model}:{})}
    const opened=opts.old
      ? await request('thread/resume',{threadId:opts.old,...policy},10000)
      : await request('thread/start',policy,10000)
    threadId=opened?.thread?.id
    need(typeof threadId==='string' && threadId.length>0,'Codex app-server missing thread id')
  } catch(e) {
    lines.close()
    killGroup(child.pid)
    throw e
  }
  return {
    tool:'codex',token:opts.token,get sessionId(){return threadId},get pid(){return child.pid},get closed(){return closed},
    async turn(prompt,hooks,timeoutMs,images=[]) {
      need(!closed,'Codex live session closed')
      hooks.onSession?.(threadId!)
      return await new Promise<LiveTurnResult>((resolve)=>{
        const timer=setTimeout(()=>{
          if (!activeTurn) return
          const done=activeTurn
          activeTurn=undefined
          if (activeTurnId) send({id:++seq,method:'turn/interrupt',params:{threadId,turnId:activeTurnId}})
          done.resolve({ok:false,session:threadId,answer:done.finalText??done.streamed,tokens:done.tokens,error:'Leader turn timed out'})
        },timeoutMs)
        activeTurn={hooks,streamed:'',resolve,timer}
        request('turn/start',{threadId,input:[{type:'text',text:prompt},...images.map(({path})=>({type:'localImage',path}))]},15000).then(res=>{
          if (typeof res?.turn?.id==='string') activeTurnId=res.turn.id
        }).catch(e=>{
          if (!activeTurn) return
          clearTimeout(activeTurn.timer)
          const done=activeTurn
          activeTurn=undefined
          const detail=e instanceof Error?e.message:String(e)
          done.resolve({ok:false,session:threadId,answer:done.streamed,error:detail,failure:classifyFailure(detail)})
        })
      })
    },
    interrupt() {if (!closed && activeTurnId) send({id:++seq,method:'turn/interrupt',params:{threadId,turnId:activeTurnId}})},
    close() {closed=true;opts.signal?.removeEventListener('abort',onAbort);lines.close();try{child.stdin.end()}catch{};killGroup(child.pid)}
  }
}

async function openClaudeLive(agent:Route,cwd:string,env:NodeJS.ProcessEnv,opts:{old?:string,auto:boolean,token:string,signal?:AbortSignal}):Promise<LiveSession> {
  const binary=discover().claude
  need(binary && (!agent.binary || binary===agent.binary),'CLI unavailable or changed')
  const requested=opts.old??randomUUID()
  const args=['--print','--input-format','stream-json','--output-format','stream-json','--verbose','--include-partial-messages',
    ...(agent.model?['--model',agent.model]:[]),...(agent.effort?['--effort',agent.effort]:[]),
    ...(opts.auto?['--permission-mode','bypassPermissions']:[]),...(opts.old?['--resume',opts.old]:['--session-id',requested])]
  const child=spawn(binary,args,{cwd,env,detached:true,stdio:['pipe','pipe','pipe']})
  const onAbort=()=>killGroup(child.pid)
  opts.signal?.addEventListener('abort',onAbort,{once:true})
  let closed=false, sessionId:string|undefined=opts.old
  let activeTurn:{
    hooks:LiveHooks,streamed:string,tokens?:number,resolve:(r:LiveTurnResult)=>void,timer:NodeJS.Timeout
  }|undefined
  const cleanup=(reason:string)=>{
    if (closed) return
    closed=true
    if (activeTurn) {
      clearTimeout(activeTurn.timer)
      const done=activeTurn
      activeTurn=undefined
      done.resolve({ok:false,session:sessionId,answer:done.streamed,tokens:done.tokens,error:reason,failure:classifyFailure(reason)})
    }
  }
  child.once('error',e=>cleanup(e.message))
  child.once('exit',code=>cleanup('Claude stream-json exited ('+(code??'signal')+')'))
  child.stdin.on('error',()=>cleanup('Claude stdin closed'))
  // Give mock stubs a brief window to fail/exit before committing to the persistent path.
  await new Promise(r=>setTimeout(r,120))
  if (closed) throw Error('Claude stream-json exited during startup')
  const lines=createInterface({input:child.stdout,crlfDelay:Infinity})
  const calls=new Map<unknown,{name:string,json:string,id?:string}>()
  lines.on('line',line=>{
    let msg:Fields
    try {msg=JSON.parse(line)} catch {return}
    if (!msg || typeof msg!=='object' || !activeTurn) return
    // A CLI can echo user input. Keep image data out of the persisted event log.
    if (msg.type==='user' && Array.isArray(msg.message?.content)) {
      msg.message.content=msg.message.content.filter((part:Fields)=>part?.type!=='image')
    }
    activeTurn.hooks.onLog?.(msg)
    if (typeof msg.session_id==='string') {
      sessionId=msg.session_id
      activeTurn.hooks.onSession?.(sessionId)
    }
    if (msg.type==='stream_event') {
      const ev=msg.event
      if (ev?.type==='content_block_delta' && ev.delta?.type==='text_delta' && typeof ev.delta.text==='string') {
        activeTurn.streamed+=ev.delta.text
        activeTurn.hooks.onDelta?.(ev.delta.text)
      } else if (ev?.type==='content_block_start' && ev.content_block?.type==='tool_use' && typeof ev.content_block.name==='string') {
        // The arguments arrive in pieces after the name. Report the call once they are complete.
        calls.set(ev.index,{id:ev.content_block.id,name:ev.content_block.name,json:''})
        activeTurn.hooks.onPhase?.('calling '+ev.content_block.name)
      } else if (ev?.type==='content_block_delta' && ev.delta?.type==='input_json_delta' && typeof ev.delta.partial_json==='string') {
        const call=calls.get(ev.index)
        if (call) call.json+=ev.delta.partial_json
      } else if (ev?.type==='content_block_stop' && calls.has(ev.index)) {
        const call=calls.get(ev.index)!
        calls.delete(ev.index)
        let input:Fields|undefined
        try {input=JSON.parse(call.json)} catch {}
        activeTurn.hooks.onTool?.('$ '+toolLabel(call.name,input),call.id)
      }
    } else if (msg.type==='result') {
      clearTimeout(activeTurn.timer)
      const done=activeTurn
      activeTurn=undefined
      const tokens=extractTokens(msg.usage)
      const ok=!msg.is_error
      // On failure the result is the CLI's error notice, not the model's reply.
      const answer=ok && typeof msg.result==='string' && msg.result?msg.result:done.streamed
      const detail=ok?'':String(msg.result??msg.error??'Claude turn failed')
      done.resolve({ok,session:sessionId??requested,answer,tokens,error:ok?undefined:detail,failure:ok?undefined:classifyFailure(detail)})
    }
  })
  return {
    tool:'claude',token:opts.token,requestedId:requested,get sessionId(){return sessionId},get pid(){return child.pid},get closed(){return closed},
    async turn(prompt,hooks,timeoutMs,images=[]) {
      need(!closed,'Claude live session closed')
      const content=images.length?[{type:'text',text:prompt},...images.map(image=>({
        type:'image',source:{type:'base64',media_type:image.mimeType,data:readFileSync(image.path,'base64')}
      }))]:prompt
      return await new Promise<LiveTurnResult>((resolve)=>{
        const timer=setTimeout(()=>{
          if (!activeTurn) return
          const done=activeTurn
          activeTurn=undefined
          killGroup(child.pid)
          done.resolve({ok:false,session:sessionId,answer:done.streamed,tokens:done.tokens,error:'Leader turn timed out'})
        },timeoutMs)
        activeTurn={hooks,streamed:'',resolve,timer}
        child.stdin.write(JSON.stringify({type:'user',message:{role:'user',content}})+'\n')
      })
    },
    interrupt() {killGroup(child.pid)},
    close() {closed=true;opts.signal?.removeEventListener('abort',onAbort);lines.close();try{child.stdin.end()}catch{};killGroup(child.pid)}
  }
}

async function openAcpLive(agent:Route,cwd:string,env:NodeJS.ProcessEnv,opts:{old?:string,auto:boolean,token:string,signal?:AbortSignal}):Promise<LiveSession> {
  const adapter=adapters[agent.tool as Tool], binary=discover()[agent.tool]
  need(binary && adapter?.acp && (!agent.binary || binary===agent.binary),'ACP CLI unavailable')
  const child=spawn(binary,adapter.acp,{cwd,env:adapter.env?{...env,...adapter.env}:env,detached:true,stdio:['pipe','pipe','pipe']})
  const onAbort=()=>killGroup(child.pid)
  opts.signal?.addEventListener('abort',onAbort,{once:true})
  let closed=false, seq=0, sessionId:string|undefined, acceptsImages=false
  const pending=new Map<number,{resolve:(v:Fields)=>void,reject:(e:Error)=>void,timer:NodeJS.Timeout}>()
  let activeHooks:LiveHooks|undefined, streamed='', noticeErr:unknown
  const send=(body:Fields)=>{if(!closed && child.stdin.writable) child.stdin.write(JSON.stringify({jsonrpc:'2.0',...body})+'\n')}
  const request=(method:string,params:Fields,timeoutMs=10000)=>new Promise<Fields>((resolve,reject)=>{
    const id=++seq
    const timer=setTimeout(()=>{pending.delete(id);reject(Error('ACP timeout: '+method))},timeoutMs)
    pending.set(id,{resolve,reject,timer})
    send({id,method,params})
  })
  const cleanup=(reason:string)=>{
    if (closed) return
    closed=true
    for (const p of pending.values()) {clearTimeout(p.timer);p.reject(Error(reason))}
    pending.clear()
  }
  child.once('error',e=>cleanup(e.message))
  child.once('exit',code=>cleanup('ACP exited ('+(code??'signal')+')'))
  child.stdin.on('error',()=>cleanup('ACP stdin closed'))
  const lines=createInterface({input:child.stdout,crlfDelay:Infinity})
  lines.on('line',line=>{
    let msg:Fields
    try {msg=JSON.parse(line)} catch {return}
    if (!msg || typeof msg!=='object' || msg.jsonrpc!=='2.0') return
    if (msg.method) {
      if (msg.id!==undefined) {
        if (msg.method==='session/request_permission') {
          const allow=opts.auto?autoAllow(msg.params):undefined
          send({id:msg.id,result:{outcome:allow?{outcome:'selected',optionId:allow}:{outcome:'cancelled'}}})
        } else send({id:msg.id,error:{code:-32601,message:'Unsupported client method'}})
      } else if (msg.method==='session/update' && activeHooks) {
        const update=msg.params?.update
        if (update?.sessionUpdate==='agent_message_chunk' && update.content?.type==='text') {
          const text=String(update.content.text)
          const warned=adapter.notice?.(text)
          if (warned) noticeErr=warned
          else {
            streamed+=text
            activeHooks.onDelta?.(text)
            activeHooks.onLog?.({delta:text})
          }
        }
      }
      return
    }
    const p=pending.get(msg.id)
    if (!p) return
    pending.delete(msg.id)
    clearTimeout(p.timer)
    if (msg.error) p.reject(Error(String(msg.error.message??'ACP error')))
    else p.resolve(msg.result??{})
  })
  try {
    const init=await request('initialize',{protocolVersion:1,clientCapabilities:{}},8000)
    need(init.protocolVersion===1,'Unsupported ACP version')
    const caps=init.agentCapabilities
    acceptsImages=caps?.promptCapabilities?.image===true
    const resume=caps?.sessionCapabilities?.resume?'session/resume':caps?.loadSession?'session/load':null
    need(!opts.old || resume,'ACP resume unavailable')
    const session=await request(opts.old?resume!:'session/new',{cwd,mcpServers:[],sessionId:opts.old},10000)
    sessionId=opts.old??session?.sessionId
    need(typeof sessionId==='string' && sessionId.length>0,'Invalid ACP session')
    let config=session.configOptions
    const choices=(category:string)=>{
      const opt=config?.find((x:Fields)=>x.category===category || x.id===category)
      const legacy=!opt && category==='model' && session.models
      const values=legacy?legacy.availableModels.map((m:Fields)=>({value:m.modelId,name:m.name})):
        opt?.options?.flatMap((x:Fields)=>x.options??[x])
      return {opt,legacy,values}
    }
    for (const [category,wanted] of [['model',agent.model],['thought_level',agent.effort]] as const) {
      if (!wanted) continue
      const {opt,legacy,values}=choices(category)
      const matches=values?.filter((x:Fields)=>x.value===wanted || x.name===wanted)
      need(matches?.length===1 && typeof matches[0].value==='string','Unconfirmed ACP '+category)
      const value=matches[0].value
      if (legacy) {if (legacy.currentModelId!==value) await request('session/set_model',{sessionId,modelId:value})}
      else if (opt.currentValue!==value) config=(await request('session/set_config_option',{sessionId,configId:opt.id,value})).configOptions
    }
  } catch(e) {
    lines.close()
    killGroup(child.pid)
    throw e
  }
  return {
    tool:agent.tool,token:opts.token,get sessionId(){return sessionId},get pid(){return child.pid},get closed(){return closed},
    async turn(prompt,hooks,timeoutMs,images=[]) {
      need(!closed,'ACP live session closed')
      hooks.onSession?.(sessionId!)
      activeHooks=hooks; streamed=''; noticeErr=undefined
      try {
        const parts=acceptsImages?images.map(image=>({type:'image',mimeType:image.mimeType,data:readFileSync(image.path,'base64')})):[]
        const res=await request('session/prompt',{sessionId,prompt:[{type:'text',text:prompt},...parts]},timeoutMs)
        if (noticeErr) {
          const msg=String((noticeErr as Fields).message??noticeErr)
          return {ok:false,session:sessionId,answer:streamed,error:msg,failure:classifyFailure(msg)}
        }
        const ok=res.stopReason==='end_turn'
        return {ok,session:sessionId,answer:streamed,tokens:extractTokens(res.usage),error:ok?undefined:'Incomplete ACP turn'}
      } catch(e) {
        const detail=e instanceof Error?e.message:String(e)
        return {ok:false,session:sessionId,answer:streamed,error:detail,failure:classifyFailure(detail)}
      } finally {activeHooks=undefined}
    },
    interrupt() {killGroup(child.pid)},
    close() {closed=true;opts.signal?.removeEventListener('abort',onAbort);lines.close();try{child.stdin.end()}catch{};killGroup(child.pid)}
  }
}

export async function openLiveSession(agent:Route,cwd:string,env:NodeJS.ProcessEnv,opts:{old?:string,auto:boolean,token:string,signal?:AbortSignal}):Promise<LiveSession> {
  if (agent.tool==='codex') return openCodexLive(agent,cwd,env,opts)
  if (agent.tool==='claude') return openClaudeLive(agent,cwd,env,opts)
  if (agent.transport==='acp') return openAcpLive(agent,cwd,env,opts)
  throw Error('Live session unsupported for '+agent.tool)
}
