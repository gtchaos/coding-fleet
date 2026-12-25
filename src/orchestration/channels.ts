import {fileURLToPath} from 'node:url'

// The ways a notification can reach a person. This file depends on nothing else in Fleet, so help and the
// dashboard can list the channels without loading the rest. A new channel is one entry in the table.
export interface Notice {title:string,body:string}
interface Delivery {command:string,args:string[],env?:Record<string,string>}
interface Channel {
  summary:string
  /** What the channel needs to know, as shown in help. Absent when it needs nothing. */
  needs?:string
  accepts?:(target:string)=>boolean
  /** The program to run. The text travels as arguments or variables and is never part of a command line. */
  deliver:(notice:Notice,target:string)=>Delivery|undefined
}
export const address=(target:string)=>/^https?:\/\/\S+$/.test(target)
/** A chat service's bot webhook: the notice becomes the JSON body that service expects. */
const webhook=(summary:string,body:(text:string)=>unknown):Channel=>({summary,needs:'URL',accepts:address,
  deliver:(notice,target)=>({command:process.execPath,args:[fileURLToPath(new URL('./webhook.ts',import.meta.url))],
    env:{FLEET_WEBHOOK_URL:target,FLEET_WEBHOOK_BODY:JSON.stringify(body(notice.title+'\n'+notice.body))}})})
export const channels:Record<string,Channel>={
  desktop:{summary:'Desktop notifications',deliver:({title,body})=>process.platform==='darwin'
    ?{command:'osascript',args:['-e','on run argv','-e','display notification (item 2 of argv) with title (item 1 of argv)','-e','end run',title,body]}
    :{command:'notify-send',args:['--',title,body]}},
  feishu:webhook('A Feishu or Lark bot webhook',text=>({msg_type:'text',content:{text}})),
  dingtalk:webhook('A DingTalk robot webhook',text=>({msgtype:'text',text:{content:text}})),
  wecom:webhook('A WeCom (WeChat Work) group robot webhook',text=>({msgtype:'text',text:{content:text}})),
  slack:webhook('A Slack incoming webhook',text=>({text})),
  command:{summary:'A shell command that reads FLEET_NOTIFY_TITLE and FLEET_NOTIFY_BODY',needs:'COMMAND',
    deliver:(_,target)=>({command:'sh',args:['-c',target]})},
  off:{summary:'Nothing is sent',deliver:()=>undefined}
}
