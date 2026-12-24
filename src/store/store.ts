import type {Run,Fields,Task,Fleet} from '../types.ts'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {randomUUID,createHash} from 'node:crypto'
import {git,commit,ancestor,inside,text,need,json,unique,pinnedChecks,gitResult} from '../governance/git.ts'
import {route,observe,originalHost,recovery,capabilities,discover,exited} from '../agents/agents.ts'

export const id = (value:unknown) => {
  need(typeof value==='string' && /^[a-z0-9][a-z0-9-]{0,47}$/.test(value),'Invalid identifier')
  return value
}
export function location(repo:string,name?:string) {
  const root=fs.realpathSync(git(repo,'rev-parse','--show-toplevel').trimEnd())
  const common=fs.realpathSync(git(root,'rev-parse','--path-format=absolute','--git-common-dir').trimEnd())
  const home=path.join(common,'fleet-node')
  const list=fs.existsSync(home)?fs.readdirSync(home).filter(n=>fs.existsSync(path.join(home,n,'state.json'))).sort():[]
  return {root,home,list,dir:name?path.join(home,id(name)):null}
}
export function read(dir:string):Fleet {
  return json(path.join(dir,'state.json'))
}
export function optionalRun(dir:string) {
  try {
    const s=read(dir)
    if (s.name===path.basename(dir) && typeof s.updated==='string' &&
      (!s.leader || (s.leader.agent && Array.isArray(s.leader.runs))) &&
      Array.isArray(s.tasks) && s.tasks.every(t=>Array.isArray(t?.runs)) &&
      Array.isArray(s.audits) && s.audits.every(a=>a?.id)) return s
  } catch { /* A broken sibling must not hide the other runs. */ }
}

export const receipt=(index:string,key:string)=>path.join(index,createHash('sha256').update(key).digest('hex'))

// Build once under the start lock. An unreadable legacy record may own the key.
export function requestIndex(home:string) {
  const index=path.join(home,'.requests')
  if (fs.existsSync(index)) return index
  const tmp=fs.mkdtempSync(path.join(home,'.index-'))
  try {
    for (const name of fs.readdirSync(home)) {
      const dir=path.join(home,name)
      if (!fs.existsSync(path.join(dir,'state.json'))) continue
      const s=optionalRun(dir)
      need(s,'Cannot verify old launch keys. Inspect run '+name)
      if (s.startRequest) fs.writeFileSync(receipt(tmp,s.startRequest.key),name,{flag:'wx',mode:0o600})
    }
    fs.renameSync(tmp,index)
    return index
  } finally {fs.rmSync(tmp,{recursive:true,force:true})}
}

export function save(dir:string,state:Fields) {
  const tmp=path.join(dir,randomUUID()+'.tmp')
  state.updated=new Date().toISOString()
  fs.writeFileSync(tmp,JSON.stringify(state,null,2),{mode:0o600,flag:'wx',flush:true})
  fs.renameSync(tmp,path.join(dir,'state.json'))
}

// Publish a nonempty directory atomically. A contender can replace only an empty
// directory. Reapers unlink a unique dead owner's marker, never the shared lock.
function reclaim(lock:string) {
  try {
    const owner=fs.readdirSync(lock)[0]
    if (!owner) return
    const pid=Number(owner.split('.')[0]), marker=path.join(lock,owner)
    if (!Number.isSafeInteger(pid) || pid<=0) return
    // A marker written before this boot names no current process, whoever holds the number now.
    if (fs.statSync(marker).mtimeMs>=Date.now()-os.uptime()*1000-5000) {
      try {process.kill(pid,0);return} catch(e) {if ((e as NodeJS.ErrnoException).code!=='ESRCH') return}
    }
    fs.unlinkSync(marker)
  } catch(e) {
    if (!['ENOENT','EISDIR','ENOTDIR','EINVAL'].includes((e as NodeJS.ErrnoException).code??'')) throw e
  }
}

