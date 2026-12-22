import {readFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {commit,need} from './git.mjs'

// Resolve relative to the installed CLI, never the candidate worktree.
export function instructions(role) {
  const source=readFileSync(new URL('../../skills/fleet/references/roles.md',import.meta.url),'utf8')
  const sections=source.split(/^## /m).slice(1)
  function section(name) {
    const matches=sections.filter(s=>s.split(/\r?\n/,1)[0]===name)
    const body=matches[0]?.slice(name.length).trim()
    need(matches.length===1 && body,'Missing or duplicate Skill section: '+name)
    return body
  }
  return ['Fleet role: '+role,section('Shared'),section(role)].join('\n')
}

export function nativeBrief(s,t,rules) {
  const review=!t
  need((review?s.reviewer:t.agent)?.tool==='native','Require a native assignment')
  if (t) need(['claimed','native'].includes(t.state) && !t.gate && !t.rejected,'Native task unavailable')
  const context=review
    ? {commit:commit(s.root,s.ref),base:s.base,goals:s.tasks.map(x=>x.goal)}
    : {task:t.id,goal:t.goal,paths:t.paths,contracts:t.contracts,worktree:t.worktree,summary:t.transfer?.summary}
  const body=(rules??instructions(review?'Reviewer':'Worker'))+'\nAssignment data: '+JSON.stringify(context)
  const id=createHash('sha256').update(JSON.stringify([s.root,s.name,body])).digest('hex').slice(0,20)
  const reply=review?'Return JSON with brief, session, commit, verdict (pass or fail), coverage and findings array. Set brief to ':
    'Before starting, acknowledge this brief ID to the host: '
  return {id,prompt:body+'\n'+reply+id}
}
