import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {spawn} from 'node:child_process'
import {need,text} from '../governance/git.mjs'

const direct = {codex:'openai',claude:'anthropic',gemini:'google',agy:'google'}
const tools = [...Object.keys(direct),'pi','opencode']
const aliases = new Map(Object.entries({'openai-codex':'openai','google-vertex':'google',
  'google-gemini-cli':'google',glm:'zhipuai',zai:'zhipuai',kimi:'moonshotai','kimi-coding':'moonshotai'}))
const token = /^[a-z0-9][a-z0-9_.-]{0,80}$/
export function vendorList(value) {
  if (value===undefined) return []
  const ids=value.split(',').map(v=>v.trim().toLowerCase())
  need(ids.every(v=>token.test(v)),'Use comma-separated vendor IDs')
  return [...new Set(ids.map(v=>aliases.get(v)??(tools.includes(v)?direct[v]:null)??v))]
}

export function discover() {
  const found = {}
  for (const name of tools) {
    for (const dir of (process.env.PATH??'').split(':').filter(path.isAbsolute)) {
      const bin=path.join(dir,name)
      try {
        fs.accessSync(bin,fs.constants.X_OK)
        if (fs.statSync(bin).isFile()) {found[name]=bin; break}
      } catch {}
    }
  }
  return found
}

export function route(input) {
  const {tool,provider,model,effort}=input??{}
  need(tools.includes(tool)||tool==='native','Unknown agent tool')
  const id = direct[tool] ?? provider
  need(typeof id==='string' && token.test(id) && (!provider || id===provider),'Invalid agent provider')
  const vendor=aliases.get(id)??id
  if (model!==undefined) need(text(model) && /^[\w][\w.:/@+() -]{0,127}$/.test(model),'Invalid model')
  if (tool==='agy') need(/^gemini/i.test(model??''),'Select a Gemini model from agy models')
  if (['pi','opencode'].includes(tool)) need(model,'A confirmed backend model is required')
  if (effort!==undefined) need(!['gemini','opencode'].includes(tool) && ['minimal','low','medium','high','xhigh'].includes(effort),'Unsupported effort')
  const binary=discover()[tool]
  need(binary || tool==='native','Missing CLI: '+tool)
  return {tool,provider:id,vendor,model,effort,binary}
}

export function identified(run) {
  return !!run?.session && (run.resuming
    ? run.evidence==='confirmed' && run.requested===run.session
    : run.evidence==='observed' && (!run.requested || run.requested===run.session))
}

export function piArgs({binary,provider,model,effort},review) {
  const args=[binary,'--print','--provider',provider,'--model',model,'--mode','json']
  if (effort) args.push('--thinking',effort)
  if (review) args.push('--no-session','--tools','read,grep,find,ls','--no-mcp')
  return args
}

export function invocation(agent, previous, review=false) {
  const {tool,provider,model,effort,binary}=agent
  need(binary && discover()[tool]===binary,'CLI unavailable or changed')
  const old=previous?.session
  if (previous) need(identified(previous),'Missing or mismatched session evidence')
  const session=old ?? (!review && ['claude','pi'].includes(tool)?randomUUID():null)
  const argv=tool==='pi'?piArgs(agent,review):[binary]
  if (tool==='codex') {
    argv.push('exec')
    argv.push('--sandbox',review?'read-only':'workspace-write')
    if (old) argv.push('resume')
    if (effort) argv.push('-c','model_reasoning_effort='+JSON.stringify(effort))
    if (model) argv.push('--model',model)
    argv.push('--json')
    if (old) argv.push(old)
  } else if (tool==='pi') {
    if (!review) argv.push(old?'--session':'--session-id',session)
  } else if (tool==='opencode') {
    argv.push('run','--model',provider+'/'+model,'--format','json')
    if (old) argv.push('--session',old)
  } else {
    if (model) argv.push('--model',model)
    if (effort) argv.push('--effort',effort)
    if (tool==='claude') {
      if (review) argv.push('--tools','Read,Grep,Glob')
      else argv.push(old?'--resume':'--session-id',session)
      argv.push('--output-format','json')
    } else {
      if (review && tool==='gemini') argv.push('--approval-mode','plan')
      if (old) argv.push(tool==='agy'?'--conversation':'--resume',old)
      argv.push('--output-format','stream-json')
    }
    argv.push('-p')
  }
  return {argv,session,requested:session,resuming:!!old,evidence:session?'requested':'unknown'}
}

// Match only a provider failure envelope. Generic 429s and assistant text are ambiguous.
function accessFailure(error) {
  const detail=typeof error==='string'?error:error?.code??error?.message??''
  if (/\b(?:unauthenticated|authentication_error|(?:login|session|token|credentials?)[ _-](?:has |have )?expired|invalid_grant|please (?:log|sign) in again)\b/i.test(detail)) return 'login_required'
  if (/\b(?:quota[ _-](?:has been |is )?(?:exhausted|exceeded|depleted)|insufficient[ _-]quota|out of quota|exhausted (?:your |the )?(?:model )?quota)\b/i.test(detail)) return 'quota_exhausted'
}

