#!/usr/bin/env node
/** Terminal client. Host commands and human-readable inspection share the same local state. */
import {parseArgs} from 'node:util'
import {stdin,stdout} from 'node:process'
import {json,need,verify} from './git.mjs'
import {location,init,view,read} from './store.mjs'
import {claim,bind,launch,control,inspect,handoff,finish,cleanup} from './workers.mjs'
import {discover} from './agents.mjs'
import {audit,gate,amend} from './audit.mjs'

// One command catalog for help and positional validation.
const commands = {
  tui:['','Interactive terminal (default when attached)'],
  watch:['','Read-only live roster'],
  list:['','List local fleets'],
  status:['[TASK]','Roster or task details'],
  usage:['[TASK]','Reported tokens across attempts'],
  logs:['TASK','Last 100 output lines (64 KiB)'],
  diff:['TASK','Patch and untracked names'],
  stop:['TASK','Request stop of one managed attempt'],
  resume:['TASK','Continue once [--session ID] [--verify-only]'],
  history:['','Private evidence and audit history'],
  discover:['','Find local CLI paths'],
  init:['FILE','Pin a trusted plan'],
  claim:['TASK','Reserve a worktree'],
  run:['TASK','Start the assigned CLI [--timeout SECONDS]'],
  bind:['TASK','Record native --session REF [--tokens N]'],
  finish:['TASK','Accept a scoped commit [--session REF]'],
  handoff:['TASK','Change route --tool TOOL --summary TEXT'],
  recover:['TASK','Inspect abandoned worker or review'],
  cleanup:['TASK','Remove a clean integrated worktree'],
  verify:['','--base SHA (--head SHA | --worktree)'],
  audit:['','Run checks and peer review [--review FILE]'],
  gate:['','Require current passing evidence'],
  approve:['','Record human approval --commit SHA --reason TEXT'],
  repair:['','Add scoped work --plan FILE --commit SHA --reason TEXT']
}
const usage=['fleet [--repo PATH] [-f NAME] [command] [TASK] [--json]', '',
  ...Object.entries(commands).map(([name,[arg,help]])=>'  '+(name+' '+arg).padEnd(19)+help),
  '', 'Native controls stay in the host. ~ denotes requested settings.'].join('\n')

function clean(value) {
  return String(value ?? '—').replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/gu, ' ')
}
function fit(value, width) {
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
function format(data) {
  if (typeof data === 'string') return data.split('\n').map(clean).join('\n')
  if (Array.isArray(data)) return data.map(clean).join('\n')
  return Object.entries(data).map(([k,v]) =>
    k.padEnd(12) + clean(Array.isArray(v) ? JSON.stringify(v) : v)).join('\n')
}
function roster(view, width, tokens = false) {
  const fields = [['task', 16], ['state', 16], ['tokens', 16], ['vendor', 14]]
  if (!tokens) fields.push(['model', 20], ['effort', 9], ['session', 36])
  const visible = fields.filter((_, i) => fields.slice(0,i).reduce((n,[,w]) => n+w+1,0)+4 < width)
  const line = (row) => visible.map(([key, size]) =>
    fit(row ? row[key] : key.toUpperCase(), size)).join(' ').trimEnd()
  return [`FLEET  ${view.fleet}   ${view.head.slice(0,8)}   ${view.slots} free   audit ${view.audit}`,
          line(), ...view.tasks.map(r => line(r))]
}

async function main() {
  const string={type:'string'}, bool={type:'boolean'}
  const {values:a,positionals}=parseArgs({allowPositionals:true,options:{
    repo:string, fleet:{...string,short:'f'}, json:bool, help:{...bool,short:'h'},
    timeout:string, 'verify-only':bool, session:string, attempt:string, base:string,
    head:string,worktree:bool,protect:{...string,multiple:true},model:string,effort:string,
    provider:string,tool:string,summary:string,'native-stopped':bool,tokens:string,
    review:string,plan:string,commit:string,reason:string
  }})
  if (a.help) return console.log(usage)
  const tty=stdin.isTTY && stdout.isTTY && process.env.TERM!=='dumb'
  const [cmd=tty && !a.json?'tui':'status',name]=positionals
  const panel=cmd==='tui'||cmd==='watch'
  const arg=Object.hasOwn(commands,cmd) && commands[cmd][0]
  need(arg!==false && positionals.length<=2 && (name ? !!arg : !arg || arg.startsWith('['))
    && (!panel || (tty && !a.json)),'Check arguments or run fleet --help')
  need(!a['verify-only'] || cmd==='resume','Use --verify-only with resume')
  a.timeout=Number(a.timeout??900)
  need(Number.isInteger(a.timeout) && a.timeout>0 && a.timeout<=3600,'Timeout must be 1–3600 seconds')
  const repo=a.repo??'.'
  const output=data=>console.log(a.json || typeof data==='object' ? JSON.stringify(data,null,2) : format(data))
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
    return output(init(repo,plan))
  }
  const {list}=location(repo)
  if (cmd==='list') return output(a.json?list:list.join('\n'))
  need(a.fleet || list.length===1,list.length?'Select -f NAME from '+list.join(', '):'No fleets here. Start a task in your agent.')
  const {dir}=location(repo,a.fleet??list[0])
  need(dir && list.includes(a.fleet??list[0]),'Unknown fleet')
  if (!panel) {
    if (cmd==='status'||cmd==='usage') {
      const data=view(dir,name)
      if (a.json) return output(data)
      if (cmd==='status' && name) return console.log(format(data.tasks[0]))
      return console.log(roster(data,Infinity,cmd==='usage').join('\n'))
    }
    if (cmd==='history') return output(read(dir))
    if (cmd==='logs'||cmd==='diff') return output(inspect(dir,name,cmd))
    if (cmd==='stop'||cmd==='recover') return output(control(dir,name,a,cmd))
    if (cmd==='approve'||cmd==='repair') return output(amend(dir,cmd,a))
    if (['claim','finish','cleanup','bind','handoff'].includes(cmd))
      return output(({claim,finish,cleanup,bind,handoff})[cmd](dir,name,a))
    const result=cmd==='gate'?gate(dir):cmd==='audit'?await audit(dir,a):await launch(dir,name,a,cmd)
    if (!['pass','passed'].includes(result.state)) process.exitCode=result.state==='review_required'?3:1
    return output(result)
  }

  const {dashboard}=await import('./dashboard.mjs')
  dashboard(dir,repo,cmd,roster,format,clean,fit)
}

main().catch(e=>{
  if (process.argv.includes('--json')) console.log(JSON.stringify({status:'error',message:clean(e.message)}))
  else console.error(clean(e.message))
  process.exitCode=2
})