export function locked<T>(dir:string,fn:()=>T,name='writing') {
  const lock=path.join(dir,name), owner=process.pid+'.'+randomUUID()
  const tmp=lock+'.'+owner
  const until=Date.now()+10000
  fs.mkdirSync(tmp,{mode:0o700})
  try {
    fs.writeFileSync(path.join(tmp,owner),'',{flag:'wx'})
    while (true) {
      try {fs.renameSync(tmp,lock);break}
      catch(e) {
        if (!['ENOTEMPTY','EEXIST','ENOTDIR'].includes((e as NodeJS.ErrnoException).code??'')) throw e
        need(Date.now()<until,'Fleet write lock held. Check the owner before recovery.')
        reclaim(lock)
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,40)
      }
    }
    try {return fn()} finally {fs.renameSync(lock,tmp)}
  } finally {fs.rmSync(tmp,{recursive:true,force:true})}
}
export function edit<T>(dir:string,fn:(s:Fleet)=>T) {
  return locked(dir,()=>{
    const state=read(dir)
    const result=fn(state)
    save(dir,state)
    return result
  })
}

const strings = (a:unknown)=>Array.isArray(a) && a.every(text) && unique(a).length===a.length
const conflicts = (a:string,b:string)=>inside(a,b)||inside(b,a)
type PlannedTask = Pick<Task,'id'|'goal'> & Partial<Pick<Task,'type'|'paths'|'after'|'contracts'>> & {agent:Fields}
export function planTasks(list:PlannedTask[]) {
  need(Array.isArray(list) && list.length && list.length<=100,'Expected 1–100 tasks')
  const tasks:Task[]=[], prior=new Map<string,Set<string>>()
  for (const {id:name,goal,type='implement',paths=[],after=[],contracts=[],agent} of list) {
    need(!['review','leader','user'].includes(id(name)) && !prior.has(name) && text(goal),'Duplicate, reserved or invalid task')
    need(['implement','verify'].includes(type),'Invalid task type')
    need(strings(paths) && (type==='verify' || paths.length) && paths.every(p=>!/[\\:*?[\]]/.test(p) &&
      p.split('/').every(x=>x && !['.','..','.git'].includes(x.toLowerCase()))),'Use literal repository paths')
    need(strings(contracts)&&strings(after)&&after.every(k=>prior.has(k)),'Dependencies must precede their tasks')
    const deps=new Set<string>(after.flatMap(k=>[k,...prior.get(k)!]))
    for (const t of tasks) {
      if (deps.has(t.id)) continue
      need(!t.paths.some(p=>paths.some(q=>conflicts(p.toLowerCase(),q.toLowerCase()))) &&
        !contracts.some(c=>t.contracts.includes(c)),'Unordered scope conflict: '+t.id+' / '+name)
    }
    prior.set(name,deps)
    tasks.push({id:name,type,goal,paths,after,contracts,agent:route(agent),state:'pending',runs:[]})
  }
  return tasks
}

