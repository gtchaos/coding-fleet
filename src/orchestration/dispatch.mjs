/** Reserve the assignment before returning a PID. Only the owning child can settle startup. */
import {randomUUID} from 'node:crypto'
import {need} from '../governance/git.mjs'
import {edit,task} from '../store/store.mjs'
import {background} from './leader.mjs'
import {failedDispatch} from './protocol.mjs'
import {available,ready,launch} from './workers.mjs'

export function dispatch(dir,name,timeout,verifyOnly) {
  return edit(dir,s=>{
    available(s)
    const t=ready(s,name)
    need(['claimed','dispatch_failed'].includes(t.state) && t.agent.tool!=='native','Claim an external task first')
    need((t.dispatchCount??0)<4 && t.runs.length<4,'Dispatch budget exhausted')
    need(!verifyOnly || t.transfer || t.type==='verify','Verification requires a recorded attempt')
    const id=randomUUID()
    const pid=background(dir,'run',name,'--dispatch',id,'--timeout',String(timeout),...(verifyOnly?['--verify-only']:[]))
    need(pid,'Cannot start dispatcher')
    t.dispatchCount=(t.dispatchCount??0)+1
    t.dispatch={id,pid}
    delete t.dispatchError
    t.state='dispatching'
    return {task:name,pid,id}
  })
}

export async function dispatchedRun(dir,name,a) {
  try {return await launch(dir,name,a,'run')}
  catch (error) {
    return edit(dir,s=>{
      const t=task(s,name)
      if (t.dispatch?.id!==a.dispatch || t.dispatch.pid!==process.pid) throw error
      return failedDispatch(s,t,error.message)
    })
  }
}