export function observe(tool,run) {
  const seen=new Set()
  let total, answer='', success=false
  if (!fs.existsSync(run.log)) return ''
  for (const line of fs.readFileSync(run.log,'utf8').split('\n')) {
    let e
    try { e=JSON.parse(line) } catch { continue }
    if (!e || typeof e!=='object') continue
    let sid, usage
    if (tool==='codex') {
      if (e.type==='turn.failed') run.failure=accessFailure(e.error)
      if (e.type==='thread.started') sid=e.thread_id
      if (e.type==='turn.completed') usage=e.usage
      if (e.type==='item.completed' && e.item?.type==='agent_message') answer=e.item.text
    } else if (tool==='agy') {
      if (e.event==='init') sid=e.conversation_id
      if (e.event==='result') {
        sid=e.result?.conversation_id
        usage=e.result?.usage
        answer=e.result?.response
        success=e.result?.status==='SUCCESS'
        run.failure=e.result?.status==='ERROR'?accessFailure(e.result.error):undefined
      }
    } else if (tool==='claude' && e.type==='result') {
      if (e.is_error) run.failure=accessFailure(e.error)
      sid=e.session_id
      answer=e.result
      usage=e.usage
      success=e.is_error===false || (!e.is_error && e.subtype==='success')
    } else if (tool==='pi') {
      if (e.type==='session') sid=e.id
      if (e.type==='message_end' && e.message?.role==='assistant') {
        const m=e.message
        usage=m.usage
        run.actual=m.provider+'/'+m.model
        answer=m.content?.filter(x=>x.type==='text').map(x=>x.text).join('')
        success=!['error','aborted'].includes(m.stopReason)
        run.failure=m.stopReason==='error'?accessFailure(m.errorMessage):undefined
      }
    } else if (tool==='gemini') {
      if (e.type==='init') sid=e.session_id
      if (e.type==='message' && e.role==='assistant') answer+=e.content
      if (e.type==='result') {usage=e.stats; success=e.status==='success'}
    } else if (tool==='opencode') {
      sid=e.sessionID
      if (e.type==='text') answer+=e.part?.text??''
      if (e.type==='step_finish') usage=e.part?.tokens
    }
    if (typeof sid==='string' && (tool==='opencode'? /^ses_[\w-]+$/ : /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i).test(sid)) seen.add(sid)
    if (usage) {
      const input=usage.input_tokens??usage.input, output=usage.output_tokens??usage.output
      const count=usage.total_tokens??usage.totalTokens??usage.total??(input+output)
      if (Number.isSafeInteger(count) && count>=0) total=(total??0)+count
    }
  }
  run.tokens=total
  if (seen.size>1 || (seen.size && run.requested && !seen.has(run.requested))) run.evidence='mismatch'
  else if (seen.size) {
    run.session=[...seen][0]
    run.evidence=run.resuming?'confirmed':'observed'
  } else if (run.resuming) run.evidence='unverified'
  if (['agy','claude','gemini','pi'].includes(tool)) run.success=success
  return answer
}

// Only the process that spawned a group can stop it. Never kill a PID read from disk.
export async function execute(argv,cwd,log,seconds,onStart=()=>{},env=process.env) {
  const out=fs.openSync(log,'wx',0o600)
  let err,child,timer,watch,reason
  function stop(why) {
    if (reason || !child?.pid) return
    reason=why
    try { process.kill(-child.pid,'SIGKILL') } catch (e) { if(e.code!=='ESRCH') throw e }
  }
  const interrupt=()=>stop('interrupted')
  try {
    err=fs.openSync(log+'.err','wx',0o600)
    child=spawn(argv[0],argv.slice(1),{cwd,env,detached:true,stdio:['ignore',out,err]})
    const done=new Promise((resolve,reject)=>{
      child.once('error',reject)
      child.once('exit',code=>resolve({code,state:reason??(code===0?'passed':'failed')}))
    })
    if (child.pid) onStart(child.pid)
    for (const sig of ['SIGINT','SIGTERM','SIGHUP']) process.once(sig,interrupt)
    timer=setTimeout(()=>stop('timed_out'),seconds*1000)
    watch=setInterval(()=>{ if(fs.existsSync(log+'.stop')) interrupt() },300)
    return await done
  } catch(e) {
    interrupt()
    throw e
  } finally {
    clearTimeout(timer)
    clearInterval(watch)
    for (const sig of ['SIGINT','SIGTERM','SIGHUP']) process.off(sig,interrupt)
    fs.closeSync(out)
    if (err!==undefined) fs.closeSync(err)
  }
}