export function init(repo:string,plan:Fields,vendors:string[]=[],policy:{permissions?:string,autoPublish?:string}={}) {
  const {name,base,branch,limit=3}=plan
  const {root,dir}=location(repo,id(name))
  need(dir,"Missing fleet directory")
  need(text(branch) && !branch.startsWith('fleet/') && text(base),'Supply a trusted base and integration branch')
  git(root,'check-ref-format','--branch',branch)
  const ref='refs/heads/'+branch
  const sha=commit(root,base)
  // Create the dedicated branch when it is missing, so no agent has to run Git for it. An existing one must sit at the base.
  if (gitResult(root,['rev-parse','--verify','--quiet','--end-of-options',ref]).status) git(root,'update-ref',ref,sha,'')
  need(commit(root,ref)===sha,'Start with a dedicated integration branch at the base commit')
  const tasks=planTasks(plan.tasks), reviewer=route(plan.reviewer)
  need(Number.isInteger(limit)&&limit>0&&limit<=100,'Invalid concurrency limit')
  const checks=pinnedChecks(root,sha,plan.checks)
  const routes=[...tasks.map(t=>t.agent),reviewer,...(plan.alternates??[]).map(route)]
  const cross=unique(routes.map(a=>a.vendor)).length>1
  need(!cross || (reviewer.tool!=='native' && independent(tasks,reviewer)),
    'Reserve an independent CLI reviewer spanning vendors')
  need(unique(routes.filter(a=>a.tool==='native').map(a=>a.vendor)).length<=1,'Only one native host vendor')
  const found=discover()
  const state:Fields={name,root,ref,base:sha,limit,checks,tasks,reviewer,cross,routes,audits:[],
    detected:Object.keys(found),workspace:path.join(path.dirname(root),path.basename(root)+'-fleet',name)}
  function authorize(allowed:string[]=[]) {
    const detected=capabilities(found).filter(a=>a.installed && a.vendor!=='backend').map(a=>a.vendor)
    need(!allowed.length || routes.every(r=>allowed.includes(r.vendor)),'Route outside authorized vendors')
    if (!cross && (allowed.length || unique([...detected,reviewer.vendor]).length)>1) {
      need(text(plan.singleVendorReason),'Use multiple authorized vendors or record singleVendorReason (installation alone does not authorize sharing)')
      state.singleVendorReason=plan.singleVendorReason
    }
    state.vendors=allowed
  }
  fs.mkdirSync(path.dirname(dir),{recursive:true,mode:0o700})
  if (fs.existsSync(dir)) {
    edit(dir,waiting=>{
      need(waiting.leader && !waiting.ref && waiting.root===root && waiting.base===sha &&
        routes.every(r=>r.tool!=='native'||r.vendor===waiting.leader.agent.vendor),
        'Fleet already initialized or bootstrap base changed')
      authorize(waiting.vendors)
      // Startup policy belongs to the user who launched the Run. A plan pinned later cannot change it.
      need(policy.permissions===undefined && policy.autoPublish===undefined,'Permissions and publication were set when this Run started')
      Object.assign(waiting,state)
    })
  } else {
    authorize(vendors)
    Object.assign(state,{permissions:policy.permissions??'auto',autoPublish:policy.autoPublish})
    if (!location(repo).list.length) requestIndex(path.dirname(dir))
    fs.mkdirSync(dir,{mode:0o700})
    save(dir,state)
  }
  return {fleet:name,base:sha,tasks:tasks.map(t=>t.id)}
}

export function task(state:Fleet,name:string) {
  const t=state.tasks.find(t=>t.id===name)
  need(t,'Unknown task: '+name)
  return t
}
// One listing answers every task and dependency edge of a status. Asking Git per task and per edge
// cost 128 processes for 50 tasks. A SHA names its history, so the cached listing cannot go stale.
let reach:{key:string,commits:Set<string>}|undefined
function reachable(root:string,base:string,head:string) {
  const key=root+'\0'+base+'\0'+head
  if (reach?.key!==key) reach={key,commits:new Set([base,...git(root,'rev-list','--end-of-options',base+'..'+head).split('\n').filter(Boolean)])}
  return reach.commits
}
export function integrated(state:Fleet,t:Task,head:string) {
  if (t.state!=='done') return false
  // Everything a Run accepts descends from its pinned base, so the listing is exact. A name instead of a SHA is asked directly.
  return /^[0-9a-f]{40,64}$/.test(head)?reachable(state.root,state.base,head).has(t.commit):ancestor(state.root,t.commit,head)
}
export const blockers=(s:Fleet,t:Task,head:string)=>t.after.filter(k=>!integrated(s,task(s,k),head))
export const turnLimit=(leader:Fields):number=>leader.turnLimit??8
// The leader's limit counts turns in a row that changed nothing. Any change to the work clears it.
export function idleTurns(leader:Fields):number {
  let n=0
  for (let i=leader.runs.length-1;i>=0 && !leader.runs[i].progressed;i--) n++
  return n
}
// Commands by which a leader moves the work. Reading, acknowledging and asking are not among them.
export const leaderWork=(cmd:string,sub?:string)=>
  ['init','repair','claim','dispatch','finish','cleanup','bind','handoff','audit','gate','reply','send'].includes(cmd) ||
  (cmd==='gates' && sub==='create') || (cmd==='pr' && sub==='create')
