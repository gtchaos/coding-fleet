/** Local, fleet-scoped events. Call mutations inside the existing state lock. */
import type {Fields,Run,Task,Message,Fleet} from '../types.ts'
import {randomUUID} from 'node:crypto'
import {need,text} from '../governance/git.ts'
import {edit,read,task} from '../store/store.ts'

export function actor(s:Fleet) {
  const who=process.env.FLEET_ROLE
  if (!who) return 'user'
  const t=who==='leader'?s.leader:task(s,who)
  need(t?.state==='running' && t.runs.at(-1)?.id===process.env.FLEET_TURN,'Stale sender or inbox')
  return who
}

export function progressNote(dir:string,note:string) {
  need(text(note) && note.length<=500,'Use a one-line note of 1–500 characters')
  return edit(dir,s=>{
    const who=actor(s)
    need(who!=='user' && who!=='leader','Only active workers can report progress')
    const t=task(s,who)
    need(!t.userStopped,'Worker stopped')
    t.runs.at(-1)!.note=note
    return {task:who,note}
  })
}

export function validateKey(key:string) {
  need(/^[\w.:-]{1,128}$/.test(key),'Invalid idempotency key')
}
export function duplicate(s:Fleet,from:string,key:string|undefined,to:string,kind:string,body:string,target?:string|undefined) {
  if (key===undefined) return
  validateKey(key)
  const prior=s.mail?.find(m=>m.from===from && m.key===key)
  if (!prior) return
  need(prior.to===to && prior.kind===kind && prior.body===body && prior.task===target,'Key already used for a different event')
  return {...prior,duplicate:true} as Message
}

export function post(s:Fleet,from:string,to:string,body:string,attempt?:string,kind='message',fields:Fields={}) {
  need(text(body) && body.length<=4000,'Message must be one line (1–4000 characters)')
  const target=s.tasks.find(t=>[from,to].includes(t.id))?.id
  const m:Message={id:randomUUID(),source:s.name+'/'+from,from,to,body,attempt,task:target,kind,
    type:kind,at:new Date().toISOString(),status:'queued',...fields}
  ;(s.mail??=[]).push(m)
  return m
}

export function reserve(messages:Message[],turn:string) {
  for (const m of messages) {
    m.turn=turn
    m.status='claimed'
  }
}

export function settle(s:Fleet,run:Run) {
  for (const m of s.mail??[]) if (m.turn===run.id && !m.ack)
    m.status=run.state==='passed'?'unconfirmed':'uncertain'
}

export function confirm(m:Message,by:string) {
  m.ack??={by,at:new Date().toISOString()}
  m.status='processed'
  return m
}

function visible(m:Message,who:string) {
  if (m.to!==who) return false
  if (who==='user'||who==='leader') return true
  return m.turn ? m.turn===process.env.FLEET_TURN : !m.attempt || m.attempt===process.env.FLEET_TURN
}

export function inbox(dir:string,{take,pending}:Fields={}) {
  function select(s:Fleet) {
    const who=actor(s)
    const rows=(s.mail??[]).filter(m=>(who==='user'&&!take || visible(m,who)) &&
      (!pending || !m.ack) && (!take || (m.status==='queued' && !['decision_gate','reply','decision_resolved'].includes(m.kind))))
    if (take) reserve(rows,process.env.FLEET_TURN||'user')
    return rows
  }
  return take?edit(dir,select):select(read(dir))
}

export function ack(dir:string,id:string) {
  return edit(dir,s=>{
    const who=actor(s), m=s.mail?.find(m=>m.id===id)
    need(m && visible(m,who),'Unknown or foreign message')
    if (m.required && !m.ack) need(m.turn===process.env.FLEET_TURN && m.turn,'Claim the instruction with inbox --take first')
    need(m.ack || !['decision_gate','question'].includes(m.kind),'Answer the request first')
    return confirm(m,who)
  })
}

