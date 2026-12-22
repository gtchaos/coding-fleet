import type {Route} from '../types.ts'
import {spawnSync} from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import {commit,need} from '../governance/git.ts'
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

export function doctor(repo:string,tool?:string) {
  const {root,home}=location(repo)
  commit(root,'HEAD')
  const tools=discover(), common=path.dirname(home)
  const paths={'Fleet state':home,'Git refs':path.join(common,'refs','heads'),
    'Git worktrees':path.join(common,'worktrees'),'Worktree parent':root+'-fleet'}
  const local=probe(paths,fs,path)
  let codex
  if (tools.codex && (!tool || tool==='codex')) {
    const script='process.stdout.write(('+probe.toString()+')(JSON.parse(process.argv[1]),require("node:fs"),require("node:path")))'
    const r=spawnSync(tools.codex,['sandbox','-c','sandbox_mode="workspace-write"','--',
      process.execPath,'-e',script,JSON.stringify(paths)],{cwd:root,encoding:'utf8',timeout:6000,maxBuffer:65536})
    codex=r.status===0 && r.stdout==='ok'?'ok':
      r.status===0 && Object.keys(paths).some(k=>r.stdout===k+': write denied')?r.stdout:'sandbox probe unavailable'
  }
  return {root,tools,local,codex,agents:capabilities(tools)}
}

export function checkStart(repo:string,agent:Route) {
  const {local,codex}=doctor(repo,agent.tool)
  need(local==='ok',local+'. Run fleet doctor.')
  if (agent.tool==='codex') need(codex==='ok','Codex: '+(codex??'unavailable')+
    '. Run fleet doctor. Use the fleet skill in an authorized host or choose another approved agent.')
}

export async function probeAcp({tools,root}:ReturnType<typeof doctor>,tool:string) {
  need(Object.hasOwn(tools,tool) && adapters[tool as keyof typeof adapters]?.acp,'No installed ACP adapter for '+tool)
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'fleet-acp-'))
  try {
    const log=path.join(tmp,'probe')
    const result=await execute([tools[tool],...adapters[tool as keyof typeof adapters].acp!,''],root,log,8,undefined,process.env,{probe:true})
    need(result.state==='passed','ACP handshake unavailable')
    return JSON.parse(fs.readFileSync(log,'utf8'))
  } finally {fs.rmSync(tmp,{recursive:true,force:true})}
}
