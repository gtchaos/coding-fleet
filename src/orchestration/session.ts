/** One local writer per native session, across Runs and checkouts. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {spawnSync} from 'node:child_process'
import type {Route} from '../types.ts'
import {alive,discover} from '../agents/agents.ts'
import {need} from '../governance/git.ts'
import {locked,receipt} from '../store/store.ts'

export class SessionBusy extends Error {
  local:boolean
  constructor(local:boolean) {
    super('Session already controlled by Fleet. Return to the original window or close its native session first.')
    this.local=local
  }
}

function storage(tool:string) {
  const home=fs.realpathSync(os.homedir())
  const root=tool==='claude'?process.env.CLAUDE_CONFIG_DIR || path.join(home,'.claude'):
    tool==='codex'?process.env.CODEX_HOME || path.join(home,'.codex'):home
  return fs.existsSync(root)?fs.realpathSync(root):path.resolve(root)
}

// External CLIs need not honor Fleet locks. Query Claude's local agent list
// where available, and check explicit resume arguments without logging argv.
function checkExternal(agent:Route,root:string,id:string) {
  const {tool}=agent
  if (tool!=='claude' && tool!=='codex') return
  const conflict='Session active outside Fleet. Close the other session before resuming.'
  if (tool==='claude' && ['sessions','jobs'].some(d=>fs.existsSync(path.join(root,d)))) {
    const binary=discover().claude
    need(binary && binary===agent.binary,'Claude CLI unavailable or changed')
    const result=spawnSync(binary,['agents','--json'],{cwd:os.homedir(),encoding:'utf8',timeout:3000,killSignal:'SIGKILL'})
    let rows
    try {rows=JSON.parse(result.stdout)} catch {}
    need(result.status===0 && Array.isArray(rows),'Cannot verify active Claude sessions. Check claude agents --json before resuming.')
    need(!rows.some(row=>row?.sessionId===id && (row.pid || row.state==='working' || row.state==='blocked')),conflict)
  }
  const ps=spawnSync('/bin/ps',['-ww','-U',String(process.getuid!()),'-o','args='],
    {encoding:'utf8',maxBuffer:16*1024*1024,timeout:2000})
  need(ps.status===0,'Cannot check for local session conflicts')
  for (const line of ps.stdout.split('\n')) {
    if (!line.includes(id)) continue
    const command=line.trim().replace(/^(?:\S*\/)?(?:node|bun)\s+/,'')
    const argv=agent.binary && command.startsWith(agent.binary+' ')?command.slice(agent.binary.length):
      command.replace(new RegExp('^(?:\\S*/)?'+tool+'\\s+'),'')
    if (command===argv) continue
    const args=argv.trim().split(/\s+/)
    if (tool==='claude' && args.includes('--fork-session')) continue
    const flags=tool==='claude'?['--resume','-r','--session-id']:['resume']
    need(!args.some((arg,i)=>flags.includes(arg) && args[i+1]===id || flags.some(f=>arg===f+'='+id)),conflict)
  }
}

export function claimSession(dir:string,name:string,agent:Route,id?:string|null,{live=false,fresh=false}={}) {
  if (!id) return
  const root=storage(agent.tool)
  const home=path.join(os.homedir(),'.coding-fleet','writers')
  fs.mkdirSync(home,{recursive:true,mode:0o700})
  const file=receipt(home,JSON.stringify([agent.tool,root,id]))
  const owner={token:randomUUID(),pid:process.pid,startedAt:new Date().toISOString(),dir,name,live}
  const read=()=>fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):undefined
  const save=(record:typeof owner & {child?:number})=>{
    const tmp=file+'.'+owner.token
    fs.writeFileSync(tmp,JSON.stringify(record),{mode:0o600,flag:'wx'})
    fs.renameSync(tmp,file)
  }
  locked(home,()=>{
    const prev=read()
    if (prev && alive(prev.pid,prev.startedAt)) throw new SessionBusy(prev.live && prev.dir===dir && prev.name===name)
    need(!prev?.child || !alive(prev.child,prev.startedAt),'Previous native session process still running')
    save(owner)
  })
  // A protocol child may outlive its controller. A release cannot free a
  // newer lease, even if it arrives after the original process went away.
  const track=(child:number)=>locked(home,()=>{
    need(read()?.token===owner.token,'Session ownership changed')
    save({...owner,child})
  })
  const release=()=>locked(home,()=>{
    const current=read()
    if (current?.token!==owner.token) return
    if (current.child && alive(current.child,owner.startedAt)) save({...owner,pid:current.child,live:false})
    else fs.unlinkSync(file)
  })
  try {
    if (!fresh) checkExternal(agent,root,id)
    return {track,release}
  } catch(e) {release();throw e}
}
