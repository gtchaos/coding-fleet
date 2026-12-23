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
import {location,init,view,read,task} from '../src/store/store.ts'
import {dispatch,dispatchedRun} from '../src/orchestration/dispatch.ts'
import {claim,bind,launch,control,inspect,handoff,finish,cleanup} from '../src/orchestration/workers.ts'
import {githubStatus} from '../src/integrations/github.ts'
import {doctor,probeAcp} from '../src/agents/doctor.ts'
import {discover,vendorList} from '../src/agents/agents.ts'
import {bootstrap,choose,background,wake,send,ask,reply} from '../src/orchestration/leader.ts'
import {inbox,ack,openGate,gates,resolveGate} from '../src/orchestration/protocol.ts'
import {delivery} from '../src/orchestration/delivery.ts'
import {prLink,prSummary,clean} from '../src/tui/format.ts'
import {audit,gate,amend} from '../src/governance/audit.ts'

// One command catalog for help and positional validation.
const commands:Record<string,string[]> = {
  update:['','Install the latest stable GitHub Release'],
  version:['','Print the installed version'],
  pr:['[allow|create|open]','View, authorize once, publish [--draft] or open the PR'],
  checks:['','Show GitHub checks for the PR'],
  fix:['','Request local PR repair [--retry]'],
  doctor:['','Check Git and agent support [--tool agy for ACP handshake]'],
  start:['GOAL','Start a leader [--agent TOOL] [--transport acp] [--vendors LIST]'],
  send:['TO','Queue --message TEXT [--require-ack] [--key KEY]'],
  inbox:['','Inspect events [--pending] or claim new mail [--take]'],
  ack:['ID','Confirm processing an event'],
  'gate-create':['TASK','Pause [--approval] --message TEXT [--option LABEL] [--key KEY]'],
  gates:['','Show unresolved decisions'],
  'gate-resolve':['ID','Record a human decision --message TEXT'],
  ask:['TEXT','Worker waits for a decision [--human|--approval] [--key KEY]'],
  reply:['ID','Answer a question with --message TEXT'],
  wake:['','Drain pending events in the same leader session'],
  dispatch:['TASK','Run asynchronously [--verify-only after handoff]'],
  tui:['','Interactive terminal (default when attached)'],
  watch:['','Read-only live roster'],
  list:['','List local fleets'],
  status:['[TASK]','Roster or task details'],
  usage:['[TASK]','Reported tokens across attempts'],
  logs:['TASK','Last 100 output lines (64 KiB)'],
  diff:['TASK','Patch and untracked names'],
  stop:['TASK','Request stop of one managed attempt'],
  resume:['TASK','Resume worker or leader [--session ID] [--verify-only] [--once]'],
  history:['','Private evidence and audit history'],
  discover:['','Find local CLI paths'],
  init:['FILE','Pin a trusted plan'],
  claim:['TASK','Reserve a worktree'],
  run:['TASK','Start assigned CLI [--verify-only after handoff]'],
  brief:['TASK|review','Get instructions for a native session'],
  bind:['TASK','Record native --session REF --brief ID [--tokens N]'],
  finish:['TASK','Accept a scoped commit [--session REF]'],
  handoff:['TASK|review','--tool TOOL --summary TEXT [--reviewer TOOL] [--once]'],
  recover:['TASK','Inspect abandoned worker or review'],
  cleanup:['TASK','Remove a clean integrated worktree'],
  verify:['','--base SHA (--head SHA | --worktree)'],
  audit:['','Run checks and peer review [--review FILE]'],
  gate:['','Require current passing evidence'],
  approve:['','Record human approval --commit SHA --reason TEXT'],
  repair:['','Add scoped work --plan FILE --commit SHA --reason TEXT']
}
const usage=['Coding Fleet','', 'fleet [--repo PATH] [-f NAME] [command] [TASK] [--json]', '',
  ...Object.entries(commands).map(([name,[arg,help]])=>'  '+(name+' '+arg).padEnd(24)+help),
  '', 'Native controls stay in the host. ~ denotes requested settings.'].join('\n')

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
  const visible = fields.filter((_, i) => fields.slice(0,i).reduce((n,[,w]) => n+w+1,0)+4 < width)
  const line = (row?:Fields) => visible.map(([key, size]) =>
    fit(row ? row[key] : key.toUpperCase(), size)).join(' ').trimEnd()
  return [`CODING FLEET  ${view.fleet}   ${view.head.slice(0,8)}   ${view.slots} free   ${view.progress.nextAction}   audit ${view.audit}`,
          line(), ...view.tasks.map((r:Fields) => line(r))]
}