export function openGate(dir:string,name:string,body:string,{key,option:options=[],approval=false}:Fields={}) {
  if (approval) {
    need(!options.length,'Approval has fixed choices')
    options=['approve','reject']
  }
  need(options.length<=12 && options.every((v:string)=>text(v) && v.length<=128) && new Set(options).size===options.length,
    'Use up to 12 distinct single-line options')
  return edit(dir,s=>{
    const who=actor(s), t=task(s,name)
    need(['user','leader',name].includes(who),'Wrong task')
    const prior=duplicate(s,who,key,'user','decision_gate',body,name)
    if (prior) {
      need(who!==name || prior.attempt===process.env.FLEET_TURN,'Decision belongs to an earlier attempt')
      need(!!prior.approval===approval && JSON.stringify(prior.options)===JSON.stringify(options),'Decision options changed')
      return prior
    }
    need(!t.rejected || (approval && who==='user'),'Only a human may reopen a rejection for approval')
    need(!t.gate && t.state!=='done','Task completed or already waiting for input')
    const m=post(s,who,'user',body,t.state==='claimed'?undefined:t.runs.at(-1)?.id,
      'decision_gate',{task:name,key,options,approval})
    t.gate=m.id
    return m
  })
}

export function gates(dir:string) {
  const s=read(dir), who=actor(s)
  return s.tasks.filter(t=>t.gate && ['user','leader',t.id].includes(who))
    .map(t=>s.mail.find(m=>m.id===t.gate))
}

export function resolveGate(dir:string,id:string,body:string) {
  return edit(dir,s=>{
    need(actor(s)==='user','Human decision required')
    const q=s.mail?.find(m=>m.id===id && m.kind==='decision_gate')
    need(q,'Unknown decision')
    const t=task(s,q.task)
    if (q.ack) {
      const prior=s.mail.find(m=>m.reply===id)
      need(prior?.body===body,'Decision already recorded')
      return {...prior,duplicate:true} as Message
    }
    need(t.gate===id,'Stale decision')
    need(!q.options.length || q.options.includes(body),'Choose a listed decision option')
    delete t.gate
    if (q.approval) {
      if (body==='reject') t.rejected=q.id
      else delete t.rejected
    }
    confirm(q,'user')
    const fields={task:t.id,gateId:id,question:q.body}
    const m=post(s,'user',t.id,body,q.attempt,'decision_resolved',{...fields,reply:id})
    if (s.leader) post(s,'user','leader',body,q.attempt,'decision_resolved',fields)
    return m
  })
}

export function failedDispatch(s:Fleet,t:Task,error:string) {
  t.state='dispatch_failed'
  t.dispatchError=error.replace(/[\x00-\x1f\x7f]/g,' ').slice(0,500) || 'Launch failed'
  post(s,t.id,s.leader?'leader':'user',t.dispatchError,t.dispatch.id,'dispatch_failed',
    {outcome:'failed',phase:t.state})
  delete t.dispatch
  return {state:t.state,error:t.dispatchError}
}

// A handoff transfers unread mail and outstanding obligations, never uncertain effects.
export function transferMail(s:Fleet,t:Task) {
  for (const m of s.mail??[]) {
    if (m.to!==t.id || m.ack || m.kind!=='message' || (m.turn && !m.required)) continue
    if (m.turn) (m.previousTurns??=[]).push(m.turn)
    delete m.turn
    delete m.attempt
    m.status='queued'
  }
}

export function guidance(s:Fleet,t:Task) {
  const decisions=(s.mail??[]).filter(m=>m.to===t.id && m.kind==='decision_resolved')
    .map(m=>({question:m.question,answer:m.body}))
  const prior=t.transfer && t.runs.find(r=>r.id===t.transfer.from)
  const previous=prior && {vendor:prior.agent.vendor,failure:prior.failure,changed:prior.changed}
  return {type:t.type,previous,findings:t.findings,decisions:decisions.length?decisions:undefined}
}