export const runLimit=(t:Fields)=>t.runLimit??3
// The breaker counts failures in a row: failed starts since the last attempt began, then attempts that
// ended without a usable result. A completed attempt clears it. A user stop is not a failure.
const struck=['failed','timed_out','no_output','interrupted','inspection_required','modified','mismatch']
export function strikes(t:Fields):number {
  let n=t.dispatchFailures??0
  for (let i=t.runs.length-1;i>=0 && struck.includes(t.runs[i].state);i--) if (!t.runs[i].userStopped) n++
  return n
}
export function independent(tasks:Task[],reviewer:{vendor:string}) {
  const authors=tasks.filter(t=>t.type==='implement')
  return (authors.length?authors:tasks).some(t=>t.agent.vendor!==reviewer.vendor)
}

export const slots=(s:Fleet)=>s.limit-s.tasks.filter(t=>t.worktree && t.state!=='done').length
const icons:Record<string,string>={openai:'🟢',anthropic:'🟠',google:'✨',deepseek:'🐋',moonshotai:'🌙',zhipuai:'🔷',minimax:'🟣',bedrock:'☁'}
function budgetExhausted(t:Fields) {
  return !!t.type && strikes(t)>=runLimit(t) &&
    [...struck,'dispatch_failed'].includes(t.state)
}
export function verification(t:Fields) {
  const v=t.verification
  if (!v || t.checking || !['done','verification_failed'].includes(t.state)) return
  if (v.attempt && v.attempt!==t.runs.at(-1)?.id) return
  return v
}
function row(t:Pick<Task,"agent"|"id"|"goal"|"runs"> & Fields):Fields {
  const {tool,vendor,model,effort}=t.agent
  const last=t.runs.at(-1)
  const run:Partial<Run>={...last}
  if (t.state==='running' && run.log) observe(tool,run)
  const runs=last?[...t.runs.slice(0,-1),run]:[]
  const counts=tokenCounts(runs)
  const tokensByVendor:Record<string,number|null>=Object.create(null)
  for (const attempt of runs) {
    const key=attempt.agent?.vendor??'unknown'
    if (Number.isSafeInteger(attempt.tokens)) tokensByVendor[key]=(tokensByVendor[key]??0)+attempt.tokens!
    else tokensByVendor[key]??=null
  }
  const partial=counts.length<t.runs.length || ['running','native','claimed'].includes(t.state)
  const total=counts.reduce((n,x)=>n+x,0)
  const current:Partial<Run>=['pending','claimed','dispatching','dispatch_failed','superseded'].includes(t.state)?{}:run
  // Status never repairs state. It only says that nothing is running any more.
  const stale=t.state==='running' && !t.checking && !!last?.owner && exited(last)
  const limit=t.id==='leader'?turnLimit(t):t.type?runLimit(t):undefined
  const remaining=limit===undefined?undefined:Math.max(0,limit-(t.id==='leader'?idleTurns(t):strikes(t)))
  const exhausted=t.id==='leader'?remaining===0:budgetExhausted(t)
  return {task:t.id,limit,remaining,left:limit?remaining+'/'+limit:'—',transport:t.agent.transport??(tool==='native'?'host':'cli'),type:t.type,goal:t.goal,state:t.checking?'checking':stale?'stale':t.state,stale,vendor:(icons[vendor]??'•')+' '+vendor,tool,
    unexpectedModel:current.unexpectedModel,model:current.actual??(model?'~'+model:'?'),effort:current.actualEffort??(effort?'~'+effort:'?'),
    tokens:counts.length?total.toLocaleString('en-US')+(partial?' (partial)':''):'?',
    reportedTokens:counts.length?total:null,tokensByVendor,partial,session:current.session??null,evidence:current.evidence,
    note:current.note,userStopped:t.userStopped,budgetExhausted:exhausted,
    failure:current.failure,resumable:!exhausted && recovery(current).canResume &&
      (t.preflight===current.id && !!current.id || ['failed','timed_out','interrupted','no_output'].includes(current.state??"")),
    attempt:current.id,attempts:t.runs.length,worktree:t.worktree,paths:t.paths,after:t.after,
    commit:t.commit,error:stale?'Process exited. Run fleet recover '+t.id+' or fleet stop '+t.id:t.dispatchError??verification(t)?.error??current.error}
}
// Derive progress from persisted facts. Never schedule a model call here.
export function progress(s:Fleet,head=s.ref?commit(s.root,s.ref):s.base) {
  const stopped=[], exhausted=[], login=[], ready=[], running=[], blocked=[], inspect=[], integrate=[], input=[]
  for (const t of s.tasks) {
    if (budgetExhausted(t)) exhausted.push(t.id)
    if (t.userStopped) stopped.push(t.id)
    else if (t.gate || t.rejected || (t.state!=='done' && originalHost(s,t.agent))) input.push(t.id)
    else if (!['pending','claimed','dispatch_failed','dispatching'].includes(t.state) && t.runs.at(-1)?.failure==='login_required') login.push(t.id)
    else if (t.state==='done') {if (!integrated(s,t,head)) integrate.push(t.id)}
    else if (t.checking || ['running','dispatching','native'].includes(t.state)) running.push(t.id)
    else if (t.state==='pending' && (slots(s)<=0 || blockers(s,t,head).length)) blocked.push(t.id)
    else if (['claimed','pending'].includes(t.state)) ready.push(t.id)
    else inspect.push(t.id)
  }
  const audit=s.audits.at(-1)
  const unacked=(s.mail??[]).filter(m=>m.required && !m.ack).length
  if (s.leader?.userStopped) stopped.push('leader')
  if (s.leader?.gate) input.push('leader')
  if (s.leader?.runs.at(-1)?.failure==='login_required') login.push('leader')
  if (audit?.state==='fail' && audit.run?.failure==='login_required') login.push('review')
  const pr=s.pr
  const delivery=pr?.state==='MERGED'?'merged':pr?.state==='CLOSED'?'pr_closed':
    pr?.review==='CHANGES_REQUESTED'?'changes_requested':pr?.ci==='failed'?'ci_failed':
    pr?.ci==='pending'?'ci_pending':pr?.draft?'draft':pr?.review==='APPROVED'?'approved':'awaiting_review'
  const nextAction=stopped.length?'user_stopped':exhausted.length?'budget_exhausted':login.length?'login_required':!s.ref?'planning_required':ready.length?'dispatch_required':s.tasks.some(t=>t.state==='verification_failed' && !t.checking)?'repair_required':inspect.length?'inspect_required':
    integrate.length?'integration_required':input.length?'input_required':running.length?'running':
    unacked?'ack_required':blocked.length?'blocked':audit?.state==='running'?'reviewing':
    audit?.commit!==head?'review_required':audit.state==='fail'?'repair_required':
    audit.state!=='pass'?'review_required':audit.protected && s.owner?.commit!==head?'approval_required':
    pr?.head===head?delivery:s.gated===audit.id?'ready':'gate_required'
  return {nextAction,stopped,exhausted,login,ready,running,blocked,input,inspect,integrate,unacked,detected:s.detected,vendors:s.vendors,cross:s.cross,singleVendorReason:s.singleVendorReason}
}

