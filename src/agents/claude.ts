import {createInterface} from 'node:readline'
import {spawn,spawnSync} from 'node:child_process'
import {killGroup,classifyFailure,extractTokens,type LiveTurnResult,type LiveHooks,type OpenLive} from './stream.ts'
import fs,{readFileSync} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {need} from '../governance/git.ts'
import type {Adapter,Fields} from '../types.ts'

function claudeActive(binary:string,root:string,id:string) {
  if (!['sessions','jobs'].some(d=>fs.existsSync(path.join(root,d)))) return false
  const result=spawnSync(binary,['agents','--json'],{cwd:os.homedir(),encoding:'utf8',timeout:3000,killSignal:'SIGKILL'})
  let rows
  try {rows=JSON.parse(result.stdout)} catch {}
  need(result.status===0 && Array.isArray(rows),'Cannot verify active Claude sessions. Check claude agents --json before resuming.')
  return rows.some(row=>row?.sessionId===id && (row.pid || row.state==='working' || row.state==='blocked'))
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


const openLive:OpenLive=async (agent,cwd,env,opts)=>{
  const {binary}=agent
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

export const claude:Adapter={
  auth:{
    check:()=>['auth','status','--json'],
    parse(code,out) {
      const status=JSON.parse(out)
      return code===0 && status.loggedIn===true?'Signed in':status.loggedIn===false?'Signed out':'Unknown'
    },
    args:action=>['auth',action]
  },
  modelHints:()=>['sonnet','opus','haiku'].map(model=>({provider:'anthropic',model})),
  openLive,
  session:{attach:'--resume',autoOpen:true,aliases:['-r','--session-id'],active:claudeActive,
    storage:home=>process.env.CLAUDE_CONFIG_DIR || path.join(home,'.claude'),
    fork:id=>['--resume',id,'--fork-session']},
  vendor:'anthropic',modelHint:/^(claude|opus|sonnet|haiku)/i,resume:'--resume',effort:true,assign:true,terminal:true,
  launch({binary,model,effort},old,session,review,auto) {
    const args=[binary]
    if (model) args.push('--model',model)
    if (effort) args.push('--effort',effort)
    // A review reads the checkout and nothing else. The person's MCP servers stay out of it, as with Pi's --no-mcp.
    if (review) args.push('--tools','Read,Grep,Glob','--strict-mcp-config')
    else args.push(old?'--resume':'--session-id',session!)
    // Headless Claude has nobody to ask, so a prompt is a refusal. Under the automatic policy it does not prompt.
    if (auto && !review) args.push('--permission-mode','bypassPermissions')
    // The init event confirms the session at startup. A final-only result loses it on a timeout or stop.
    args.push('--output-format','stream-json','--verbose')
    return [...args,'-p']
  },
  event(e) {
    if (e.type==='system' && e.subtype==='init') return {sid:e.session_id,actual:e.model}
    // Claude counts cached input apart from input_tokens. The other CLIs count it as input, so it is added here.
    const u=e.usage, usage=u && {...u,input_tokens:(u.input_tokens??0)+(u.cache_creation_input_tokens??0)+(u.cache_read_input_tokens??0)}
    if (e.type==='result') return {sid:e.session_id,usage,answer:e.result,
      ok:e.is_error===false || (!e.is_error && e.subtype==='success'),error:e.is_error?e.error:undefined}
  }
}
