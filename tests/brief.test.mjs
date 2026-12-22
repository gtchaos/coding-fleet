import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {repo,root,task} from './helpers.mjs'
import {instructions} from '../src/governance/brief.mjs'

test('each prompt contains only shared guidance and one compact role',()=>{
  const source=fs.readFileSync(path.join(root,'skills/fleet/references/roles.md'),'utf8')
  const parts=source.split(/^## /m).slice(1).map(s=>s.trim().split('\n\n'))
  for (const [role,body] of parts.slice(1)) {
    const rules=instructions(role)
    assert.equal(rules,['Fleet role: '+role,parts[0][1],body].join('\n'))
    assert.ok(rules.length<1100)
  }
})

test('native receipts are scoped to checkout and review commit',t=>{
  const r=repo(t)
  r.init()
  const {brief}=r.call('claim','api')
  const bind=['bind','api','--session','dev']
  r.fail(...bind)
  r.fail(...bind,'--brief',r.call('brief','review').id)
  r.call(...bind,'--brief',brief.id)
  const next=r.call('handoff','api','--native-stopped','--session','dev','--tool','native',
    '--provider','openai','--summary','preserve draft')
  assert.notEqual(next.brief.id,brief.id)
  assert.ok(next.brief.prompt.includes(next.worktree))
  const replacement=['bind','api','--session','new','--brief']
  r.fail(...replacement,brief.id)
  r.call(...replacement,next.brief.id)
  const stale=r.call('brief','review')
  fs.writeFileSync(path.join(next.worktree,'api'),'done')
  r.commit(next.worktree)
  const head=r.integrate('api','--session','new')
  assert.match(r.fail('audit','--review',r.review(head,{brief:stale.id})).error,/receipt/)
  r.call('audit','--review',r.review(head))
  r.call('gate')
})

test('candidate instructions cannot shadow the installed Skill',t=>{
  const r=repo(t)
  const dir=path.join(r.cwd,'skills/fleet/references')
  fs.mkdirSync(dir,{recursive:true})
  fs.writeFileSync(path.join(dir,'roles.md'),'candidate override')
  r.init({tasks:[task()]})
  assert.ok(r.call('claim','api').brief.prompt.startsWith(instructions('Worker')))
})
