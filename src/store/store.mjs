import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {git,commit,ancestor,inside,text,need,json,unique,policy} from '../governance/git.mjs'
import {route,observe,identified} from '../agents/agents.mjs'

export const id = value => {
  need(typeof value==='string' && /^[a-z0-9][a-z0-9-]{0,47}$/.test(value),'Invalid identifier')
  return value
}
export function location(repo,name) {
  const root=fs.realpathSync(git(repo,'rev-parse','--show-toplevel').trimEnd())
  const common=fs.realpathSync(git(root,'rev-parse','--path-format=absolute','--git-common-dir').trimEnd())
  const home=path.join(common,'fleet-node')
  const list=fs.existsSync(home)?fs.readdirSync(home).filter(n=>fs.existsSync(path.join(home,n,'state.json'))).sort():[]
  return {root,home,list,dir:name?path.join(home,id(name)):null}
}
export const read = dir => json(path.join(dir,'state.json'))
export function save(dir,state) {
  const tmp=path.join(dir,randomUUID()+'.tmp')
  state.updated=new Date().toISOString()
  fs.writeFileSync(tmp,JSON.stringify(state,null,2),{mode:0o600,flag:'wx',flush:true})
  fs.renameSync(tmp,path.join(dir,'state.json'))
}

// Short synchronous critical sections only. Contenders wait without busy spinning.
export function edit(dir,fn) {
  const lock=path.join(dir,'writing')
  const until=Date.now()+10000
  while (true) {
    try {fs.symlinkSync(String(process.pid),lock); break}
    catch(e) {
      if (e.code!=='EEXIST') throw e
      need(Date.now()<until,'Fleet write lock held. Check the owner before recovery.')
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,40)
    }
  }
  try {
    const state=read(dir)
    const result=fn(state)
    save(dir,state)
    return result
  } finally {fs.unlinkSync(lock)}
}

const strings = a=>Array.isArray(a) && a.every(text) && unique(a).length===a.length
const conflicts = (a,b)=>inside(a,b)||inside(b,a)
export function planTasks(list) {
  need(Array.isArray(list) && list.length && list.length<=100,'Expected 1–100 tasks')
  const tasks=[], prior=new Map()
  for (const {id:name,goal,paths,after=[],contracts=[],agent} of list) {
    need(!['review','commander','user'].includes(id(name)) && !prior.has(name) && text(goal),'Duplicate, reserved or invalid task')
    need(strings(paths) && paths.length && paths.every(p=>!/[\\:*?[\]]/.test(p) &&
      p.split('/').every(x=>x && !['.','..','.git'].includes(x.toLowerCase()))),'Use literal repository paths')
    need(strings(contracts)&&strings(after)&&after.every(k=>prior.has(k)),'Dependencies must precede their tasks')
    const deps=new Set(after.flatMap(k=>[k,...prior.get(k)]))
    for (const t of tasks) {
      if (deps.has(t.id)) continue
      need(!t.paths.some(p=>paths.some(q=>conflicts(p.toLowerCase(),q.toLowerCase()))) &&
        !contracts.some(c=>t.contracts.includes(c)),'Unordered scope conflict: '+t.id+' / '+name)
    }
    prior.set(name,deps)
    tasks.push({id:name,goal,paths,after,contracts,agent:route(agent),state:'pending',runs:[]})
  }
  return tasks
}

