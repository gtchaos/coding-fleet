import {spawn} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import type {Fleet,Message} from '../types.ts'
import {need} from '../governance/git.ts'
import {onChange} from '../store/store.ts'
import {quiet} from '../store/rules.ts'
import {watched} from '../store/presence.ts'
import {settings,update} from '../store/settings.ts'
import {cleanEnv} from './leader.ts'

// Tells a person who is not looking at a Run what happened to it. Two tables, each open to new entries:
// events say what is worth telling, channels say how it is delivered. The user's settings pick from both.
export interface Notice {title:string,body:string}
type Event=(before:Fleet,after:Fleet)=>Notice|undefined

const added=(before:Fleet,after:Fleet):Message[]=>(after.mail??[]).slice(before.mail?.length??0)
const toUser=(before:Fleet,after:Fleet)=>added(before,after).filter(m=>m.to==='user')
/** Most urgent first. One change to a Run yields at most one notification: the first event that applies. */
export const events:Record<string,Event>={
  decision(before,after) {
    const gate=toUser(before,after).find(m=>m.kind==='decision_gate')
    return gate && {title:after.name+' needs your decision',body:gate.from+': '+gate.body}
  },
  blocked(before,after) {
    const reason=after.leader?.error
    if (after.leader?.state!=='blocked' || before.leader?.state==='blocked' || reason==='user_stopped') return
    return {title:after.name+' stopped',body:'The leader is blocked'+(reason?': '+reason:'')+'.'}
  },
  done(before,after) {
    const report=added(before,after).find(m=>m.kind==='worker_done')
    return report && {title:after.name+': '+report.from+(report.outcome==='succeeded'?' finished':' failed'),body:report.body}
  },
  // A reply is news only when nothing else is in progress. Until then the Run is still working.
  waiting(before,after) {
    const last=toUser(before,after).at(-1)
    return last && quiet(after)?{title:after.name+' is waiting for you',body:last.from+': '+last.body}:undefined
  }
}
export function news(before:Fleet,after:Fleet,chosen=Object.keys(events)) {
  for (const [name,event] of Object.entries(events)) {
    const notice=chosen.includes(name)?event(before,after):undefined
    if (notice) return notice
  }
}

interface Delivery {command:string,args:string[],env?:Record<string,string>}
interface Channel {
  summary:string
  /** What the channel needs to know, as shown in help. Absent when it needs nothing. */
  needs?:string
  accepts?:(target:string)=>boolean
  /** The program to run. The text travels as arguments or variables and is never part of a command line. */
  deliver:(notice:Notice,target:string)=>Delivery|undefined
}
const address=(target:string)=>/^https?:\/\/\S+$/.test(target)
/** A chat service's bot webhook: the notice becomes the JSON body that service expects. */
const webhook=(summary:string,body:(text:string)=>unknown):Channel=>({summary,needs:'URL',accepts:address,
  deliver:(notice,target)=>({command:process.execPath,args:[fileURLToPath(new URL('./webhook.ts',import.meta.url))],
    env:{FLEET_WEBHOOK_URL:target,FLEET_WEBHOOK_BODY:JSON.stringify(body(notice.title+'\n'+notice.body))}})})
export const channels:Record<string,Channel>={
  desktop:{summary:'Desktop notifications',deliver:({title,body})=>process.platform==='darwin'
    ?{command:'osascript',args:['-e','on run argv','-e','display notification (item 2 of argv) with title (item 1 of argv)','-e','end run',title,body]}
    :{command:'notify-send',args:['--',title,body]}},
  feishu:webhook('A Feishu or Lark bot webhook',text=>({msg_type:'text',content:{text}})),
  command:{summary:'A shell command that reads FLEET_NOTIFY_TITLE and FLEET_NOTIFY_BODY',needs:'COMMAND',
    deliver:(_,target)=>({command:'sh',args:['-c',target]})},
  off:{summary:'Nothing is sent',deliver:()=>undefined}
}

interface Choice {channel:string,target:string,events:string[],source:string}
/** What is in force: the user's saved settings, unless FLEET_NOTIFY sets the channel for this shell.
 *  FLEET_NOTIFY is `channel`, `channel:target`, or a bare shell command. */
