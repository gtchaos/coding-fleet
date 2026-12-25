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
import {confirm,post,report,reserve,settle} from './protocol.ts'

export interface LiveStreamState {
  streaming:boolean
  phase:string
  startedAt:number
  text:string
  tools:string[]
}

export interface LiveLeaderController {
  readonly stream:LiveStreamState
  warm():void
  pump():void
  interrupt():void
  close():void
}

/** Keeps one warm persistent leader process while the TUI is open for instant, token-by-token streaming. */
export function createLiveLeader(dir:string,onStream:()=>void,onState:()=>void=onStream):LiveLeaderController {
  let session:LiveSession|undefined
  let opening:Promise<LiveSession|undefined>|undefined
  let busy=false, fallback=false, closed=false, sessionKey='', activeRunId=''
  const lifecycle=new AbortController()
  const stream:LiveStreamState={streaming:false,phase:'',startedAt:0,text:'',tools:[]}
  let flushTimer:NodeJS.Timeout|undefined, tickTimer:NodeJS.Timeout|undefined
  const notifyStream=(immediate=false)=>{
    if (immediate) {clearTimeout(flushTimer);flushTimer=undefined;onStream();return}
    if (!flushTimer) flushTimer=setTimeout(()=>{flushTimer=undefined;onStream()},30)
  }
  const setStreaming=(active:boolean,phase='')=>{
    stream.streaming=active
    stream.phase=phase
    stream.startedAt=active?Date.now():0
    clearInterval(tickTimer)
    tickTimer=active?setInterval(()=>{if(stream.streaming && !stream.text) onStream()},1000):undefined
    tickTimer?.unref()
  }

  function dropSession() {
    session?.close()
    session=undefined
    sessionKey=''
  }

  function latestSession(c:Fields):string|undefined {
    for (let i=c.runs.length-1; i>=0; i--) {
      const r=c.runs[i]
      if (r.agent && (r.agent.tool!==c.agent.tool || r.agent.vendor!==c.agent.vendor)) break
      if (identified(r)) return r.session??undefined
      if (r.handoff) break
    }
  }

  async function ensureSession(silent=false):Promise<LiveSession|undefined> {
    if (closed || fallback) return
    const snap=read(dir), c=snap.leader
    if (!c || c.state==='blocked' || attached(c) || !supportsLive(c.agent)) return
    const old=latestSession(c)
    const key=JSON.stringify([c.agent.tool,c.agent.model,c.agent.effort,c.agent.transport,snap.permissions!=='ask',old??'new'])
    if (session && !session.closed && (!sessionKey || sessionKey===key || session.sessionId===old)) return session
    if (session) dropSession()
    if (opening) return opening
    if (!silent) {setStreaming(true,'connecting '+c.agent.tool); stream.text=''; stream.tools=[]; notifyStream(true)}
    const token=randomUUID()
    opening=(async()=>{
      try {
        const opened=await openLiveSession(c.agent,snap.root,
          {...cleanEnv(),FLEET_ROLE:'leader',FLEET_TURN:token,FLEET_NAME:snap.name},
          {old,auto:snap.permissions!=='ask',token,signal:lifecycle.signal})
        if (closed) {opened.close();return}
        session=opened
        sessionKey=key
        return opened
      } catch {
        // Older CLI or test stub without persistent protocol: fall back seamlessly to wake().
        fallback=true
        return
      } finally {
        opening=undefined
      }
    })()
    return opening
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
          onState()
          return
        }
        if (fallback || !supportsLive(c.agent)) {
          background(dir,'wake')
          return
        }
        const live=await ensureSession(false)
        if (closed) return
        if (!live) {
          setStreaming(false)
          onState()
          background(dir,'wake')
          return
        }
        const rules=instructions('Leader')
        const claimed=edit(dir,s=>{
          const leader=s.leader
          if (!leader || leader.state==='running' || leader.state==='blocked' || attached(leader)) return
          const waiting=(s.mail??[]).filter((m:Message)=>m.to==='leader' && !m.turn && !m.ack)
          if (!waiting.length) return
          if (idleTurns(leader)>=turnLimit(leader)) {leader.state='blocked';leader.error='Turn budget exhausted';return}
          const batch=waiting.slice(0,8)
          const prev=leader.runs.at(-1)
          const old=latestSession(leader)
          const sid=live.sessionId??old??null
          const run:Run={
            id:randomUUID(),live:live.token,owner:process.pid,pid:live.pid,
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
          return {run,timeout:(leader.timeout??900)*1000,input:leaderPrompt(s,batch,rules,briefed)}
        })
        if (!claimed) {setStreaming(false);onState();return}
        const {run,timeout,input}=claimed
        activeRunId=run.id
        setStreaming(true,'thinking')
        stream.text=''; stream.tools=[]
        onState()
        const fd=fs.openSync(run.log,'wx',0o600)
        const writeLog=(ev:Fields)=>{try{fs.writeSync(fd,JSON.stringify(ev)+'\n')}catch{}}
        if (run.session) writeLog({type:'session',sid:run.session})
        let result
        try {
          result=await live.turn(input,{
            onSession(sid) {
              if (sid!==run.session) writeLog({type:'session',sid})
              run.session=sid
              run.evidence=run.resuming?'confirmed':'observed'
            },
            onPhase(phase) {
              if (!stream.text) {stream.phase=phase;notifyStream(true)}
            },
            onDelta(chunk) {
              stream.phase='streaming'
              stream.text+=chunk
              notifyStream(false)
            },
            onTool(label) {
              stream.phase='running tool'
              stream.tools=[...stream.tools.slice(-5),label]
              writeLog({type:'item.started',item:{type:'command_execution',command:label.replace(/^\$\s*/,'')}})
              notifyStream(true)
            },
            onLog(ev) {writeLog(ev)}
          },timeout)
        } finally {
          activeRunId=''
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
        if (!result.ok && live.closed) dropSession()
        edit(dir,s=>{
          const current=s.leader
          if (!current || current.runs.at(-1)?.id!==run.id) return
          if (current.userStopped) {
            run.state='interrupted'
            run.success=false
            run.error='user_stopped'
          }
          run.progressed=run.state==='passed' && (current.actions??0)>(run.mark??0)
          delete run.mark
          delete run.live
          Object.assign(current.runs.at(-1)!,run)
          if (run.state==='passed') {
            for (const m of s.mail??[]) if (m.turn===run.id && !m.ack && m.from==='user' && !m.required) confirm(m,'leader')
          }
          settle(s,run)
          current.state=run.state==='passed' && !current.userStopped?'idle':'blocked'
          current.error=current.userStopped?'user_stopped':run.error
          if (run.state==='passed' && idleTurns(current)>=turnLimit(current)) {
            current.state='blocked'
            current.error='Turn budget exhausted'
          }
          if (run.answer && run.evidence!=='mismatch')
            post(s,'leader','user',report(run.answer).trim().slice(0,4000)||'(empty)',undefined,'message',{},true)
        })
        setStreaming(false)
        stream.text=''; stream.tools=[]
        onState()
        if (!result.ok) return
      }
    } finally {
      busy=false
      if (stream.streaming) {setStreaming(false);onState()}
    }
  }

  return {
    stream,
    warm() {if (!closed && !busy) void ensureSession(true)},
    pump() {if (!closed) void runLoop()},
    interrupt() {session?.interrupt()},
    close() {
      if (closed) return
      closed=true
      lifecycle.abort()
      clearTimeout(flushTimer)
      clearInterval(tickTimer)
      dropSession()
      if (activeRunId) {
        const id=activeRunId
        activeRunId=''
        try {
          edit(dir,s=>{
            const last=s.leader?.runs.at(-1)
            if (!last || last.id!==id || last.state!=='running') return
            last.state='interrupted'
            last.error='Interrupted by TUI exit'
            delete last.live
            delete last.mark
            settle(s,last)
            s.leader.state=identified(last)?'idle':'blocked'
            if (s.leader.state==='blocked') s.leader.error=last.error
            else delete s.leader.error
          })
        } catch {}
      }
    }
  }
}
