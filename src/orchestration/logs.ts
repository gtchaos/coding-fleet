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

// What a log shows an agent doing: a tool it called, or what it said on the way.
const called=(text:string)=>({icon:'$',tone:36,text,tool:true}), said=(text:string)=>({icon:'·',tone:2,text,tool:false})
export function progressLine(line:string,run:Run):ReturnType<typeof called>|undefined {
  try {
    const e=JSON.parse(line)
    if (e.type==='item.started' && e.item?.type==='command_execution' && typeof e.item.command==='string')
      return called(unwrapShell(e.item.command))
    if (e.type==='item.completed' && e.item?.type==='agent_message' && typeof e.item.text==='string' && e.item.phase!=='final_answer')
      return said(e.item.text)
    if (e.type==='assistant' && Array.isArray(e.message?.content)) {
      const tool=e.message.content.find((b:Fields)=>b?.type==='tool_use')
      if (tool?.name) return called(toolLabel(tool.name,tool.input))
      const text=e.message.content.find((b:Fields)=>b?.type==='text' && typeof b.text==='string')
      if (text) return said(text.text)
    }
    if (run.acp && typeof e.sid==='string') return said('session '+e.sid)
  } catch {}
}

interface Step {tool:boolean,line:string}
// What each log has shown so far. Reading goes on from where it stopped, so a log is read once however long it is
// and however often it is asked about, and a finished turn keeps every step it took. A log read after its run
// ended has nothing more coming: it is not opened again, and its last write is when the run's work ended.
interface Trail {steps:Step[],ended?:number}
const followed=new Map<string,Trail & {offset:number,rest:Buffer}>()
const none:Trail={steps:[]}
function trail(run:Run|undefined):Trail {
  if (!run?.log) return none
  const known=followed.get(run.log)
  if (known?.ended!==undefined) return known
  try {
    const fd=fs.openSync(run.log,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW)
    try {
      const {size,mtimeMs}=fs.fstatSync(fd)
      let seen=followed.get(run.log)
      // A log that shrank is another log under the same name.
      if (!seen || size<seen.offset) {
        followed.delete(run.log)
        followed.set(run.log,seen={offset:0,rest:Buffer.alloc(0),steps:[]})
        if (followed.size>256) followed.delete(followed.keys().next().value!)
      }
      const add=(list:Step[],line:string)=>{
        const step=progressLine(line,run)
        if (!step) return
        const text=step.icon+' '+clean(step.text)
        // A live turn logs a tool call twice: as it starts and in the finished message.
        if (text!==list.at(-1)?.line) list.push({tool:step.tool,line:text})
      }
      const chunk=Buffer.alloc(Math.min(size-seen.offset,1<<20))
      while (seen.offset<size) {
        const n=fs.readSync(fd,chunk,0,chunk.length,seen.offset)
        if (!n) break
        seen.offset+=n
        const bytes=Buffer.concat([seen.rest,chunk.subarray(0,n)]), end=bytes.lastIndexOf(10)+1
        for (const line of bytes.subarray(0,end).toString('utf8').split('\n')) add(seen.steps,line)
        seen.rest=bytes.subarray(end)
      }
      // The last line may still be being written. It counts once it reads as a whole event, and is read again
      // next time unless the run is over.
      if (run.state && run.state!=='running') seen.ended=mtimeMs
      if (!seen.rest.length) return seen
      const steps=seen.ended===undefined?[...seen.steps]:seen.steps
      add(steps,seen.rest.toString('utf8'))
      return {steps,ended:seen.ended}
    } finally {fs.closeSync(fd)}
  } catch { return none }
}
const latest=(s:Fleet,name:string):Run|undefined=>
  name==='review'?s.audits.at(-1)?.run:(name==='leader'?s.leader:s.tasks.find(t=>t.id===name))?.runs?.at(-1)
/** The latest steps of whatever a participant ran last. */
export const liveActivity=(s:Fleet,name:string,limit=8)=>trail(latest(s,name)).steps.slice(-limit).map(step=>step.line)
/** What a run did: every tool it called, oldest first, and how long that took once the run is over. */
export function record(run:Run):{calls:string[],ms?:number} {
  const {steps,ended}=trail(run), began=Date.parse(run.startedAt)
  return {calls:steps.filter(step=>step.tool).map(step=>step.line),ms:ended!==undefined && began?Math.max(0,ended-began):undefined}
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