export function choice():Choice {
  const saved=settings().notify, env=process.env.FLEET_NOTIFY
  const chosen=saved?.events?.filter(name=>Object.hasOwn(events,name))??Object.keys(events)
  if (!env) return {channel:saved?.channel??'desktop',target:saved?.target??'',events:chosen,source:saved?'saved':'default'}
  const at=env.indexOf(':'), name=at<0?env:env.slice(0,at)
  return Object.hasOwn(channels,name)?{channel:name,target:at<0?'':env.slice(at+1),events:chosen,source:'FLEET_NOTIFY'}
    :{channel:'command',target:env,events:chosen,source:'FLEET_NOTIFY'}
}

const line=(text:string,max:number)=>{
  const flat=text.replace(/[\x00-\x1f\x7f]+/g,' ').trim()
  return flat.length>max?flat.slice(0,max-1)+'…':flat
}
function start(notice:Notice,run:string,repo:string,wait:boolean) {
  // Every notification names its sender. A chat bot that only accepts messages with a keyword can use `Fleet`.
  const {channel,target}=choice(), tidy={title:line('Fleet · '+notice.title,80),body:line(notice.body,400)}
  const delivery=channels[channel]?.deliver(tidy,target)
  if (!delivery) return
  const env={...cleanEnv(),FLEET_NOTIFY_TITLE:tidy.title,FLEET_NOTIFY_BODY:tidy.body,FLEET_NOTIFY_RUN:run,FLEET_NOTIFY_REPO:repo,...delivery.env}
  return spawn(delivery.command,delivery.args,{detached:!wait,stdio:wait?['ignore','pipe','pipe']:'ignore',env})
}
/** Deliver the news of one committed change. A failure to notify never reaches the writer. */
export function announce(dir:string,before:Fleet,after:Fleet) {
  const found=news(before,after,choice().events)
  if (!found || watched(dir)) return
  const child=start(found,after.name,after.root,false)
  child?.on('error',()=>{})
  child?.unref()
}
/** Start notifying for every change this process commits. Each program that writes Run state calls it once. */
export const listen=()=>onChange(announce)

const hide=(target:string)=>address(target)?new URL(target).origin+'/…'+target.slice(-4):line(target,48)
function describe() {
  const {channel,target,events:chosen,source}=choice()
  return 'Notifications: '+channel+(target?' '+hide(target):'')+' ('+source+') · events: '+(chosen.join(', ')||'none')
}
/** Send a notification now and report what came back, so a wrong address or a refused message shows at once. */
function test():Promise<string> {
  const {channel}=choice()
  const child=start({title:'Test notification',body:'Notifications from Fleet reach you here.'},'test','',true)
  if (!child) return Promise.resolve('Notifications are off. Nothing was sent.')
  return new Promise(resolve=>{
    let output=''
    const timer=setTimeout(()=>child.kill(),15000)
    for (const stream of [child.stdout,child.stderr]) stream?.on('data',chunk=>{output+=chunk})
    child.on('error',e=>{clearTimeout(timer);resolve('Could not send through '+channel+': '+e.message)})
    child.on('close',code=>{
      clearTimeout(timer)
      const answer=line(output,200)
      resolve((code===0?'Test sent through ':'Test failed through ')+channel+(answer?'. Answer: '+answer:code===0?'.':'. Exit '+code))
    })
  })
}
/** The one way to see and change the notification settings: `fleet notify …` and `/notify …` both end here. */
export async function configure(words:string[]):Promise<string> {
  const [first,...rest]=words
  if (!first) return describe()
  need(!process.env.FLEET_ROLE,'Only the user can change notifications')
  if (first==='test') return test()
  if (first==='events') {
    const chosen=rest.join(',').split(',').map(name=>name.trim()).filter(Boolean)
    need(chosen.length && chosen.every(name=>Object.hasOwn(events,name)),'Events: '+Object.keys(events).join(', '))
    update(s=>{s.notify={channel:'desktop',...s.notify,events:chosen}})
    return describe()
  }
  need(Object.hasOwn(channels,first),'Channels: '+Object.keys(channels).join(', '))
  const channel=channels[first], target=rest.join(' ')
  need(channel.needs?target && (channel.accepts?.(target)??true):!target,'Use: notify '+first+(channel.needs?' '+channel.needs:''))
  update(s=>{s.notify={channel:first,...(target?{target}:{}),...(s.notify?.events?{events:s.notify.events}:{})}})
  return first==='off'?describe():'Saved. '+await test()
}