export function view(dir:string,selected?:string,s=read(dir)) {
  // A controller records its result and then exits. A snapshot taken just before can look stale, so read once more.
  if ([s.leader,...s.tasks].some(t=>t?.state==='running' && !t.checking && t.runs.at(-1)?.owner && exited(t.runs.at(-1)))) s=read(dir)
  const head=s.ref?commit(s.root,s.ref):s.base
  const summary=progress(s,head)
  const rows=s.tasks.map(t=>{
    const item=row(t)
    if (t.state!=='done') item.originalHost=originalHost(s,t.agent)
    if (t.state==='pending') {
      item.blocked=blockers(s,t,head)
      item.state=summary.blocked.includes(t.id)?'blocked':'ready'
      if (item.state==='blocked' && !item.blocked.length) item.error='Concurrency limit reached'
    }
    if (item.originalHost) item.state='host_change_required'
    if (t.rejected) Object.assign(item,{state:'rejected',resumable:false})
    if (t.gate) {
      const q=s.mail.find(m=>m.id===t.gate)
      const question=q!.body+(q!.options.length?' ['+q!.options.join(' / ')+']':'')
      // Nobody is left to receive a permission answer once the process has exited.
      if (!(item.stale && q!.permission)) Object.assign(item,{gate:t.gate,question,phase:t.state,state:'input_required'})
    }
    return item
  })
  const audit=s.audits.at(-1)
  const status=audit?(audit.commit===head?audit.state:'stale'):'reserved'
  if (s.leader) {
    const item:Fields={...row(s.leader),transferId:s.leader.runs.findLast((r:Run)=>r.handoff)?.id,error:s.leader.error}
    const q=s.leader.gate && s.mail.find(m=>m.id===s.leader.gate)
    if (q && !(item.stale && q.permission)) Object.assign(item,{gate:q.id,question:q.body+(q.options.length?' ['+q.options.join(' / ')+']':''),phase:item.state,state:'input_required'})
    rows.unshift(item)
  }
  if (s.reviewer) rows.push(row({id:'review',goal:'Independent review',state:status,agent:s.reviewer,
    runs:s.audits.flatMap(a=>a.run?[a.run]:[]),commit:audit?.commit}))
  const tasks=rows.filter(r=>!selected||selected===r.task)
  need(tasks.length,'Unknown task')
  const pr=s.pr && {...s.pr,stale:s.pr.head!==head}
  return {fleet:s.name,head,pr,progress:summary,slots:slots(s),audit:status,tasks}
}

