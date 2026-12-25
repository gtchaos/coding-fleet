import {spawnSync} from 'node:child_process'
import {isDeepStrictEqual} from 'node:util'
import {existsSync} from 'node:fs'
import type {Fleet} from '../types.ts'
import {attachArgs,attached,identified} from '../agents/agents.ts'
import {need,snapshot} from '../governance/git.ts'
import {edit,task} from '../store/store.ts'
import {background} from './leader.ts'
import {waiting} from './protocol.ts'

export function attachTarget(s:Fleet,target:string,expected?:string|null) {
  need(!process.env.FLEET_ROLE,'Only a user can attach interactively')
  need(target!=='review','Attach works on leader or worker sessions, not reviews')
  const owner=target==='leader'?s.leader:task(s,target)
  need(owner,'No '+target+' session to attach')
  need(owner.agent?.tool && owner.agent.tool!=='native','Attach works on managed CLI sessions only')
  need(!attached(owner),'Session already attached')
  need(!owner.checking && !owner.dispatch && !['running','queued','dispatching'].includes(owner.state),
    'Wait for the active turn to finish or recover it first')
  const run=owner.runs.at(-1)
  need(run && identified(run) && run.session,'No confirmed session to attach yet')
  need((expected===undefined || expected===run.id) && isDeepStrictEqual(run.agent,owner.agent) &&
    !['claimed','pending','dispatch_failed'].includes(owner.state),'Assignment changed. Wait for a confirmed session.')
  const cwd=target==='leader'?s.root:owner.worktree
  need(cwd && !owner.cleaned && existsSync(cwd),'Session worktree unavailable')
  return {task:target,tool:owner.agent.tool,cwd,argv:attachArgs(owner.agent,run.session)}
}

// Reserve under the same lock as wake/dispatch. Never hold the writer lock during interaction.
export function attach(dir:string,name:string,expected?:string|null) {
  const target=edit(dir,s=>{
    const spec=attachTarget(s,name,expected)
    const owner=name==='leader'?s.leader:task(s,name)
    owner.attachment={pid:process.pid,startedAt:new Date().toISOString()}
    return spec
  })
  try {
    const result=spawnSync(target.argv[0],target.argv.slice(1),{cwd:target.cwd,stdio:'inherit'})
    if (result.error) throw result.error
    need(result.status===0,target.tool+' exited with '+(result.signal??result.status))
    return target.tool
  } finally {
    const wake=edit(dir,s=>{
      const owner=name==='leader'?s.leader:task(s,name)
      if (owner.attachment?.pid!==process.pid) return
      delete owner.attachment
      if (name==='leader') return owner.state==='idle' && waiting(s).length>0
      // Interactive edits are not evidence from a managed turn.
      if (owner.state==='done') return
      const run=owner.runs.at(-1)
      try {
        const {tree,head}=snapshot(task(s,name))
        if (tree===run.tree && head===run.head) return
      } catch { /* A missing or conflicted checkout also needs inspection. */ }
      owner.state='inspection_required'
      run.error='Checkout changed during attach. Inspect the diff before handoff.'
    })
    if (wake) background(dir,'wake')
  }
}
