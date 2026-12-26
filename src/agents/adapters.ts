import type {Fields,Installed,Tool,Adapter} from '../types.ts'
// Adapter declarations own both launch flags and provider event dialects.
export function piArgs({binary,provider,model,effort}:Installed,review:boolean) {
  const args=[binary,'--print','--provider',provider,'--model',model!,'--mode','json']
  if (effort) args.push('--thinking',effort)
  if (review) args.push('--no-session','--tools','read,grep,find,ls','--no-mcp')
  return args
}

function printArgs({binary,tool,model,effort}:Installed,old:string|undefined,session:string|null,review:boolean,auto?:boolean) {
  const args=[binary]
  if (model) args.push('--model',model)
  if (effort) args.push('--effort',effort)
  if (tool==='claude') {
    // A review reads the checkout and nothing else. The person's MCP servers stay out of it, as with Pi's --no-mcp.
    if (review) args.push('--tools','Read,Grep,Glob','--strict-mcp-config')
    else args.push(old?'--resume':'--session-id',session!)
    // Headless Claude has nobody to ask, so a prompt is a refusal. Under the automatic policy it does not prompt.
    if (auto && !review) args.push('--permission-mode','bypassPermissions')
    // The init event confirms the session at startup. A final-only result loses it on a timeout or stop.
    args.push('--output-format','stream-json','--verbose')
  } else {
    if (review && tool==='gemini') args.push('--approval-mode','plan')
    if (old) args.push(tool==='agy'?'--conversation':'--resume',old)
    args.push('--output-format','stream-json')
  }
  return [...args,'-p']
}

// agy reports quota and provider failures as a one-line reply chunk, then ends the turn normally.
// Only these leads are agy's own. Other prose that mentions quota is the model's. Patterns follow
// Orca's Antigravity dialect (MIT), which tracks agy 1.5.x.
const agyQuota=/^\u26a0 (?:(?:Individual|Third-party|Weekly) quota reached|(?:5-hour|Weekly) (?:third-party )?(?:(?:usage|quota) )?limit reached|(?:Third-party (?:usage|quota)|Usage|Quota) limit reached|You have exhausted your (?:quota|capacity) on this model|Your organization's prepaid balance is insufficient|Your usage limit has been reached|Your AI credits balance is too low to continue)\b/
const agyFailure=/^\u26a0 (?:(?:agent executor error|failed to construct executor|request failed \(code [45]\d{2}\)|request failed with status [45]\d{2}):|request failed with empty body \(code [45]\d{2}\)$|(?:[A-Z_]{5,}) \(code \d{1,3}\)|There was a network issue connecting to the server)/
function agyNotice(text:string) {
  const line=text.trim()
  if (text.length>2048 || line.includes('\n')) return
  if (agyQuota.test(line)) return {code:'quota_exhausted',message:line}
  if (/^\u26a0 UNAUTHENTICATED \(code /.test(line)) return {code:'unauthenticated',message:line}
  if (agyFailure.test(line)) return {message:line}
}

export const adapters:Record<Tool,Adapter>={
  codex:{
    vendor:'openai',modelHint:/^(gpt-|codex|o[134]\b)/i,resume:'exec resume',terminal:true,effort:true,
    launch({binary,model,effort},old,session,review,auto) {
      const args=[binary,'exec','--sandbox',review?'read-only':auto?'danger-full-access':'workspace-write']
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
      if (e.type==='system' && e.subtype==='init') return {sid:e.session_id,actual:e.model}
      // Claude counts cached input apart from input_tokens. The other CLIs count it as input, so it is added here.
      const u=e.usage, usage=u && {...u,input_tokens:(u.input_tokens??0)+(u.cache_creation_input_tokens??0)+(u.cache_read_input_tokens??0)}
      if (e.type==='result') return {sid:e.session_id,usage,answer:e.result,
        ok:e.is_error===false || (!e.is_error && e.subtype==='success'),error:e.is_error?e.error:undefined}
    }
  },
  gemini:{
    vendor:'google',modelHint:/^gemini-/i,resume:'--resume',terminal:true,launch:printArgs,
    // Orca's launch: no browser sign-in from a headless child, and prompts instead of a bypass mode.
    acp:['--acp','--approval-mode','default'],env:{NO_BROWSER:'true'},
    event(e) {
      if (e.type==='init') return {sid:e.session_id}
      if (e.type==='message' && e.role==='assistant') return {delta:e.content}
      if (e.type==='result') return {usage:e.stats,ok:e.status==='success',error:e.error}
    }
  },
  agy:{
    catalog:['models'],
    vendor:'google',modelHint:/^gemini[ -]/i,modelPattern:/^gemini/i,resume:'--conversation',effort:true,terminal:true,launch:printArgs,acp:['acp'],acpDefault:true,notice:agyNotice,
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