function tokenCounts(runs:Partial<Run>[]) {
  return runs.map(r=>r.tokens).filter((n):n is number=>Number.isSafeInteger(n))
}

// A local overview uses persisted evidence only. Do not tail every live log or query GitHub.
export function summaries(home:string,list:string[]) {
  return list.map(name=>{
    let s=optionalRun(path.join(home,name))
    const gone=(x:typeof s)=>x?.leader?.state==='running' && x.leader.runs.at(-1)?.owner && exited(x.leader.runs.at(-1))
    if (gone(s)) s=optionalRun(path.join(home,name))
    if (!s) return {fleet:name,state:'unavailable',updated:'',tokens:null,partial:true,done:0,tasks:0,objective:'Unreadable run',pr:undefined}
    const runs=[...(s.leader?.runs??[]),...s.tasks.flatMap(t=>t.runs),...s.audits.flatMap(a=>a.run?[a.run]:[])]
    const counts=tokenCounts(runs)
    let state=s.leader?.state
    if (gone(s)) state='stale'
    if (!['running','blocked','queued'].includes(state)) {
      try {state=progress(s).nextAction} catch {state='unavailable'}
    }
    return {fleet:name,objective:s.leader?.goal??s.tasks[0]?.goal,state,done:s.tasks.filter(t=>t.state==='done').length,
      tasks:s.tasks.length,tokens:counts.length?counts.reduce((a,b)=>a+b,0):null,
      partial:counts.length<runs.length || runs.some(r=>r.state==='running'),pr:s.pr?.number,updated:s.updated}
  }).sort((a,b)=>b.updated.localeCompare(a.updated))
}

export function filtered(data:ReturnType<typeof view>,filter:'ready'|'blocked'|'running') {
  const ids=new Set(data.progress[filter])
  return {...data,tasks:data.tasks.filter(t=>ids.has(t.task) || (!t.type && t.state===filter))}
}
