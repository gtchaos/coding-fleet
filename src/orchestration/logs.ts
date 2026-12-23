import fs from 'node:fs'
import path from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import type {Fields,Run,Tool} from '../types.ts'
import {adapters} from '../agents/adapters.ts'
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
    const event=run.acp?e:adapters[run.agent?.tool as Tool]?.event(e)
    const label=e.type??e.event??(event?.ok===true?'completed':event?.ok===false?'failed':'update')
    const body=event?.answer??event?.delta??event?.error?.message??event?.error??e.item?.type??event?.sid
    return [label,typeof body==='string'?body:''].join(' ').trim()
  } catch {return line}
}

// Hold the original descriptor, even if the worker is replaced during a follow.
function open(dir:string,name:string,a:Fields) {
  const {run}=attempt(dir,name)
  const file=run.log+(a.stderr?'.err':'')
  need(path.dirname(fs.realpathSync(file))===dir,'Invalid log path')
  const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW)
  const buf=Buffer.alloc(65536)
  let offset=Math.max(0,fs.fstatSync(fd).size-buf.length), pending=Buffer.alloc(0)
  function batch(final:boolean) {
    const n=fs.readSync(fd,buf,0,buf.length,offset)
    offset+=n
    const bytes=Buffer.concat([pending,buf.subarray(0,n)])
    const end=final && !n?bytes.length:bytes.lastIndexOf(10)+1
    pending=bytes.subarray(Math.max(end,bytes.length-buf.length))
    const lines=end?bytes.subarray(0,end).toString().replace(/\n$/,'').split('\n'):[]
    return {n,lines:lines.map(line=>clean(a.stderr || a.raw?line:describe(line,run)))}
  }
  function initial() {
    const {n,lines}=batch(false)
    if (!a.follow && n && pending.length) lines.push(...batch(true).lines)
    return lines.slice(-(a.tail??100))
  }
  return {fd,run,batch,initial}
}

export function recent(dir:string,name:string,a:Fields={}) {
  const log=open(dir,name,a)
  try {return log.initial().join('\n')} finally {fs.closeSync(log.fd)}
}

export async function follow(dir:string,name:string,a:Fields,write:(line:string)=>void) {
  const log=open(dir,name,a)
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
