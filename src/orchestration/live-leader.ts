import type {Fields,Message,Run} from '../types.ts'
import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {instructions} from '../governance/brief.ts'
import {edit,read} from '../store/store.ts'
import {idleTurns,turnLimit} from '../store/rules.ts'
import {attached,identified} from '../agents/agents.ts'
import {openLiveSession,supportsLive,type LiveSession} from '../agents/live.ts'
import {background,cleanEnv,leaderPrompt} from './leader.ts'
import {confirm,post,reserve,settle} from './protocol.ts'

export interface LiveStreamState {
  streaming:boolean
  phase:string
  text:string
  tools:string[]
}

export interface LiveLeaderController {
  readonly stream:LiveStreamState
  pump():void
  interrupt():void
  close():void
}

/** Keeps one warm persistent leader process while the TUI is open for instant, token-by-token streaming. */
export function createLiveLeader(dir:string,onUpdate:()=>void):LiveLeaderController {
  let session:LiveSession|undefined
  let busy=false, fallback=false, closed=false, sessionKey=''
  const stream:LiveStreamState={streaming:false,phase:'',text:'',tools:[]}
  let flushTimer:NodeJS.Timeout|undefined
  const notify=(immediate=false)=>{
    if (immediate) {clearTimeout(flushTimer);flushTimer=undefined;onUpdate();return}
    if (!flushTimer) flushTimer=setTimeout(()=>{flushTimer=undefined;onUpdate()},30)
  }

  function dropSession() {
    session?.close()
    session=undefined
    sessionKey=''
  }

  async function runLoop() {
    if (busy || closed) return
    busy=true
    try {
      for (;!closed;) {
        const snap=read(dir)
        const c=snap.leader
        if (!c || c.state==='running' || c.state==='blocked' || attached(c)) return
        const pending=(snap.mail??[]).filter((m:Message)=>m.to==='leader' && !m.turn && !m.ack)
        if (!pending.length) return
        if (idleTurns(c)>=turnLimit(c)) {
          edit(dir,s=>{s.leader.state='blocked';s.leader.error='Turn budget exhausted'})
          notify(true)
          return
        }
        if (fallback || !supportsLive(c.agent)) {
          background(dir,'wake')
          return
        }
        const last=c.runs.at(-1)
        const old=last && identified(last)?last.session??undefined:undefined
        const key=JSON.stringify([c.agent.tool,c.agent.model,c.agent.effort,c.agent.transport,snap.permissions!=='ask',old??'new'])
        if (session && (session.closed || (sessionKey && sessionKey!==key && session.sessionId!==old))) dropSession()
        if (!session) {
          stream.streaming=true; stream.phase='connecting '+c.agent.tool+'...'; stream.text=''; stream.tools=[]
          notify(true)
          const token=randomUUID()
          try {
            session=await openLiveSession(c.agent,snap.root,
              {...cleanEnv(),FLEET_ROLE:'leader',FLEET_TURN:token,FLEET_NAME:snap.name},
              {old,auto:snap.permissions!=='ask',token})
            sessionKey=key
          } catch {
            // Older CLI or test stub without persistent protocol: fall back seamlessly to wake().
            stream.streaming=false; stream.phase=''
            fallback=true
            notify(true)
            background(dir,'wake')
            return
          }
        }
        if (closed) return
        const rules=instructions('Leader')
        const claimed=edit(dir,s=>{
          const leader=s.leader
          if (!leader || leader.state==='running' || leader.state==='blocked' || attached(leader)) return
          const waiting=(s.mail??[]).filter((m:Message)=>m.to==='leader' && !m.turn && !m.ack)
          if (!waiting.length) return
          if (idleTurns(leader)>=turnLimit(leader)) {leader.state='blocked';leader.error='Turn budget exhausted';return}
          const batch=waiting.slice(0,8)
          const prev=leader.runs.at(-1)
          const sid=session!.sessionId??(prev && identified(prev)?prev.session:null)
          const run:Run={
            id:randomUUID(),live:session!.token,owner:process.pid,pid:session!.pid,
            agent:leader.agent,argv:[leader.agent.binary??leader.agent.tool,'live'],
            transport:leader.agent.transport,session:sid,requested:sid,resuming:!!old,
            evidence:sid?(old?'confirmed':'observed'):'unknown',
            startedAt:new Date().toISOString(),state:'running',log:path.join(dir,randomUUID()+'.log')
          }
          reserve(batch,run.id)
          leader.state='running'
          delete leader.preflight
          delete leader.error
          delete leader.gate
          const taken=leader.runs.findLastIndex((r:Run)=>r.briefed && r.state==='passed' && r.session===run.session)
          const briefed=!!(prev?.state==='passed' && taken>=0 && leader.runs.length-taken<=10 && prev.session===run.session)
          run.briefed=!briefed || undefined
          run.mark=leader.actions??0
          leader.runs.push(run)
          return {run,batch,timeout:(leader.timeout??900)*1000,input:leaderPrompt(s,batch,rules,briefed)}
        })
        if (!claimed) {stream.streaming=false;stream.phase='';notify(true);return}
        const {run,batch,timeout,input}=claimed
        stream.streaming=true; stream.phase='thinking'; stream.text=''; stream.tools=[]
        notify(true)
        const fd=fs.openSync(run.log,'wx',0o600)
        const writeLog=(ev:Fields)=>{try{fs.writeSync(fd,JSON.stringify(ev)+'\n')}catch{}}
        if (run.session) writeLog({type:'session',sid:run.session})
        let result
        try {
          result=await session.turn(input,{
            onSession(sid) {
              run.session=sid
              run.evidence=run.resuming?'confirmed':'observed'
            },
            onDelta(chunk) {
              stream.phase='streaming'
              stream.text+=chunk
              notify(false)
            },
            onTool(label) {
              stream.phase='running tool'
              stream.tools=[...stream.tools.slice(-5),label]
              writeLog({type:'item.started',item:{type:'command_execution',command:label.replace(/^\$\s*/,'')}})
              notify(true)
            },
            onLog(ev) {writeLog(ev)}
          },timeout)
        } finally {
          try {fs.closeSync(fd)} catch {}
        }
        if (result.session) {
          run.session=result.session
          run.evidence=run.resuming?'confirmed':'observed'
        }
        run.state=result.ok?'passed':'failed'
        run.success=result.ok
        if (result.tokens!==undefined) run.tokens=result.tokens
        if (result.failure) run.failure=result.failure
        if (result.error) run.error=result.error
        if (result.answer) run.answer=result.answer.slice(-8000)
        if (!result.ok && session.closed) dropSession()
        edit(dir,s=>{
          const current=s.leader
          if (!current || current.runs.at(-1)?.id!==run.id) return
          run.progressed=run.state==='passed' && (current.actions??0)>(run.mark??0)
          delete run.mark
          delete run.live
          Object.assign(current.runs.at(-1)!,run)
          if (run.state==='passed') {
            for (const m of s.mail??[]) if (m.turn===run.id && !m.ack && m.from==='user' && !m.required) confirm(m,'leader')
          }
          settle(s,run)
          current.state=run.state==='passed'?'idle':'blocked'
          current.error=run.error
          if (run.state==='passed' && idleTurns(current)>=turnLimit(current)) {
            current.state='blocked'
            current.error='Turn budget exhausted'
          }
          if (run.answer && run.evidence!=='mismatch')
            post(s,'leader','user',run.answer.replace(/[\x00-\x1f\x7f]/g,' ').trim().slice(0,4000)||'(empty)')
        })
        stream.streaming=false; stream.phase=''; stream.text=''; stream.tools=[]
        notify(true)
        if (!result.ok) return
      }
    } finally {
      busy=false
      if (stream.streaming) {stream.streaming=false;stream.phase='';notify(true)}
    }
  }

  return {
    stream,
    pump() {if (!closed) void runLoop()},
    interrupt() {session?.interrupt()},
    close() {
      closed=true
      clearTimeout(flushTimer)
      dropSession()
    }
  }
}
