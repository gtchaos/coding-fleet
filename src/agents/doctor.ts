import type {Route,Fields,Tool} from '../types.ts'
import {spawnSync} from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import {commit,git,need} from '../governance/git.ts'
import {location} from '../store/store.ts'
import os from 'node:os'
import {adapters} from './adapters.ts'
import {discover,capabilities,execute} from './agents.ts'

// Run the same small write test locally and inside Codex. Never touch a ref,
// create a branch, change sandbox permissions or start a model.
function probe(paths:Record<string,string>,fs:typeof import('node:fs'),path:typeof import('node:path')) {
  for (const [label,target] of Object.entries(paths)) {
    let parent=target
    while (!fs.existsSync(parent) && path.dirname(parent)!==parent) parent=path.dirname(parent)
    try {
      if (fs.realpathSync(parent)!==parent) throw Error('symlink')
      fs.rmdirSync(fs.mkdtempSync(path.join(parent,'.fleet-check-')))
    } catch { return label+': write denied' }
  }
  return 'ok'
}

export function doctor(repo:string,tool?:string,probeCodex=true) {
  const {root,home}=location(repo)
  commit(root,'HEAD')
  const tools=discover(), common=path.dirname(home)
  const paths={'Fleet state':home,'Git refs':path.join(common,'refs','heads'),
    'Git worktrees':path.join(common,'worktrees'),'Worktree parent':root+'-fleet'}
  const local=probe(paths,fs,path)
  let codex
  if (probeCodex && tools.codex && (!tool || tool==='codex')) {
    const script='process.stdout.write(('+probe.toString()+')(JSON.parse(process.argv[1]),require("node:fs"),require("node:path")))'
    const r=spawnSync(tools.codex,['sandbox','-c','sandbox_mode="workspace-write"','--',
      process.execPath,'-e',script,JSON.stringify(paths)],{cwd:root,encoding:'utf8',timeout:6000,maxBuffer:65536})
    codex=r.status===0 && r.stdout==='ok'?'ok':
      r.status===0 && Object.keys(paths).some(k=>r.stdout===k+': write denied')?r.stdout:'sandbox probe unavailable'
  }
  // Integration uses git merge-tree --write-tree, which older Git rejects only at finish.
  const found=/(\d+)\.(\d+)/.exec(git(root,'--version'))
  const recent=!!found && (Number(found[1])>2 || Number(found[1])===2 && Number(found[2])>=38)
  return {root,tools,local,codex,git:recent?'ok':'Git 2.38 or newer required. Found '+(found?.[0]??'an unknown version'),agents:capabilities(tools)}
}

export function checkStart(repo:string,agent:Route,auto=true) {
  const {local,codex,git:version}=doctor(repo,agent.tool,!auto)
  need(version==='ok',version)
  need(local==='ok',local+'. Run fleet doctor.')
  if (agent.tool==='codex' && !auto) need(codex==='ok','Codex: '+(codex??'unavailable')+
    '. Run fleet doctor. Use the fleet skill in an authorized host or choose another approved agent.')
}

export async function probeAcp({tools,root}:Pick<ReturnType<typeof doctor>,'tools'|'root'>,tool:string,catalog=false) {
  need(Object.hasOwn(tools,tool) && adapters[tool as keyof typeof adapters]?.acp,'No installed ACP adapter for '+tool)
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'fleet-acp-'))
  try {
    const log=path.join(tmp,'probe')
    const result=await execute([tools[tool],...adapters[tool as Tool].acp!,''],root,log,8,undefined,process.env,{probe:!catalog,catalog,env:adapters[tool as Tool].env})
    need(result.state==='passed','ACP handshake unavailable')
    return JSON.parse(fs.readFileSync(log,'utf8'))
  } finally {fs.rmSync(tmp,{recursive:true,force:true})}
}

type Model={provider:string,model:string}
function parseCatalog(tool:Tool,output:string) {
  const models:Model[]=[]
  let table=false
  for (const raw of output.split('\n')) {
    const line=raw.trim()
    if (tool==='pi' && /^provider\s+model\b/i.test(line)) {table=true;continue}
    if (tool==='agy') {
      const label=line.replace(/^[*•-]\s*/,'')
      if (/^Gemini[\w .:/()+-]{0,120}$/i.test(label)) models.push({provider:'google',model:label})
      continue
    }
    const match=table?/^([a-z0-9_.-]+)\s+([\w./:@+-]+)(?:\s|$)/.exec(line):
      tool==='opencode'?/^([a-z0-9_.-]+)\/([\w./:@+-]+)$/.exec(line):null
    if (match) models.push({provider:match[1],model:match[2]})
  }
  return models
}

// Native catalog only. Never send a prompt to detect capabilities.
export function nativeModels(root:string,tool:Tool,binary:string) {
  const args=adapters[tool].catalog
  if (!args) return []
  const result=spawnSync(binary,args,{cwd:root,encoding:'utf8',timeout:5000,killSignal:'SIGKILL',
    maxBuffer:512*1024,env:{...process.env,NO_COLOR:'1'},stdio:['ignore','pipe','ignore']})
  return result.status===0?parseCatalog(tool,result.stdout):[]
}

export async function catalogs(root:string,only?:string,transport?:string) {
  const tools=discover()
  need(!only || Object.hasOwn(tools,only),'Agent not installed')
  need(!transport || (transport==='acp' && only && adapters[only as Tool]?.acp),'Specify an installed ACP tool')
  const rows=[]
  for (const tool of Object.keys(tools) as Tool[]) {
    if (only && tool!==only) continue
    const {catalog,vendor,effort}=adapters[tool]
    let models:Model[]=[]
    if (transport || (only && !adapters[tool].launch)) {
      const result=await probeAcp({root:fs.realpathSync(root),tools},tool,true)
      // agy lists display labels. Other agents accept the option value itself.
      models=result.models.map(({name,value}:Fields)=>({provider:vendor!,model:tool!=='agy' || /^gemini/i.test(value)?value:name}))
        .filter((x:Model)=>typeof x.model==='string' && (tool==='agy'?/^gemini[\w .:/()+-]{0,120}$/i:/^[\w][\w.:/@+() -]{0,127}$/).test(x.model))
    } else if (catalog) {
      models=nativeModels(root,tool,tools[tool])
    }
    // An agent may keep the session this opens as an empty conversation in its own history.
    const note=transport || (only && !adapters[tool].launch)?'Listing models over ACP opened a session in '+tool:undefined
    rows.push({tool,provider:vendor,note,source:models.length?(transport??(adapters[tool].launch?'cli':'acp')):catalog || !adapters[tool].launch?'unknown':'default',
      effort:!!effort,authorization:'unknown',quota:'unknown',models})
  }
  return rows
}
