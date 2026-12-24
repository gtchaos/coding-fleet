import type {Fields,Installed,Tool,Adapter} from '../types.ts'
// Adapter declarations own both launch flags and provider event dialects.
export function piArgs({binary,provider,model,effort}:Installed,review:boolean) {
  const args=[binary,'--print','--provider',provider,'--model',model!,'--mode','json']
  if (effort) args.push('--thinking',effort)
  if (review) args.push('--no-session','--tools','read,grep,find,ls','--no-mcp')
  return args
}

function printArgs({binary,tool,model,effort}:Installed,old:string|undefined,session:string|null,review:boolean) {
  const args=[binary]
  if (model) args.push('--model',model)
  if (effort) args.push('--effort',effort)
  if (tool==='claude') {
    if (review) args.push('--tools','Read,Grep,Glob')
    else args.push(old?'--resume':'--session-id',session!)
    // The init event confirms the session at startup. A final-only result loses it on a timeout or stop.
    args.push('--output-format','stream-json','--verbose')
  } else {
    if (review && tool==='gemini') args.push('--approval-mode','plan')
    if (old) args.push(tool==='agy'?'--conversation':'--resume',old)
    args.push('--output-format','stream-json')
  }
  return [...args,'-p']
}

export const adapters:Record<Tool,Adapter>={
  codex:{
    vendor:'openai',modelHint:/^(gpt-|codex|o[134]\b)/i,resume:'exec resume',terminal:true,effort:true,
    launch({binary,model,effort},old,session,review) {
      const args=[binary,'exec','--sandbox',review?'read-only':'workspace-write']
      if (old) args.push('resume')
      if (effort) args.push('-c','model_reasoning_effort='+JSON.stringify(effort))
      if (model) args.push('--model',model)
      args.push('--json')
      if (old) args.push(old)
      return args
    },
    event(e) {
      if (e.type==='turn.failed') return {ok:false,error:e.error}
      if (e.type==='thread.started') return {sid:e.thread_id}
      if (e.type==='turn.completed') return {ok:true,usage:e.usage}
      if (e.type==='item.completed' && e.item?.type==='agent_message') return {answer:e.item.text}
    }
  },
  claude:{
    vendor:'anthropic',modelHint:/^(claude|opus|sonnet|haiku)/i,resume:'--resume',effort:true,assign:true,terminal:true,launch:printArgs,
    event(e) {
      if (e.type==='system' && e.subtype==='init') return {sid:e.session_id}
      if (e.type==='result') return {sid:e.session_id,usage:e.usage,answer:e.result,
        ok:e.is_error===false || (!e.is_error && e.subtype==='success'),error:e.is_error?e.error:undefined}
    }
  },
  gemini:{
    vendor:'google',modelHint:/^gemini-/i,resume:'--resume',terminal:true,launch:printArgs,
    event(e) {
      if (e.type==='init') return {sid:e.session_id}
      if (e.type==='message' && e.role==='assistant') return {delta:e.content}
      if (e.type==='result') return {usage:e.stats,ok:e.status==='success',error:e.error}
    }
  },
  agy:{
    catalog:['models'],
    vendor:'google',modelHint:/^gemini[ -]/i,modelPattern:/^gemini/i,resume:'--conversation',effort:true,terminal:true,launch:printArgs,acp:['acp'],
    event(e) {
      if (e.event==='init') return {sid:e.conversation_id}
      if (e.event==='result') {
        const r=e.result
        return {sid:r?.conversation_id,usage:r?.usage,answer:r?.response,ok:r?.status==='SUCCESS',
          error:r?.status==='ERROR'?r.error:undefined}
      }
    }
  },
  pi:{
    catalog:['--list-models'],
    resume:'--session',effort:true,assign:true,terminal:true,
    launch(agent,old,session,review) {
      const args=piArgs(agent,review)
      if (!review) args.push(old?'--session':'--session-id',session!)
      return args
    },
    event(e) {
      if (e.type==='session') return {sid:e.id}
      if (e.type==='message_end' && e.message?.role==='assistant') {
        const m=e.message
        return {usage:m.usage,actual:m.provider+'/'+m.model,ok:m.stopReason==='toolUse'?undefined:m.stopReason==='stop',
          error:m.stopReason==='error'?m.errorMessage:undefined,
          answer:m.content?.filter((x:Fields)=>x.type==='text').map((x:Fields)=>x.text).join('')}
      }
    }
  },
  opencode:{
    catalog:['models'],
    resume:'--session',
    launch({binary,provider,model},old) {
      const args=[binary,'run','--model',provider+'/'+model,'--format','json']
      if (old) args.push('--session',old)
      return args
    },
    event(e) {
      if (e.type==='error') return {sid:e.sessionID,ok:false,error:e.error}
      return {sid:e.sessionID,delta:e.type==='text'?e.part?.text:undefined,usage:e.type==='step_finish'?e.part?.tokens:undefined}
    }
  },
  // ACP-only agents. Launch arguments follow each CLI's documented ACP entry point.
  kimi:{vendor:'moonshotai',modelHint:/^kimi/i,resume:'acp',acp:['acp'],env:{KIMI_CODE_NO_AUTO_UPDATE:'1'}},
  qwen:{vendor:'alibaba',modelHint:/^qwen/i,resume:'acp',acp:['--acp']},
  cursor:{vendor:'cursor',command:'cursor-agent',resume:'acp',acp:['--disable-auto-update','acp']}
}
