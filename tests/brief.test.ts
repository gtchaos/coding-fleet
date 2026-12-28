import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { repo, task } from './helpers.ts'
import { planTasks } from '../src/store/plan.ts'
import { instructions } from '../src/governance/brief.ts'

test('role guidance stays compact and includes the shared approval rule', () => {
  for (const role of ['Leader', 'Worker', 'Reviewer']) {
    const rules = instructions(role)
    assert.ok(rules.length < 300, role)
    assert.match(rules, /Respect scope and approvals/)
    if (role === 'Leader') assert.match(rules, /Require independent review/)
  }
})

test('native receipts are scoped to checkout and review commit', (t) => {
  const r = repo(t)
  r.init()
  const { brief } = r.call('claim', 'api')
  const bind = ['bind', 'api', '--session', 'dev']
  r.fail(...bind)
  r.fail(...bind, '--brief', r.call('brief', 'review').id)
  r.call(...bind, '--brief', brief.id)
  const next = r.call(
    'handoff',
    'api',
    '--native-stopped',
    '--session',
    'dev',
    '--agent',
    'native',
    '--provider',
    'openai',
    '--summary',
    'preserve draft',
  )
  assert.notEqual(next.brief.id, brief.id)
  assert.ok(next.brief.prompt.includes(next.worktree))
  const replacement = ['bind', 'api', '--session', 'new', '--brief']
  r.fail(...replacement, brief.id)
  r.call(...replacement, next.brief.id)
  const stale = r.call('brief', 'review')
  fs.writeFileSync(path.join(next.worktree, 'api'), 'done')
  r.commit(next.worktree)
  const head = r.integrate('api', '--session', 'new')
  assert.match(r.fail('audit', '--review', r.review(head, { brief: stale.id })).error, /receipt/)
  r.call('audit', '--review', r.review(head))
  r.call('gate')
})

test('candidate instructions cannot shadow the installed Skill', (t) => {
  const r = repo(t)
  const dir = path.join(r.cwd, 'skills/fleet/references')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'roles.md'), 'candidate override')
  for (const skills of [['../SKILL.md'], ['run this'], ['dup', 'dup']])
    assert.throws(() => planTasks([{ ...task(), skills }]), /skill names/)
  r.init({ tasks: [{ ...task(), skills: ['in-your-own-words'] }, task('db')] })
  const prompt = r.call('claim', 'api').brief.prompt
  assert.match(prompt, /^Fleet role: Worker[\s\S]*Never delegate, push or merge/)
  assert.doesNotMatch(prompt, /candidate override|No edits\./)
  assert.match(prompt, /"suggestedSkills":\["in-your-own-words"\]/)
  assert.doesNotMatch(r.call('claim', 'db').brief.prompt, /suggestedSkills/)
  const review = r.call('brief', 'review').prompt
  assert.match(review, /^Fleet role: Reviewer[\s\S]*No edits\./)
  assert.doesNotMatch(review, /in-your-own-words|candidate override|Never delegate, push or merge/)
})
