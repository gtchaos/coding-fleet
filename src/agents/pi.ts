import path from 'node:path'
import type {Adapter,Fields,Installed} from '../types.ts'

export function piArgs({binary,provider,model,effort}:Installed,review:boolean) {
  const args=[binary,'--print','--provider',provider,'--model',model!,'--mode','json']
  if (effort) args.push('--thinking',effort)
  if (review) args.push('--no-session','--tools','read,grep,find,ls','--no-mcp')
  return args
}

export const pi:Adapter={
  session:{attach:'--session',aliases:['--session-id'],fork:id=>['--fork',id],
    storage:home=>process.env.PI_CODING_AGENT_SESSION_DIR || path.join(process.env.PI_CODING_AGENT_DIR || path.join(home,'.pi','agent'),'sessions')},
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
}
