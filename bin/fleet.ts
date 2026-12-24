#!/usr/bin/env node
/** Terminal client. Host commands and human-readable inspection share the same local state. */
import type {Fields} from '../src/types.ts'
import {execFileSync,spawnSync} from 'node:child_process'
import {closeSync,existsSync,openSync,readFileSync,readSync,statSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {stdin,stdout} from 'node:process'
import {json,need,verify} from '../src/governance/git.ts'
import {nativeBrief} from '../src/governance/brief.ts'
import {location,read,edit,task} from '../src/store/store.ts'
import {init} from '../src/store/plan.ts'
import {view,summaries,filtered} from '../src/store/view.ts'
import {leaderWork} from '../src/store/rules.ts'
import {dispatch,dispatchedRun} from '../src/orchestration/dispatch.ts'
import {claim,bind,launch,control,diff,handoff,finish,cleanup} from '../src/orchestration/workers.ts'
import {githubStatus} from '../src/integrations/github.ts'
import {doctor,probeAcp,catalogs} from '../src/agents/doctor.ts'
import {attachArgs,discover,exited,identified,vendorList} from '../src/agents/agents.ts'
import {bootstrap,start,choose,background,wake,send,ask,reply} from '../src/orchestration/leader.ts'
import {progressNote,inbox,ack,openGate,gates,resolveGate} from '../src/orchestration/protocol.ts'
import {delivery} from '../src/orchestration/delivery.ts'
import {prLink,prSummary,clean,fit} from '../src/tui/format.ts'
import {audit,gate,amend} from '../src/governance/audit.ts'

import {outcome} from '../src/tui/thread.ts'
import {parseCommand} from '../src/cli/help.ts'
import {recent,follow,progressLine} from '../src/orchestration/logs.ts'

function format(data:unknown) {
  if (typeof data === 'string') return data.split('\n').map(clean).join('\n')
  if (Array.isArray(data)) return data.map(clean).join('\n')
  return Object.entries(data??{}).map(([k,v]) =>
    k.padEnd(16) + clean(v && typeof v==='object' ? JSON.stringify(v) : v)).join('\n')
}
function roster(view:Fields, width:number, style?:(key:string,value:string,row:Fields)=>string) {
  const fields:[string,number][]=[['task',16],['vendor',14],['state',18],['tokens',16],['left',7],['model',20]]
  const notes=view.tasks.some((t:Fields)=>t.note)
  if (notes && !style) fields.push(['note',24])
  fields.push(['effort',8],['session',36])
  if (notes && style) fields.push(['note',24])
  if (style && width<67) {
    fields.splice(0,fields.length,['task',Math.max(8,Math.min(30,width-(width>=41?31:28)))],['state',16],['tokens',10])
    if (width>=41) fields.unshift(['icon',2])
  }
  let remaining=width
  const visible=fields.filter(([,w])=>{remaining-=w+1;return remaining>=-1})
  const padding=style?' '.repeat(width-Math.max(0,visible.reduce((n,[,size])=>n+size+1,-1))):''
  const line = (row?:Fields) => {
    const cells=visible.map(([key, size]) =>{
      if (key==='icon') return fit(row?.vendor.split(' ')[0]??'',size)
      const value=row?row[key]:key.toUpperCase()
      const cell=style && key==='task' && value.length>size?value.slice(0,size-1)+'…':fit(value,size)
      return row && style ? style(key,cell,row) : cell
    }).join(' ')
    return style ? cells+padding : cells.trimEnd()
  }
  const title=`CODING FLEET  ${view.fleet}   ${view.head.slice(0,8)}   ${view.slots} free   ${view.progress.nextAction}   audit ${view.audit}`
  return [Number.isFinite(width)?fit(title,width).trimEnd():title,
          line(), ...view.tasks.map((r:Fields) => line(r))]
}

function overview(rows:ReturnType<typeof summaries>) {
  return ['RUN               STATE                TASKS    TOKENS       PR       OBJECTIVE',
    ...rows.map(r=>[fit(r.fleet,Math.max(17,r.fleet.length)),fit(r.state,20),fit(r.done+'/'+r.tasks,8),
      fit(r.tokens===null?'?':r.tokens+(r.partial?'+':''),12),fit(r.pr?'#'+r.pr:'—',8),fit(r.objective,60).trimEnd()].join(' '))].join('\n')
}

// Set once a Run is selected, to credit a leader's successful work command to its turn.
let acted:{dir:string,cmd:string,sub?:string,name?:string}|undefined
async function main() {
  const tty=!!(stdin.isTTY && stdout.isTTY && process.env.TERM!=='dumb')
  const {a,cmd,name,sub,usage}=parseCommand(tty)
  if (usage) return console.log(usage)
  const panel=cmd==='tui'||a.watch
  need(!panel || (tty && !a.json && !name),'Interactive display requires a terminal and no task filter')
  const filters=(['ready','blocked','running'] as const).filter(key=>a[key])
  need(!filters.length || (!a.watch && !name && filters.length===1),'Use one status filter without a task')
  need(cmd!=='discover'||a.models||(!a.agent&&!a.transport),'Use discover --models with --agent')
  need(cmd!=='doctor'||!a.transport||(a.agent && a.transport==='acp'),'Specify an agent for --transport acp')
  need(a.note===undefined || (name==='leader' && a.message===undefined && a.key===undefined && !a['require-ack']),'Use send leader --note TEXT alone')
  if (a.tail!==undefined) {
    need(/^[1-9]\d{0,3}$/.test(a.tail) && Number(a.tail)<=1000,'Tail must be 1–1000')
    a.tail=Number(a.tail)
  }
  need(cmd!=='resume'||name!=='leader'||!a.timeout,'Leader uses its original timeout')
  need(!a.dispatch || a.wait,'Invalid dispatch')
  if (cmd==='ask' && a.approval) a.human=true
  need(!a.once || (!process.env.FLEET_ROLE && name!=='review'),'Only a user can authorize one extra task attempt')
  need(!a.option || cmd==='gates' || a.human,'Options require a decision gate')
  a.timeout=Number(a.timeout??900)
  need(Number.isInteger(a.timeout) && a.timeout>0 && a.timeout<=3600,'Timeout must be 1–3600 seconds')
  if (a.vendors!==undefined) need(!process.env.FLEET_ROLE && ['run','init','tui'].includes(cmd),'Set --vendors at user startup')
  if (a.permissions!==undefined || a.publish!==undefined) need(!process.env.FLEET_ROLE,'Only a user can set permissions or publication at startup')
  need(a.permissions===undefined || ['auto','ask'].includes(a.permissions),'Use --permissions auto or ask')
  need(a.publish===undefined || ['draft','ready'].includes(a.publish),'Use --publish draft or ready')
  if (process.env.FLEET_ROLE) {
    need(!a.fleet || a.fleet===process.env.FLEET_NAME,'Wrong fleet')
    a.fleet=process.env.FLEET_NAME
    need(process.env.FLEET_ROLE==='leader' || ['ask','ack','gates','inbox','send','status','verify','diff'].includes(cmd),'Worker cannot coordinate')
    need(!['run','tui','wake','approve'].includes(cmd) && sub!=='resolve' && !a.watch,'Recursive leader disabled')
  }
  if (a.version) {
    const version=JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8')).version
    return console.log('v'+version)
  }
  if (cmd==='update') {
    need(!process.env.FLEET_ROLE,'Updates must be initiated by the user')
    execFileSync('sh',['install.sh','--update'],{cwd:fileURLToPath(new URL('../',import.meta.url)),stdio:'inherit'})
    return
  }
  const repo=a.repo??'.'
  const output=(data:unknown)=>console.log(a.json || typeof data==='object' ? JSON.stringify(data,null,2) : format(data))
  if (cmd==='doctor') {
    const d:ReturnType<typeof doctor> & {acp?:Fields,github?:string}=doctor(repo,a.tool)
    if (a.agent) {
      need(Object.hasOwn(d.tools,a.agent),'Agent not installed')
      d.agents=d.agents.filter(x=>x.tool===a.agent)
      d.tools={[a.agent]:d.tools[a.agent]}
    }
    if (a.transport) d.acp=await probeAcp(d,a.tool)
    d.github=githubStatus(d.root)
    if (d.git!=='ok'||d.local!=='ok'||!Object.keys(d.tools).length) process.exitCode=1
    if (a.json) return output(d)
    const color=process.stdout.isTTY && !('NO_COLOR' in process.env) && process.env.TERM!=='dumb'
    const paint=(s:string,code:number)=>color?'\x1b['+code+'m'+s+'\x1b[0m':s
    const row=(icon:string,tone:number,label:string,detail:string)=>'  '+paint(icon,tone)+' '+fit(label,9)+detail
    const gitOk=d.git==='ok' && d.local==='ok'
    const envLines=[
      paint('Environment',1),
      row(gitOk?'✓':'✗',gitOk?32:31,'Git',clean(d.git==='ok'?d.local:d.git)),
      row(d.github==='ok'?'✓':'·',d.github==='ok'?32:2,'GitHub',clean(d.github??'unknown')),
      ...(a.agent && a.agent!=='codex'?[]:[d.codex==='ok'?row('✓',32,'Codex','ok'):
        !d.codex?row('·',2,'Codex',paint('not installed',2)):
        row('✓',32,'Codex','auto ok'+paint(' (ask sandbox: '+clean(d.codex)+')',2))]),
      ...(d.acp?[row('✓',32,'ACP v1',clean(a.tool)+' · '+clean(d.acp.resume??'no resume'))]:[])
    ]
    const installed=d.agents.filter(x=>x.installed)
    const agentLines=[
      paint('Agents ('+installed.length+')',1),
      ...(installed.length?installed.map(x=>{
        const req=x.vendor==='backend'?'requires --provider/--model':x.requiresModel?'requires --model':''
        const effortText=x.effort?'effort: yes':'effort: —'
        const effort=req?fit(effortText,14):effortText
        return ('  '+fit(x.tool,11)+fit(x.transports.join('/'),10)+(x.effort?effort:paint(effort,2))+(req?paint(req,2):'')).trimEnd()
      }):['  '+paint('✗',31)+' none found'])
    ]
    const footer=installed.length?['',paint('Login and quota are not checked (no model calls).',2)]:[]
    return console.log([...envLines,'',...agentLines,...footer].join('\n'))
  }
  if (cmd==='discover') {
    if (!a.models) return output(discover())
    const rows=await catalogs(repo,a.tool,a.transport)
    if (a.json) return output(rows)
    console.log('AGENT       PROVIDER          MODEL                                   EFFORT  SOURCE')
    for (const r of rows) for (const m of r.models.length?r.models:[{provider:r.provider,model:r.source==='default'?'native default':'?'}]) {
      console.log(fit(r.tool,11),fit(m.provider,17),fit(m.model,39),fit(r.effort?'flag':'—',7),r.source)
    }
    return console.log('Login and quota unknown. Effort indicates CLI flag support only.')
  }
  if (cmd==='verify') {
    need(a.base && !!a.head!==!!a.worktree,'Supply --base and exactly one of --head or --worktree')
    const data=verify(repo,a.base,a.head,a.protect)
    process.exitCode=data.code
    return output(data)
  }
  if (cmd==='init') {
    need(name,'Supply a plan file')
    const plan=json(name)
    need(!a.fleet || a.fleet===plan.name,'Fleet name mismatch')
    const pinned=init(repo,plan,vendorList(a.vendors),{permissions:a.permissions,autoPublish:a.publish})
    acted={dir:location(repo,plan.name).dir!,cmd}
    return output(pinned)
  }
  async function runLeader(dir:string,resume?:Fields) {
    const live=!a.json && process.stderr.isTTY
    const color=live && !('NO_COLOR' in process.env) && process.env.TERM!=='dumb'
    const paint=(s:string,code:number)=>color?'\x1b['+code+'m'+s+'\x1b[0m':s
    let timer:NodeJS.Timeout|undefined, seenLog='', offset=0, pending=''
    if (live) {
      const s=read(dir), tool=resume?.agent && resume.agent!=='auto'?resume.agent:s.leader?.agent?.tool
      process.stderr.write(paint('▸ ',36)+paint(s.name,1)+paint(' · '+(tool??'leader')+' · running (open `fleet` in another pane for dashboard)\n',2))
      const poll=()=>{
        try {
          const run=read(dir).leader?.runs.at(-1)
          if (!run?.log || !existsSync(run.log)) return
          if (run.log!==seenLog) {seenLog=run.log;offset=0;pending=''}
          const size=statSync(run.log).size
          if (size<=offset) return
          const fd=openSync(run.log,'r')
          try {
            const buf=Buffer.alloc(Math.min(size-offset,65536))
            const n=readSync(fd,buf,0,buf.length,offset)
            offset+=n
            const chunk=pending+buf.subarray(0,n).toString('utf8')
            const cut=chunk.lastIndexOf('\n')
            if (cut<0) {pending=chunk.slice(-65536);return}
            pending=chunk.slice(cut+1)
            for (const line of chunk.slice(0,cut).split('\n')) {
              const step=progressLine(line,run)
              if (step) process.stderr.write('  '+paint(step.icon,step.tone)+' '+clean(step.text).slice(0,160)+'\n')
            }
          } finally {closeSync(fd)}
        } catch {}
      }
      timer=setInterval(poll,400)
    }
    let result:Fields
    try { result=await wake(dir,resume,cmd==='handoff') }
    finally { clearInterval(timer) }
    const pr=read(dir).pr
    if (pr) result.url=pr.url
    if (cmd!=='wake' && result.state==='blocked' && !(a.once && result.lastTurn==='passed')) process.exitCode=1
    if (a.json) return output(result)
    const ok=result.state!=='blocked' && !result.error
    const outColor=process.stdout.isTTY && !('NO_COLOR' in process.env) && process.env.TERM!=='dumb'
    const outPaint=(s:string,code:number)=>outColor?'\x1b['+code+'m'+s+'\x1b[0m':s
    const summary=result.state===result.progress.nextAction?clean(result.state):clean(result.state)+' · next: '+clean(result.progress.nextAction)
    console.log(outPaint(ok?'✓ ':'! ',ok?32:31)+outPaint(result.fleet,1)+' · '+summary+
      outPaint(' (turns: '+result.turns+', remaining: '+result.remaining+')',2))
    if (result.error) console.log(outPaint('Error: '+clean(result.error),31))
    if (result.answer) console.log('\n'+String(result.answer).split('\n').map(clean).join('\n'))
    if (pr) console.log('\n'+prLink(pr))
    return
  }
  if (cmd==='run') {
    const {dir,duplicate}=start(repo,a,name)
    if (!a.json && stdin.isTTY && stdout.isTTY) {
      if (!duplicate) background(dir,'wake')
      const {dashboard}=await import('../src/tui/dashboard.ts')
      return dashboard(dir,repo,'tui',roster,format,fit,a,attachTarget,true)
    }
    if (!duplicate) return runLeader(dir)
    const data=view(dir)
    return output({fleet:data.fleet,duplicate,state:read(dir).leader.state,progress:data.progress,head:data.head})
  }
  const {home,list}=location(repo)
  if (cmd==='tui' && (!list.length || (!a.fleet && (list.length>1 || a.agent)))) {
    const {createInterface}=await import('node:readline/promises')
    const rl=createInterface({input:stdin,output:stdout})
    try {
      if (list.length>1) {
        console.log(overview(summaries(home,list)))
        a.fleet=(await rl.question('Run name or Enter to start: ')).trim()
        need(!a.fleet || list.includes(a.fleet),'Unknown fleet')
      }
      if (!list.includes(a.fleet)) {
        if (!a.fleet) delete a.fleet
        const agent=choose(repo,a)
        const goal=(await rl.question('Coding Fleet · '+agent.tool+' ('+clean(agent.binary)+') · enter objective to start: ')).trim()
        if (!goal) return
        const dir=bootstrap(repo,a,goal,agent)
        a.fleet=read(dir).name
        list.push(a.fleet)
        background(dir,'wake')
      }
    } finally {rl.close()}
  }
  if (cmd==='list') {
    const rows=summaries(home,list)
    return output(a.json?rows:overview(rows))
  }
  need(a.fleet || list.length===1,list.length?'Select --run NAME from '+list.join(', '):'No runs here. Use fleet run GOAL.')
  const {dir}=location(repo,a.fleet??list[0])
  need(dir && list.includes(a.fleet??list[0]),'Unknown fleet')
  acted={dir,cmd,sub,name}
  if (!panel) {
    if (cmd==='pr') {
      const pr:Fields=delivery(dir,sub??'view',a)
      if (sub==='allow') return output(pr)
      if (sub==='checks') process.exitCode=pr.stale?2:({none:0,passed:0,failed:1,pending:8}[pr.ci as "none"|"passed"|"failed"|"pending"]??2)
      if (a.json) return output(pr)
      console.log(clean(prSummary(pr)))
      if (sub==='checks') for (const c of pr.checks) console.log(clean(c.state+'  '+c.name))
      if (pr.action) console.log(clean(pr.action))
      return console.log(prLink(pr))
    }
    if (cmd==='status') {
      const snapshot=read(dir), full=view(dir,name,snapshot)
      const data=filters.length?filtered(full,filters[0]):full
      if (name) {
        const result=outcome(snapshot,name,full.head)
        if (a.json) return output({...data,result})
        return console.log([...result,format(data.tasks[0])].join('\n'))
      }
      if (a.json) return output(data)
      console.log(roster(data,stdout.columns||Infinity).join('\n'))
      if (data.pr) console.log(clean(prSummary(data.pr))+'\n'+prLink(data.pr))
      return
    }
    if (cmd==='inbox') return output(inbox(dir,a))
    if (cmd==='ack') return output(ack(dir,name))
    if (cmd==='gates' && !sub) return output(gates(dir))
    if (sub==='create') return output(openGate(dir,name,a.message,a))
    if (sub==='resolve') {
      const result=resolveGate(dir,name,a.message)
      if (!result.duplicate && read(dir).leader) background(dir,'wake')
      return output(result)
    }
    if (cmd==='ask') return output(await ask(dir,name,a))
    if (cmd==='reply') return output(reply(dir,name,a.message))
    if (cmd==='send') {
      if (a.note!==undefined) return output(progressNote(dir,a.note))
      const message=send(dir,name,a.message,{key:a.key,required:a['require-ack']})
      if (!message.duplicate && name==='leader') background(dir,'wake')
      return output(message)
    }
    if (cmd==='resume') {
      need(name!=='review','Review cannot resume. Use fleet recover review for an abandoned audit, then inspect before fleet audit.')
      const s=read(dir), target=name==='leader'?s.leader:task(s,name)
      need(!target?.checking && !target?.dispatch && target?.state!=='running',
        'Check fleet status '+name+'. If the controller and process group exited, run fleet recover '+name+' first.')
    }
    if (name==='leader' && (cmd==='resume'||cmd==='handoff')) {
      if (cmd==='handoff') need(a.agent && a.agent!=='auto' && a.agent!=='native' && !a.reviewer && !a['native-stopped'],'Select an explicit CLI leader')
      return runLeader(dir,a)
    }
    if (cmd==='wake') return runLeader(dir)
    if (cmd==='dispatch' && !a.wait) return output(dispatch(dir,name,a.timeout,a['verify-only'],a.once))
    if (cmd==='brief') {
      const s=read(dir)
      return output(nativeBrief(s,name==='review'?undefined:task(s,name)))
    }
    if (cmd==='history') return output(read(dir))
    if (cmd==='attach') {
      const target=attachTarget(dir,name??'leader')
      if (a.json) return output(target)
      const r=spawnSync(target.argv[0],target.argv.slice(1),{cwd:target.cwd,stdio:'inherit'})
      if (r.error) throw r.error
      if (r.status) process.exitCode=r.status
      return
    }
    if (cmd==='logs') {
      if (a.follow) return follow(dir,name,a,line=>console.log(a.json?JSON.stringify(line):line))
      return output(recent(dir,name,a))
    }
    if (cmd==='diff') return output(diff(dir,name))
    if (cmd==='stop'||cmd==='recover') return output(control(dir,name,a,cmd))
    if (cmd==='approve'||cmd==='repair') return output(amend(dir,cmd,a))
    if (['claim','finish','cleanup','bind','handoff'].includes(cmd))
      return output(await ({claim,finish,cleanup,bind,handoff})[cmd as "claim"|"finish"|"cleanup"|"bind"|"handoff"](dir,name,a))
    const result:Fields=cmd==='gate'?gate(dir):cmd==='audit'?await audit(dir,a):a.dispatch?await dispatchedRun(dir,name,a):await launch(dir,name,a,cmd)
    if (['dispatch','resume'].includes(cmd) && !result.userStopped && read(dir).leader) background(dir,'wake')
    if (!['pass','passed'].includes(result.state??"")) process.exitCode=result.state==='review_required'?3:1
    return output(result)
  }

  const {dashboard}=await import('../src/tui/dashboard.ts')
  dashboard(dir,repo,a.watch?'watch':cmd,roster,format,fit,a,attachTarget)
}

function attachTarget(dir:string,target='leader') {
  need(!process.env.FLEET_ROLE,'Only a user can attach interactively')
  const s=read(dir)
  need(target!=='review','Attach works on leader or worker sessions, not reviews')
  const owner=target==='leader'?s.leader:task(s,target)
  need(owner,'No '+target+' session to attach')
  need(owner.agent?.tool && owner.agent.tool!=='native','Attach works on managed CLI sessions only')
  const run=owner.runs?.at(-1)
  need(owner.state!=='running' || !!(run?.owner && exited(run)),'Wait for or stop the active turn before attaching')
  need(run && identified(run) && run.session,'No confirmed session to attach yet')
  const cwd=target==='leader'?s.root:(owner.worktree && existsSync(owner.worktree)?owner.worktree:s.root)
  return {task:target,tool:owner.agent.tool,cwd,argv:attachArgs(owner.agent,run.session)}
}

main().then(()=>{
  if (acted && process.env.FLEET_ROLE==='leader' && !process.exitCode && leaderWork(acted.cmd,acted.sub,acted.name))
    edit(acted.dir,s=>{
      if (s.leader?.state==='running' && s.leader.runs.at(-1)?.id===process.env.FLEET_TURN)
        s.leader.actions=(s.leader.actions??0)+1
    })
}).catch(e=>{
  if (process.argv.includes('--json')) console.log(JSON.stringify({status:'error',message:clean(e.message)}))
  else console.error(clean(e.message))
  process.exitCode=2
})
