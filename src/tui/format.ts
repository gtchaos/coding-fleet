import type {Fields} from '../types.ts'
import type {TokenUsage} from '../orchestration/logs.ts'
import {stdout} from 'node:process'
import {createRequire} from 'node:module'

export function clean(value:unknown) {
  return String(value ?? '—').replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/gu, ' ')
}
/** Sanitized text that keeps its line breaks and indentation. */
export function prose(value:unknown) {
  return String(value ?? '').replace(/\r\n?/g,'\n').replace(/\t/g,'    ').split('\n').map(clean).join('\n')
}
// The runtime and JSON commands only need clean(). Load Pi on first display.
const require=createRequire(import.meta.url)
let pi:typeof import('@earendil-works/pi-tui')
const columns=()=>pi??=require('@earendil-works/pi-tui')
// Use the editor's cell boundaries everywhere. Strip untrusted escapes
// first and keep CLI output plain even when cutting a wide glyph.
export const measure=(value:unknown)=>columns().visibleWidth(clean(value))
// Match Pi's precision for compact counts. Keep exact numbers in CLI reports.
export function tokenCount(n:number) {
  if (n<1000) return String(n)
  const scale=n<1_000_000?1000:1_000_000
  return (n/scale).toFixed(n<10*scale?1:0)+(scale===1000?'k':'M')
}
export function tokenLabel(stats:TokenUsage,width:number) {
  const {scope,input,output,read,write,hit,used,window,total}=stats
  const prefix=scope==='session'?'':scope+' '
  const compact=prefix+tokenCount(total)+' tokens'
  if (input===undefined || output===undefined) return compact
  let label=prefix+'↑'+tokenCount(input)+' ↓'+tokenCount(output)
  if (measure(label)>width) return compact
  for (const field of [read?'R'+tokenCount(read):'',write?'W'+tokenCount(write):'',
    hit!==undefined?'CH'+hit.toFixed(1)+'%':'',window && used!==undefined?(100*used/window).toFixed(1)+'%/'+tokenCount(window):'']) {
    if (field && measure(label+' '+field)<=width) label+=' '+field
  }
  return label
}
export function fit(value:unknown,width:number) {
  const {sliceByColumn,visibleWidth}=columns()
  const text=sliceByColumn(clean(value),0,width,true)
  return text+' '.repeat(Math.max(0,width-visibleWidth(text)))
}
/** Lines hung under the line they belong to, as the branches of a tree. */
export const hung=(lines:string[])=>lines.map((line,i)=>(i<lines.length-1?'├ ':'└ ')+line)
export function prSummary(pr:Fields) {
  return 'PR #'+pr.number+' '+pr.state+(pr.draft?' DRAFT':'')+(pr.stale?' STALE':'')+' · Review '+pr.review+' · CI '+pr.ci+
    (pr.follow?' · '+pr.follow.phase+' · repairs '+pr.follow.rounds.length+'/3':'')+' · '+pr.updated
}
export function prLink(pr:Fields,label=pr.url) {
  if (!stdout.isTTY || process.env.TERM==='dumb' || !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/.test(pr.url))
    return clean(label)
  return '\x1b]8;;'+pr.url+'\x1b\\'+clean(label)+'\x1b]8;;\x1b\\'
}
