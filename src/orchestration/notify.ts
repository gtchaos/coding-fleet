import {spawn} from 'node:child_process'
import type {Fleet} from '../types.ts'
import {onChange} from '../store/store.ts'
import {quiet} from '../store/rules.ts'
import {watched} from '../store/presence.ts'
import {cleanEnv} from './leader.ts'

// Tells a person who is not looking at a Run that it needs them. Three parts, each a list to extend:
// rules decide what is news, channels decide how it is delivered, and FLEET_NOTIFY picks the channel.
export interface Notice {title:string,body:string}
type Rule=(before:Fleet,after:Fleet)=>Notice|undefined

const toUser=(before:Fleet,after:Fleet)=>(after.mail??[]).slice(before.mail?.length??0).filter(m=>m.to==='user')
const decision:Rule=(before,after)=>{
  const gate=toUser(before,after).find(m=>m.kind==='decision_gate')
  return gate && {title:after.name+' needs your decision',body:gate.from+': '+gate.body}
}
const blocked:Rule=(before,after)=>{
  const reason=after.leader?.error
  if (after.leader?.state!=='blocked' || before.leader?.state==='blocked' || reason==='user_stopped') return
  return {title:after.name+' stopped',body:'The leader is blocked'+(reason?': '+reason:'')+'.'}
}
// A reply is news only when nothing else is in progress. Until then the Run is still working.
const waiting:Rule=(before,after)=>{
  const last=toUser(before,after).at(-1)
  return last && quiet(after)?{title:after.name+' is waiting for you',body:last.from+': '+last.body}:undefined
}
/** Most urgent first. The first rule that applies is the one notification for a change. */
export const rules:Rule[]=[decision,blocked,waiting]
export function news(before:Fleet,after:Fleet) {
  for (const rule of rules) {
    const notice=rule(before,after)
    if (notice) return notice
  }
}

type Command=[string,string[]]|undefined
// The text is passed as arguments or variables. It is never part of a command line.
const channels:Record<string,(notice:Notice)=>Command>={
  off:()=>undefined,
  desktop:({title,body})=>process.platform==='darwin'
    ?['osascript',['-e','on run argv','-e','display notification (item 2 of argv) with title (item 1 of argv)','-e','end run',title,body]]
    :['notify-send',['--',title,body]]
}
/** FLEET_NOTIFY names a channel, or is a shell command that reads the FLEET_NOTIFY_* variables. */
const channel=(setting:string)=>channels[setting]??(()=>['sh',['-c',setting]] as Command)

const line=(text:string,max:number)=>{
  const flat=text.replace(/[\x00-\x1f\x7f]+/g,' ').trim()
  return flat.length>max?flat.slice(0,max-1)+'…':flat
}
/** Deliver the news of one committed change. A failure to notify never reaches the writer. */
export function announce(dir:string,before:Fleet,after:Fleet) {
  const found=news(before,after)
  if (!found || watched(dir)) return
  const notice={title:line(found.title,80),body:line(found.body,240)}
  const command=channel(process.env.FLEET_NOTIFY||'desktop')(notice)
  if (!command) return
  const env={...cleanEnv(),FLEET_NOTIFY_TITLE:notice.title,FLEET_NOTIFY_BODY:notice.body,
    FLEET_NOTIFY_RUN:after.name,FLEET_NOTIFY_REPO:after.root}
  const child=spawn(command[0],command[1],{detached:true,stdio:'ignore',env})
  child.on('error',()=>{})
  child.unref()
}
/** Start notifying for every change this process commits. Each program that writes Run state calls it once. */
export const listen=()=>onChange(announce)
