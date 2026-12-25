import fs from 'node:fs'
import path from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import type {Fields,Fleet,Run,Tool} from '../types.ts'
import {adapters} from '../agents/adapters.ts'
import {toolLabel} from '../agents/live.ts'
import {need} from '../governance/git.ts'
import {read,task} from '../store/store.ts'
import {clean} from '../tui/format.ts'

function attempt(dir:string,name:string) {
  const s=read(dir)
  const owner=name==='review'?s.audits.at(-1):name==='leader'?s.leader:task(s,name)
  const run:Run|undefined=name==='review'?owner?.run:owner?.runs.at(-1)
  need(run?.log,'No managed log')
  return {run,running:owner.state==='running',pid:run.owner??owner.owner}
}

function describe(line:string,run:Run) {
  try {
    const e=JSON.parse(line)
    const event=run.acp?e:adapters[run.agent?.tool as Tool]?.event?.(e)
    const label=e.type??e.event??(event?.ok===true?'completed':event?.ok===false?'failed':'update')
    const cmd=e.item?.type==='command_execution' && typeof e.item.command==='string'?'$ '+e.item.command:undefined
    const body=event?.answer??event?.delta??event?.error?.message??event?.error??cmd??e.item?.type??event?.sid
    return [label,typeof body==='string'?body:''].join(' ').trim()
  } catch {return '[incomplete or invalid event omitted]'}
}

function unwrapShell(cmd:string) {
  const m=/^\/(?:usr\/)?bin\/(?:z|ba)?sh\s+-[a-z]*c\s+(['"])([\s\S]*)\1$/.exec(cmd.trim())
  return m?m[2]:cmd.trim()
}

export function progressLine(line:string,run:Run):{icon:string,tone:number,text:string}|undefined {
  try {
    const e=JSON.parse(line)
    if (e.type==='item.started' && e.item?.type==='command_execution' && typeof e.item.command==='string')
      return {icon:'$',tone:36,text:unwrapShell(e.item.command)}
    if (e.type==='item.completed' && e.item?.type==='agent_message' && typeof e.item.text==='string' && e.item.phase!=='final_answer')
      return {icon:'·',tone:2,text:e.item.text}
    if (e.type==='assistant' && Array.isArray(e.message?.content)) {
      const tool=e.message.content.find((b:Fields)=>b?.type==='tool_use')
      if (tool?.name) return {icon:'$',tone:36,text:toolLabel(tool.name,tool.input)}
      const text=e.message.content.find((b:Fields)=>b?.type==='text' && typeof b.text==='string')
      if (text) return {icon:'·',tone:2,text:text.text}
    }
    if (run.acp && typeof e.sid==='string') return {icon:'·',tone:2,text:'session '+e.sid}
  } catch {}
}

const activityCache=new Map<string,{size:number,mtimeMs:number,lines:string[]}>()
export function liveActivity(s:Fleet,name:string,limit=8):string[] {
  const owner=name==='review'?s.audits.at(-1):name==='leader'?s.leader:s.tasks.find(t=>t.id===name)
  const run:Run|undefined=name==='review'?owner?.run:owner?.runs?.at(-1)
  if (!run?.log || !fs.existsSync(run.log)) return []
  try {
    const {size,mtimeMs}=fs.statSync(run.log)
    const hit=activityCache.get(run.log)
    if (hit && hit.size===size && hit.mtimeMs===mtimeMs) return hit.lines.slice(-limit)
    const fd=fs.openSync(run.log,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW)
    try {
      const start=Math.max(0,size-65536)
      const buf=Buffer.alloc(size-start)
      fs.readSync(fd,buf,0,buf.length,start)
      const text=buf.toString('utf8')
      const raw=(start?text.slice(text.indexOf('\n')+1):text).split('\n')
      const lines:string[]=[]
      for (const line of raw) {
        const step=progressLine(line,run)
        // A live turn logs a tool call twice: as it starts and in the finished message.
        const text=step && step.icon+' '+clean(step.text)
        if (text && text!==lines.at(-1)) lines.push(text)
      }
      activityCache.delete(run.log)
      activityCache.set(run.log,{size,mtimeMs,lines:lines.slice(-40)})
      if (activityCache.size>32) activityCache.delete(activityCache.keys().next().value!)
      return lines.slice(-limit)
    } finally {fs.closeSync(fd)}
  } catch { return [] }
}

// A background reservation precedes both the worker record and its output files.
async function awaitSource(dir:string,name:string,a:Fields) {
  const until=Date.now()+5000
  let expected:string|undefined
  for (;;) {
    const s=read(dir)
    const owner=name==='review'?s.audits.at(-1):name==='leader'?s.leader:task(s,name)
    const run=name==='review'?owner?.run:owner?.runs.at(-1)
    const id=owner?.dispatch?.id??(name==='review'?owner?.id:run?.id)
    need(id && (!expected || id===expected),'No managed log or dispatch changed')
    expected=id
    if (!owner.dispatch && run?.log && fs.existsSync(run.log+(a.stderr?'.err':''))) return id
    need(owner.dispatch || owner.state==='running','No managed log')
    need(Date.now()<until,'Log not ready. Check fleet status before retrying.')
    await wait(80)
  }
}

function open(dir:string,name:string,a:Fields,expected?:string) {
  const {run,running}=attempt(dir,name)
  need(!expected || run.id===expected,'Dispatch changed')
  const file=run.log+(a.stderr?'.err':'')
  need(path.dirname(fs.realpathSync(file))===dir,'Invalid log path')
  const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW)
  const buf=Buffer.alloc(65536)
  let offset=Math.max(0,fs.fstatSync(fd).size-buf.length)
  let pending=Buffer.alloc(0), truncated=false
  if (offset) {
    fs.readSync(fd,buf,0,1,offset-1)
    truncated=buf[0]!==10
  }
  function batch(final:boolean,initial=false) {
    const n=fs.readSync(fd,buf,0,buf.length,offset)
    offset+=n
    const bytes=Buffer.concat([pending,buf.subarray(0,n)])
    const end=final && (initial || !n)?bytes.length:bytes.lastIndexOf(10)+1
    const lines=end?bytes.subarray(0,end).toString().replace(/\n$/,'').split('\n'):[]
    const clipped=truncated
    truncated=(!end && truncated) || bytes.length-end>buf.length
    pending=bytes.subarray(Math.max(end,bytes.length-buf.length))
    return {n,lines:lines.map((line,i)=>{
      if (a.raw || a.stderr) return clean(line)
      return clipped && !i?'[truncated event omitted]':clean(describe(line,run))
    })}
  }
  function initial() {
    const {lines}=batch(!a.follow || !running,true)
    return lines.slice(-(a.tail??100))
  }
  return {fd,run,batch,initial}
}

export function recent(dir:string,name:string,a:Fields={}) {
  const log=open(dir,name,a)
  try {return log.initial().join('\n')} finally {fs.closeSync(log.fd)}
}

export async function follow(dir:string,name:string,a:Fields,write:(line:string)=>void) {
  const log=open(dir,name,a,await awaitSource(dir,name,a))
  try {
    log.initial().forEach(write)
    for (;;) {
      const {run,running,pid}=attempt(dir,name)
      let done=!running || run.id!==log.run.id
      if (!done && pid) {
        try {process.kill(pid,0)} catch(e) {done=(e as NodeJS.ErrnoException).code==='ESRCH'}
      }
      const {n,lines}=log.batch(done)
      lines.forEach(write)
      if (!n && done) return
      if (!n) await wait(300)
    }
  } finally {fs.closeSync(log.fd)}
}