export function init(repo,plan) {
  const {name,base,branch,checks,limit=3}=plan
  const {root,dir}=location(repo,id(name))
  need(text(branch) && !branch.startsWith('fleet/') && text(base),'Supply a trusted base and integration branch')
  git(root,'check-ref-format','--branch',branch)
  const ref='refs/heads/'+branch
  const sha=commit(root,base)
  need(commit(root,ref)===sha,'Start with a dedicated integration branch at the base commit')
  const tasks=planTasks(plan.tasks), reviewer=route(plan.reviewer)
  need(Number.isInteger(limit)&&limit>0&&limit<=100,'Invalid concurrency limit')
  need(checks && !Array.isArray(checks) && Object.keys(checks).length &&
    Object.entries(checks).every(([k,v])=>text(k) && Array.isArray(v) && v.length && v.every(x=>typeof x==='string' && !x.includes('\0')) && text(v[0])),
    'Pin trusted checks as named argv arrays')
  need((policy(root,sha).required_checks??[]).every(k=>Object.hasOwn(checks,k)),'Missing required checks')
  const routes=[...tasks.map(t=>t.agent),reviewer,...(plan.alternates??[]).map(route)]
  const cross=unique(routes.map(a=>a.vendor)).length>1
  need(!cross || (reviewer.tool!=='native' && tasks.some(t=>t.agent.vendor!==reviewer.vendor)),
    'Reserve an independent CLI reviewer spanning vendors')
  need(unique(routes.filter(a=>a.tool==='native').map(a=>a.vendor)).length<=1,'Only one native host vendor')
  const state={name,root,ref,base:sha,limit,checks,tasks,reviewer,cross,routes,audits:[],
    workspace:path.join(path.dirname(root),path.basename(root)+'-fleet',name)}
  fs.mkdirSync(path.dirname(dir),{recursive:true,mode:0o700})
  if (fs.existsSync(dir)) {
    edit(dir,waiting=>{
      need(waiting.commander && !waiting.ref && waiting.root===root && waiting.base===sha &&
        routes.every(r=>r.tool!=='native'||r.vendor===waiting.commander.agent.vendor),
        'Fleet already initialized or bootstrap base changed')
      Object.assign(waiting,state)
    })
  } else {
    fs.mkdirSync(dir,{mode:0o700})
    save(dir,state)
  }
  return {fleet:name,base:sha,tasks:tasks.map(t=>t.id)}
}

export function task(state,name) {
  const t=state.tasks.find(t=>t.id===name)
  need(t,'Unknown task: '+name)
  return t
}
export function integrated(state,t,head) {
  return t.state==='done' && ancestor(state.root,t.commit,head)
}
export const blockers=(s,t,head)=>t.after.filter(k=>!integrated(s,task(s,k),head))
export const slots=s=>s.limit-s.tasks.filter(t=>t.worktree && t.state!=='done').length
const icons={openai:'🟢',anthropic:'🟠',google:'✨',deepseek:'🐋',moonshotai:'🌙',zhipuai:'🔷',minimax:'🟣',bedrock:'☁'}
function row(t) {
  const {tool,vendor,model,effort}=t.agent
  const last=t.runs.at(-1)
  const run={...last}
  if (t.state==='running' && run.log) observe(tool,run)
  const counts=[...t.runs.slice(0,-1),run].map(r=>r.tokens).filter(Number.isSafeInteger)
  const partial=counts.length<t.runs.length || ['running','native','claimed'].includes(t.state)
  const total=counts.reduce((n,x)=>n+x,0)
  const current=t.state==='claimed'?{}:run
  return {task:t.id,goal:t.goal,state:t.state,vendor:(icons[vendor]??'•')+' '+vendor,tool,
    model:current.actual??(model?'~'+model:'?'),effort:current.actualEffort??(effort?'~'+effort:'?'),
    tokens:counts.length?total.toLocaleString('en-US')+(partial?' (partial)':''):'?',
    reportedTokens:counts.length?total:null,partial,session:current.session??null,evidence:current.evidence,
    resumable:identified(current) && ['failed','timed_out','interrupted','no_output'].includes(current.state),
    attempt:current.id,attempts:t.runs.length,worktree:t.worktree,paths:t.paths,after:t.after,
    commit:t.commit,error:run.error}
}
export function view(dir,selected) {
  const s=read(dir),head=s.ref?commit(s.root,s.ref):s.base
  const rows=s.tasks.map(t=>{
    const item=row(t)
    if (t.state==='pending') {
      item.blocked=blockers(s,t,head)
      item.state=item.blocked.length?'blocked':'ready'
    }
    if (t.gate) {
      const q=s.mail.find(m=>m.id===t.gate)
      const question=q.body+(q.options.length?' ['+q.options.join(' / ')+']':'')
      Object.assign(item,{gate:t.gate,question,phase:t.state,state:'input_required'})
    }
    return item
  })
  const audit=s.audits.at(-1)
  const status=audit?(audit.commit===head?audit.state:'stale'):'reserved'
  if (s.commander) rows.unshift({...row(s.commander),error:s.commander.error})
  if (s.reviewer) rows.push(row({id:'review',goal:'Independent review',state:status,agent:s.reviewer,
    runs:s.audits.flatMap(a=>a.run?[a.run]:[]),commit:audit?.commit}))
  const tasks=rows.filter(r=>!selected||selected===r.task)
  need(tasks.length,'Unknown task')
  const pr=s.pr && {...s.pr,stale:s.pr.head!==head}
  return {fleet:s.name,head,pr,slots:slots(s),audit:status,tasks}
}
