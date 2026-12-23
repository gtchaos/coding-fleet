#!/usr/bin/env node
/** Terminal client. Host commands and human-readable inspection share the same local state. */
import type {Fields} from '../src/types.ts'
import {execFileSync} from 'node:child_process'
import {readFileSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {parseArgs} from 'node:util'
import {stdin,stdout} from 'node:process'
import {json,need,verify} from '../src/governance/git.ts'
import {nativeBrief} from '../src/governance/brief.ts'
import {location,init,view,read,task,summaries,filtered} from '../src/store/store.ts'
import {dispatch,dispatchedRun} from '../src/orchestration/dispatch.ts'
import {claim,bind,launch,control,diff,handoff,finish,cleanup} from '../src/orchestration/workers.ts'
import {githubStatus} from '../src/integrations/github.ts'
import {doctor,probeAcp,catalogs} from '../src/agents/doctor.ts'
import {discover,vendorList} from '../src/agents/agents.ts'
import {bootstrap,start,choose,background,wake,send,ask,reply} from '../src/orchestration/leader.ts'
import {progressNote,inbox,ack,openGate,gates,resolveGate} from '../src/orchestration/protocol.ts'
import {delivery} from '../src/orchestration/delivery.ts'
import {prLink,prSummary,clean} from '../src/tui/format.ts'
import {audit,gate,amend} from '../src/governance/audit.ts'

import {commands,help} from '../src/tui/help.ts'
import {recent,follow} from '../src/orchestration/logs.ts'

function fit(value:unknown, width:number) {
  let text = '', n = 0
  for (const ch of clean(value)) {
    const size = /[\p{Extended_Pictographic}\p{Script=Han}\u3000-\u9fff\uac00-\ud7af\uff01-\uff60]/u.test(ch)
      ? 2 : /\p{Mark}/u.test(ch) ? 0 : 1
    if (n + size > width) break
    text += ch
    n += size
  }
  return text + ' '.repeat(width - n)
}
function format(data:unknown) {
  if (typeof data === 'string') return data.split('\n').map(clean).join('\n')
  if (Array.isArray(data)) return data.map(clean).join('\n')
  return Object.entries(data??{}).map(([k,v]) =>
    k.padEnd(12) + clean(Array.isArray(v) ? JSON.stringify(v) : v)).join('\n')
}
function roster(view:Fields, width:number, tokens = false) {
  const fields:[string,number][] = [['task', 16], ['state', 16], ['tokens', 16], ['vendor', 14]]
  if (!tokens) fields.push(['model', 20], ['effort', 9], ['session', 36])
  if (!tokens && view.tasks.some((t:Fields)=>t.note)) fields.splice(2,0,['note',32])
  const visible = fields.filter((_, i) => fields.slice(0,i).reduce((n,[,w]) => n+w+1,0)+4 < width)
  const line = (row?:Fields) => visible.map(([key, size]) =>
    fit(row ? row[key] : key.toUpperCase(), size)).join(' ').trimEnd()
  return [`CODING FLEET  ${view.fleet}   ${view.head.slice(0,8)}   ${view.slots} free   ${view.progress.nextAction}   audit ${view.audit}`,
          line(), ...view.tasks.map((r:Fields) => line(r))]
}

function overview(rows:ReturnType<typeof summaries>) {
  return ['RUN               STATE                TASKS    TOKENS       PR       OBJECTIVE',
    ...rows.map(r=>[fit(r.fleet,Math.max(17,r.fleet.length)),fit(r.state,20),fit(r.done+'/'+r.tasks,8),
      fit(r.tokens===null?'?':r.tokens+(r.partial?'+':''),12),fit(r.pr?'#'+r.pr:'—',8),fit(r.objective,60).trimEnd()].join(' '))].join('\n')
}

async function main() {
  const string={type:'string'} as const, bool={type:'boolean'} as const
  const {values,positionals}=parseArgs({allowPositionals:true,options:{
    'require-ack':bool,ack:{...string,multiple:true},vendors:string,brief:string,draft:bool,title:string,body:string,option:{...string,multiple:true},take:bool,pending:bool,human:bool,key:string,dispatch:string,approval:bool,retry:bool,reviewer:string,agent:string,message:string,repo:string, fleet:{...string,short:'f'}, json:bool, version:{...bool,short:'V'},help:{...bool,short:'h'},
    run:string,wait:bool,note:string,models:bool,follow:bool,tail:string,stderr:bool,raw:bool,ready:bool,running:bool,blocked:bool,
    once:bool,timeout:string, 'verify-only':bool, session:string, attempt:string, base:string,
    head:string,worktree:bool,protect:{...string,multiple:true},model:string,effort:string,
    provider:string,transport:string,tool:string,summary:string,'native-stopped':bool,tokens:string,
    review:string,plan:string,commit:string,reason:string
  }})
  const a:Fields={...values}
  if (a.help) return console.log(help(positionals[0]))
  const tty=stdin.isTTY && stdout.isTTY && process.env.TERM!=='dumb'
  if (positionals.length===1 && !Object.hasOwn(commands,positionals[0]) && /[\s\p{Script=Han}]/u.test(positionals[0]))
    positionals.unshift('run')
  const [cmd=tty && !a.json?'tui':'status',name]=positionals
  if (a.agent!==undefined || a.tool!==undefined) {
    need(a.agent===undefined || a.tool===undefined,'Specify one --agent')
    a.agent??=a.tool
    need(a.agent && (['run','tui','handoff','doctor'].includes(cmd) || (cmd==='discover' && a.models)),'Unsupported --agent for this command')
    a.tool=a.agent
  }
  for (const key of ['model','effort','provider']) {
    need(a[key]===undefined || ['run','tui','handoff'].includes(cmd) || (key!=='provider' && cmd==='bind'),'Unsupported --'+key)
  }
  need(!a.wait || cmd==='dispatch','Use --wait with dispatch')
  if (a.run!==undefined) {
    need(a.run && !a.fleet,'Specify one run')
    a.fleet=a.run
  }
  if (cmd==='discover') {
    for (const key of Object.keys(values))
      need(['repo','fleet','run','json','models','agent','tool','transport'].includes(key),'Unsupported discover option --'+key)
  }
  const panel=cmd==='tui'||cmd==='watch'
  const arg=Object.hasOwn(commands,cmd) && commands[cmd][0]
  need(arg!==false && positionals.length<=2 && (name ? !!arg : !arg || arg.startsWith('['))
    && (!panel || (tty && !a.json)),'Check arguments or run fleet --help')
  const filters=(['ready','blocked','running'] as const).filter(key=>a[key])
  need(!filters.length || (cmd==='status' && !name && filters.length===1),'Use one status filter without a task')
  need(!a.models || cmd==='discover','Use --models with discover')
  need(a.note===undefined || (cmd==='send' && name==='leader' && a.message===undefined && a.key===undefined && !a['require-ack']),'Use send leader --note TEXT alone')
  need(cmd==='logs' || !(a.follow || a.stderr || a.raw || a.tail!==undefined),'Log options require logs TASK')
  if (a.tail!==undefined) {
    need(/^[1-9]\d{0,3}$/.test(a.tail) && Number(a.tail)<=1000,'Tail must be 1–1000')
    a.tail=Number(a.tail)
  }
  need(cmd!=='pr'||!name||['allow','create','open'].includes(name),'Use fleet pr [allow|create|open]')
  need(!a.draft || cmd==='pr' && ['allow','create'].includes(name),'Use --draft with pr allow or create')
  need(!a['require-ack'] || cmd==='send','Use --require-ack with send')
  need(!a.ack || cmd==='bind','Use --ack with native bind')
  need(!a.transport || (cmd==='discover' && a.models) || ['run','tui','handoff'].includes(cmd),'Pin transport at startup or handoff')
  need(!a.dispatch || cmd==='dispatch' && a.wait,'Invalid dispatch')
  need(!a.retry || cmd==='fix','Use --retry with fix')
  need(!a.approval || ['ask','gate-create'].includes(cmd),'Use --approval with ask or gate-create')
  if (cmd==='ask' && a.approval) a.human=true
  need(!(a.title!==undefined || a.body!==undefined) || cmd==='pr' && name==='create','Use PR options with pr create')
  need(!a.once || (['resume','handoff'].includes(cmd) && !process.env.FLEET_ROLE && !['leader','review'].includes(name)),'Only a user can authorize one extra task attempt')
  need(!a['verify-only'] || ['dispatch','resume'].includes(cmd),'Use --verify-only with dispatch or resume')
  need(!a.option || cmd==='gate-create' || (cmd==='ask' && a.human),'Options require a decision gate')
  need(!a.human || cmd==='ask','Use --human with ask')
  need(a.key===undefined || ['run','send','ask','gate-create'].includes(cmd),'Unsupported idempotency key')
  a.timeout=Number(a.timeout??900)
  need(Number.isInteger(a.timeout) && a.timeout>0 && a.timeout<=3600,'Timeout must be 1–3600 seconds')
  if (a.vendors!==undefined) need(!process.env.FLEET_ROLE && ['run','init','tui'].includes(cmd),'Set --vendors at user startup')
  if (process.env.FLEET_ROLE) {
    need(!a.fleet || a.fleet===process.env.FLEET_NAME,'Wrong fleet')
    a.fleet=process.env.FLEET_NAME
    need(process.env.FLEET_ROLE==='leader' || ['ask','ack','gates','gate-create','inbox','send','status','usage','verify','diff'].includes(cmd),'Worker cannot coordinate')
    need(!['run','tui','wake','approve','gate-resolve'].includes(cmd),'Recursive leader disabled')
  }
  if (a.version || cmd==='version') {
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
    if (a.tool) d.acp=await probeAcp(d,a.tool)
    d.github=githubStatus(d.root)
    if (d.local!=='ok'||d.codex && d.codex!=='ok'||!Object.keys(d.tools).length) process.exitCode=1
    return output(a.json?d:['Agents   '+(Object.keys(d.tools).join(', ')||'none'),
      'Git      '+d.local,'GitHub   '+d.github,'Codex    '+(d.codex??(d.tools.codex?'not probed':'not installed')),
      ...d.agents.filter(x=>x.installed).map(x=>x.tool+'   '+x.transports.join('/')+' · effort '+(x.effort?'supported':'n/a')+' · login unknown'),
      ...(d.acp?['ACP v1   '+a.tool+' · '+(d.acp.resume??'no resume')]:[])].join('\n'))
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
    return output(init(repo,plan,vendorList(a.vendors)))
  }
  async function runLeader(dir:string,resume?:Fields) {
    const result:Fields=await wake(dir,resume)
    const pr=read(dir).pr
    if (pr) result.url=pr.url
    if (cmd!=='wake' && result.state==='blocked') process.exitCode=1
    output(a.json?result:{...result,progress:result.progress.nextAction})
    if (pr && !a.json) console.log(prLink(pr))
    return
  }
  if (cmd==='run') {
    const {dir,duplicate}=start(repo,a,name)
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
  if (!panel) {
    if (['pr','checks','fix'].includes(cmd)) {
      const pr:Fields=delivery(dir,cmd==='pr'?name??'view':cmd,a)
      if (name==='allow') return output(pr)
      if (cmd==='checks') process.exitCode=pr.stale?2:({none:0,passed:0,failed:1,pending:8}[pr.ci as "none"|"passed"|"failed"|"pending"]??2)
      if (a.json) return output(pr)
      console.log(clean(prSummary(pr)))
      if (cmd==='checks') for (const c of pr.checks) console.log(clean(c.state+'  '+c.name))
      if (pr.action) console.log(clean(pr.action))
      return console.log(prLink(pr))
    }
    if (cmd==='status'||cmd==='usage') {
      const full=view(dir,name)
      const data=filters.length?filtered(full,filters[0]):full
      if (a.json) return output(data)
      if (cmd==='status' && name) return console.log(format(data.tasks[0]))
      console.log(roster(data,Infinity,cmd==='usage').join('\n'))
      if (data.pr && cmd==='status') console.log(clean(prSummary(data.pr))+'\n'+prLink(data.pr))
      return
    }
    if (cmd==='inbox') return output(inbox(dir,a))
    if (cmd==='ack') return output(ack(dir,name))
    if (cmd==='gates') return output(gates(dir))
    if (cmd==='gate-create') return output(openGate(dir,name,a.message,a))
    if (cmd==='gate-resolve') {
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
    if (cmd==='resume' && name==='leader') return runLeader(dir,a)
    if (cmd==='wake') return runLeader(dir)
    if (cmd==='dispatch' && !a.wait) return output(dispatch(dir,name,a.timeout,a['verify-only']))
    if (cmd==='brief') {
      const s=read(dir)
      return output(nativeBrief(s,name==='review'?undefined:task(s,name)))
    }
    if (cmd==='history') return output(read(dir))
    if (cmd==='logs') {
      if (a.follow) return follow(dir,name,a,line=>console.log(a.json?JSON.stringify(line):line))
      return output(recent(dir,name,a))
    }
    if (cmd==='diff') return output(diff(dir,name))
    if (cmd==='stop'||cmd==='recover') {
      const result=control(dir,name,a,cmd)
      if (cmd==='recover' && !['review','leader'].includes(name) && read(dir).leader) background(dir,'wake')
      return output(result)
    }
    if (cmd==='approve'||cmd==='repair') return output(amend(dir,cmd,a))
    if (['claim','finish','cleanup','bind','handoff'].includes(cmd))
      return output(await ({claim,finish,cleanup,bind,handoff})[cmd as "claim"|"finish"|"cleanup"|"bind"|"handoff"](dir,name,a))
    const result=cmd==='gate'?gate(dir):cmd==='audit'?await audit(dir,a):a.dispatch?await dispatchedRun(dir,name,a):await launch(dir,name,a,cmd)
    if (['dispatch','resume'].includes(cmd) && read(dir).leader) background(dir,'wake')
    if (!['pass','passed'].includes(result.state??"")) process.exitCode=result.state==='review_required'?3:1
    return output(result)
  }

  const {dashboard}=await import('../src/tui/dashboard.ts')
  dashboard(dir,repo,cmd,roster,format,fit,a)
}

main().catch(e=>{
  if (process.argv.includes('--json')) console.log(JSON.stringify({status:'error',message:clean(e.message)}))
  else console.error(clean(e.message))
  process.exitCode=2
})