async function main() {
  const string={type:'string'} as const, bool={type:'boolean'} as const
  const {values,positionals}=parseArgs({allowPositionals:true,options:{
    'require-ack':bool,ack:{...string,multiple:true},vendors:string,brief:string,draft:bool,title:string,body:string,option:{...string,multiple:true},take:bool,pending:bool,human:bool,key:string,dispatch:string,approval:bool,retry:bool,reviewer:string,agent:string,message:string,repo:string, fleet:{...string,short:'f'}, json:bool, version:{...bool,short:'V'},help:{...bool,short:'h'},
    once:bool,timeout:string, 'verify-only':bool, session:string, attempt:string, base:string,
    head:string,worktree:bool,protect:{...string,multiple:true},model:string,effort:string,
    provider:string,transport:string,tool:string,summary:string,'native-stopped':bool,tokens:string,
    review:string,plan:string,commit:string,reason:string
  }})
  const a:Fields={...values}
  if (a.help) return console.log(usage)
  const tty=stdin.isTTY && stdout.isTTY && process.env.TERM!=='dumb'
  if (positionals.length===1 && !Object.hasOwn(commands,positionals[0]) && /[\s\p{Script=Han}]/u.test(positionals[0]))
    positionals.unshift('start')
  const [cmd=tty && !a.json?'tui':'status',name]=positionals
  const panel=cmd==='tui'||cmd==='watch'
  const arg=Object.hasOwn(commands,cmd) && commands[cmd][0]
  need(arg!==false && positionals.length<=2 && (name ? !!arg : !arg || arg.startsWith('['))
    && (!panel || (tty && !a.json)),'Check arguments or run fleet --help')
  need(cmd!=='pr'||!name||['allow','create','open'].includes(name),'Use fleet pr [allow|create|open]')
  need(!a.draft || cmd==='pr' && ['allow','create'].includes(name),'Use --draft with pr allow or create')
  need(!a['require-ack'] || cmd==='send','Use --require-ack with send')
  need(!a.ack || cmd==='bind','Use --ack with native bind')
  need(!a.transport || ['start','tui','handoff'].includes(cmd),'Pin transport at startup or handoff')
  need(!a.dispatch || cmd==='run','Invalid dispatch')
  need(!a.retry || cmd==='fix','Use --retry with fix')
  need(!a.approval || ['ask','gate-create'].includes(cmd),'Use --approval with ask or gate-create')
  if (cmd==='ask' && a.approval) a.human=true
  need(!(a.title!==undefined || a.body!==undefined) || cmd==='pr' && name==='create','Use PR options with pr create')
  need(!a.once || (['resume','handoff'].includes(cmd) && !process.env.FLEET_ROLE && !['leader','review'].includes(name)),'Only a user can authorize one extra task attempt')
  need(!a['verify-only'] || ['dispatch','run','resume'].includes(cmd),'Use --verify-only with dispatch, run or resume')
  need(!a.option || cmd==='gate-create' || (cmd==='ask' && a.human),'Options require a decision gate')
  need(!a.human || cmd==='ask','Use --human with ask')
  need(a.key===undefined || ['send','ask','gate-create'].includes(cmd),'Unsupported idempotency key')
  a.timeout=Number(a.timeout??900)
  need(Number.isInteger(a.timeout) && a.timeout>0 && a.timeout<=3600,'Timeout must be 1–3600 seconds')
  if (a.vendors!==undefined) need(!process.env.FLEET_ROLE && ['start','init','tui'].includes(cmd),'Set --vendors at user startup')
  if (process.env.FLEET_ROLE) {
    need(!a.fleet || a.fleet===process.env.FLEET_NAME,'Wrong fleet')
    a.fleet=process.env.FLEET_NAME
    need(process.env.FLEET_ROLE==='leader' || ['ask','ack','gates','gate-create','inbox','send','status','usage','verify','diff'].includes(cmd),'Worker cannot coordinate')
    need(!['start','tui','wake','approve','gate-resolve'].includes(cmd),'Recursive leader disabled')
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
  if (cmd==='discover') return output(discover())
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
  if (cmd==='start') return runLeader(bootstrap(repo,a,name))
  const {list}=location(repo)
  if (cmd==='tui' && (!list.length || (!a.fleet && (list.length>1 || a.agent)))) {
    const {createInterface}=await import('node:readline/promises')
    const rl=createInterface({input:stdin,output:stdout})
    try {
      if (list.length>1) a.fleet=(await rl.question('Fleet ['+list.join(', ')+'] or Enter to start: ')).trim()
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
  if (cmd==='list') return output(a.json?list:list.join('\n'))
  need(a.fleet || list.length===1,list.length?'Select -f NAME from '+list.join(', '):'No fleets here. Start a task in your agent.')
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
      const data=view(dir,name)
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
      const message=send(dir,name,a.message,{key:a.key,required:a['require-ack']})
      if (!message.duplicate && name==='leader') background(dir,'wake')
      return output(message)
    }
    if (cmd==='resume' && name==='leader') return runLeader(dir,a)
    if (cmd==='wake') return runLeader(dir)
    if (cmd==='dispatch') return output(dispatch(dir,name,a.timeout,a['verify-only']))
    if (cmd==='brief') {
      const s=read(dir)
      return output(nativeBrief(s,name==='review'?undefined:task(s,name)))
    }
    if (cmd==='history') return output(read(dir))
    if (cmd==='logs'||cmd==='diff') return output(inspect(dir,name,cmd))
    if (cmd==='stop'||cmd==='recover') {
      const result=control(dir,name,a,cmd)
      if (cmd==='recover' && !['review','leader'].includes(name) && read(dir).leader) background(dir,'wake')
      return output(result)
    }
    if (cmd==='approve'||cmd==='repair') return output(amend(dir,cmd,a))
    if (['claim','finish','cleanup','bind','handoff'].includes(cmd))
      return output(await ({claim,finish,cleanup,bind,handoff})[cmd as "claim"|"finish"|"cleanup"|"bind"|"handoff"](dir,name,a))
    const result=cmd==='gate'?gate(dir):cmd==='audit'?await audit(dir,a):a.dispatch?await dispatchedRun(dir,name,a):await launch(dir,name,a,cmd)
    if (['run','resume'].includes(cmd) && read(dir).leader) background(dir,'wake')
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
