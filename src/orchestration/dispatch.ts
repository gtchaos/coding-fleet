/** Reserve the assignment before returning a PID. Only the owning child can settle startup. */
import type {Fields} from '../types.ts'
import {randomUUID} from 'node:crypto'
import {need} from '../governance/git.ts'
import {runLimit,strikes} from '../store/rules.ts'
import {edit,task} from '../store/store.ts'
import {background} from './leader.ts'
import {failedDispatch,post} from './protocol.ts'
import {available,ready,launch,reserveWorktree} from './workers.ts'

export function dispatch(dir:string,name:string,timeout:number,verifyOnly?:boolean,once?:boolean) {
  return edit(dir,s=>{
    available(s)
    const t=ready(s,name)
    need(['pending','claimed','dispatch_failed'].includes(t.state) && t.agent.tool!=='native','Dispatch needs a ready external task')
    if (strikes(t)>=runLimit(t)) {
      need(once && !process.env.FLEET_ROLE,'Task stopped after '+strikes(t)+' failures in a row. A user may authorize fleet dispatch '+name+' --once')
      t.runLimit=strikes(t)+1
    }
    need(!verifyOnly || t.transfer || t.type==='verify','Verification requires a recorded attempt')
    // One command starts ready external work. Reserve only after every check above has passed.
    if (t.state==='pending') reserveWorktree(s,t)
    const id=randomUUID()
    const pid=background(dir,'dispatch',name,'--wait','--dispatch',id,'--timeout',String(timeout),...(verifyOnly?['--verify-only']:[]))
    need(pid,'Cannot start dispatcher')
    t.dispatch={id,pid,startedAt:new Date().toISOString()}
    delete t.dispatchError
    t.state='dispatching'
    return {task:name,pid,id}
  })
}

export async function dispatchedRun(dir:string,name:string,a:Fields) {
  try {return await launch(dir,name,a,'dispatch')}
  catch(error) {if (!(error instanceof Error)) throw error;
    return edit(dir,s=>{
      const t=task(s,name)
      if (t.dispatch?.id!==a.dispatch || t.dispatch.pid!==process.pid) throw error
      const result=failedDispatch(t,error.message)
      post(s,t.id,s.leader?'leader':'user',result.error,a.dispatch,'dispatch_failed',
        {outcome:'failed',phase:t.state})
      return result
    })
  }
}
