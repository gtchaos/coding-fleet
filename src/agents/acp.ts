import type {Fields,AcpOptions} from '../types.ts'
import {createInterface} from 'node:readline'
import {need} from '../governance/git.ts'

// One ACP v1 turn per supervised process. Only this turn can request permission.
export async function converse(child:import('node:child_process').ChildProcess,cwd:string,options:AcpOptions,prompt:string,emit:(event:Fields)=>void,permit?:(request:Fields,withdrawn:AbortSignal)=>Promise<string|undefined>) {
  need(child.stdout && child.stdin,"Missing ACP pipes")
  const lines=createInterface({input:child.stdout,crlfDelay:Infinity})
  const input=lines[Symbol.asyncIterator]()
  let seq=0,sessionId:string|undefined,denied=false,broken:Error|undefined,latestUsage:Fields|undefined
  // Permission requests are answered one at a time, in order, while the agent's other frames keep flowing.
  // The agent can withdraw one with $/cancel_request before it is answered.
  const open=new Map<unknown,AbortController>()
  let answers=Promise.resolve()
  function ask(id:unknown,params:Fields) {
    if (open.has(id)) return
    const withdrawn=new AbortController()
    open.set(id,withdrawn)
    answers=answers.then(async()=>{
      const optionId=withdrawn.signal.aborted?undefined:await permit?.(params,withdrawn.signal)
      open.delete(id)
      if (withdrawn.signal.aborted) send({id,error:{code:-32800,message:'Request cancelled'}})
      else if (optionId) send({id,result:{outcome:{outcome:'selected',optionId}}})
      else {
        denied=true
        send({id,result:{outcome:{outcome:'cancelled'}}})
      }
    }).catch(e=>{
      broken??=e instanceof Error?e:Error(String(e))
      lines.close()
    })
  }
  const send=(body:Fields)=>child.stdin!.write(JSON.stringify({jsonrpc:'2.0',...body})+'\n')
  child.stdin.on('error',()=>lines.close())
  async function call(method:string,params:Fields) {
    const id=++seq
    send({id,method,params})
    for (;;) {
      const {value,done}=await input.next()
      if (broken) throw broken
      need(!done,'ACP closed before reply')
      // An agent may print a banner, a warning or its own log line on stdout. Only protocol frames count.
      let msg:Fields
      try {msg=JSON.parse(value)} catch {continue}
      if (!msg || typeof msg!=='object' || msg.jsonrpc!=='2.0') continue
      if (msg.method) {
        if (msg.id!==undefined) {
          if (msg.method==='session/request_permission') {
            need(method==='session/prompt' && sessionId && msg.params?.sessionId===sessionId,'ACP permission session mismatch')
            ask(msg.id,msg.params)
          } else send({id:msg.id,error:{code:-32601,message:'Unsupported client method'}})
        } else if (msg.method==='$/cancel_request') open.get(msg.params?.requestId)?.abort()
        else if (msg.method==='session/update') {
          const sid=msg.params?.sessionId, update=msg.params?.update
          need(sid===(sessionId??options.old),'ACP session mismatch')
          // session/load replays history. Never count it as output from this turn.
          if (method==='session/prompt' && update && typeof update==='object') {
            if (update.sessionUpdate==='agent_message_chunk' && update.content?.type==='text') emit({delta:update.content.text})
            else if (update.sessionUpdate==='usage_update') {
              const used=update.used??update.usage?.totalTokens??update.usage?.total_tokens
              if (Number.isSafeInteger(used) && used>=0) latestUsage={totalTokens:used}
            }
          }
        }
        continue
      }
      need(msg.id===id,'Unexpected ACP response')
      if (msg.error) {
        // Agents report a lost login as -32000, as HTTP 401 or only in the error's data.
        let data=''
        try {data=typeof msg.error.data==='string'?msg.error.data:JSON.stringify(msg.error.data??'')} catch {data=''}
        const detail=String(msg.error.message??'')+' '+data.slice(0,2000)
        const error=msg.error.code===-32000 || msg.error.code===401 || /^Authentication required\b|\bunauthori[sz]ed\b|\bunauthenticated\b/i.test(detail)?'unauthenticated':
          msg.error.code===429 || /\bRESOURCE_EXHAUSTED\b|\bquota (?:exceeded|exhausted)\b/i.test(detail)?{code:'quota_exhausted',message:detail.trim().slice(0,500)}:msg.error.message
        emit({ok:false,error})
        throw Error('ACP request failed: '+method)
      }
      // Abort any permission request abandoned by an early reply, then let the queue finish cleanup.
      for (const withdrawn of open.values()) withdrawn.abort()
      await answers
      if (broken) throw broken
      need(!denied,'ACP permission requires manual intervention')
      return msg.result
    }
  }
  try {
    const init=await call('initialize',{protocolVersion:1,clientCapabilities:{}})
    need(init.protocolVersion===1,'Unsupported ACP version')
    const caps=init.agentCapabilities
    const resume=caps?.sessionCapabilities?.resume?'session/resume':caps?.loadSession?'session/load':null
    if (options.probe) return emit({protocolVersion:1,resume})
    const {old,model,effort}=options
    need(!old || resume,'ACP resume unavailable')
    const session=await call(old?resume!:'session/new',{cwd,mcpServers:[],sessionId:old})
    sessionId=old??session?.sessionId
    need(typeof sessionId==='string' && /^[^\s\x00-\x1f]{1,256}$/.test(sessionId) &&
      (!session?.sessionId || session.sessionId===sessionId),'Invalid ACP session')
    if (!options.catalog) emit({sid:sessionId})
    let config=session.configOptions
    function choices(category:string) {
      const opt=config?.find((x:Fields)=>x.category===category || x.id===category)
      const legacy=!opt && category==='model' && session.models
      const values=legacy?legacy.availableModels.map((m:Fields)=>({value:m.modelId,name:m.name})):
        opt?.options?.flatMap((x:Fields)=>x.options??[x])
      return {opt,legacy,values}
    }
    if (options.catalog) return emit({models:choices('model').values??[]})
    for (const [category,wanted] of [['model',model],['thought_level',effort]] as const) {
      if (!wanted) continue
      const {opt,legacy,values}=choices(category)
      const matches=values?.filter((x:Fields)=>x.value===wanted || x.name===wanted)
      need(matches?.length===1 && typeof matches[0].value==='string','Unconfirmed ACP '+category)
      const value=matches[0].value
      if (legacy) {
        if (legacy.currentModelId!==value) await call('session/set_model',{sessionId,modelId:value})
      } else if (opt.currentValue!==value) {
        config=(await call('session/set_config_option',{sessionId,configId:opt.id,value})).configOptions
        need(config.some((x:Fields)=>x.id===opt.id && x.currentValue===value),'ACP setting rejected')
      }
    }
    const result=await call('session/prompt',{sessionId,prompt:[{type:'text',text:prompt}]})
    need(result.stopReason==='end_turn','Incomplete ACP turn')
    emit({ok:true,usage:result.usage??latestUsage})
  } finally {
    for (const withdrawn of open.values()) withdrawn.abort()
    lines.close()
  }
}
