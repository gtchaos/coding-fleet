import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { repo, task, sid, until } from './helpers.ts'

test('approval rejection blocks progress until human reopens and approves', (t) => {
  const r = repo(t)
  r.init()
  const open = () => r.call('gates', 'create', 'api', '--approval', '--message', 'Proceed?')
  const q = open()
  r.fail('gates', 'resolve', q.id, '--message', 'maybe')
  r.call('gates', 'resolve', q.id, '--message', 'reject')
  assert.equal(r.call('status').tasks[0].state, 'rejected')
  r.fail('claim', 'api')
  r.fail('gates', 'create', 'api', '--message', 'replace')
  r.call('gates', 'resolve', open().id, '--message', 'approve')
  r.call('claim', 'api')
})

test('trusted check argv cannot be replaced, audit evidence must match', (t) => {
  const r = repo(t)
  fs.writeFileSync(
    path.join(r.cwd, '.coding-fleet.json'),
    JSON.stringify({
      version: 1,
      required_checks: ['unit'],
      checks: { unit: ['node', '--version'] },
    }),
  )
  const base = r.commit(r.cwd)
  assert.throws(() => r.init({ base, checks: { unit: ['true'] } }), /required/)
  r.init({ base, checks: {} })
  const head = r.develop()
  const a = r.call('audit', '--review', r.review(head))
  assert.deepEqual(a.checks[0].argv, ['node', '--version'])
  r.call('gate')
  const s = r.call('history')
  s.audits[0].checks[0].argv = ['true']
  fs.writeFileSync(path.join(r.cwd, '.git/fleet-node/demo/state.json'), JSON.stringify(s))
  r.fail('gate')
})

test('dispatch startup errors have a receipt and permit retry', async (t) => {
  const r = repo(t)
  r.stub('codex', '')
  r.init({ tasks: [task('api', { tool: 'codex' })] })
  const { worktree } = r.call('claim', 'api')
  fs.writeFileSync(path.join(worktree, 'api'), 'unexpected')
  r.call('dispatch', 'api')
  await until(() => r.call('history').mail?.length, 'the failed dispatch report')
  const s = r.call('history')
  assert.equal(s.mail[0].kind, 'dispatch_failed')
  assert.equal(s.tasks[0].state, 'dispatch_failed')
  fs.unlinkSync(path.join(worktree, 'api'))
  r.fail('dispatch', 'api', '--wait')
  assert.equal(r.call('history').tasks[0].runs.length, 1)
})

test('resume before reassignment, restore the pre-verification tree and swap reviewer atomically', (t) => {
  const r = repo(t)
  r.stub(
    'codex',
    "require('fs').writeFileSync('api',process.argv.includes('resume')?'tainted':'draft');console.log(JSON.stringify({type:'thread.started',thread_id:'" +
      sid +
      "'}));process.exit(1)",
  )
  r.stub(
    'claude',
    [
      "if(!process.argv.at(-1).startsWith('Fleet role: Worker')||!process.argv.at(-1).includes('Prefer deletion, reuse'))process.exit(9)",
      "require('fs').appendFileSync('api',' done')",
      "const session_id=process.argv[process.argv.indexOf('--session-id')+1]",
      "console.log(JSON.stringify({type:'result',session_id,is_error:false,result:'done'}))",
    ].join('\n'),
  )
  r.stub(
    'gemini',
    [
      "const commit=require('child_process').execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim()",
      "console.log(JSON.stringify({type:'init',session_id:'22345678-1234-1234-1234-123456789abc'}))",
      "console.log(JSON.stringify({type:'message',role:'assistant',content:JSON.stringify({commit,coverage:'api',findings:[],simplicity:{reuse:'API',dependencies:'none',complexity:'direct'},verdict:'pass'})}))",
      "console.log(JSON.stringify({type:'result',status:'success'}))",
    ].join('\n'),
  )
  r.init({ tasks: [task('api', { tool: 'codex' })], reviewer: { tool: 'claude' }, alternates: [{ tool: 'gemini' }] })
  const old = r.call('claim', 'api').worktree
  r.fail('dispatch', 'api', '--wait')
  const args = ['handoff', 'api', '--agent', 'claude', '--summary', 'continue']
  assert.match(r.fail(...args, '--reviewer', 'codex').message, /resume/)
  assert.equal(r.fail('resume', 'api', '--verify-only').state, 'modified')
  r.fail(...args)
  const next = r.call(...args, '--reviewer', 'codex')
  assert.equal(fs.readFileSync(path.join(next.worktree, 'api'), 'utf8'), 'draft')
  assert.equal(fs.readFileSync(path.join(old, 'api'), 'utf8'), 'tainted')
  assert.equal(r.call('history').reviewer.tool, 'codex')
  r.call('dispatch', 'api', '--wait')
  r.commit(next.worktree)
  const head = r.integrate()
  r.fail('audit')
  r.call('handoff', 'review', '--agent', 'gemini', '--summary', 'quota')
  assert.equal(r.call('history').reviewer.tool, 'gemini')
  r.call('audit')
  assert.equal(r.call('gate').commit, head)
  r.call('handoff', 'review', '--agent', 'codex', '--summary', 'rotate')
  r.fail('gate')
})

test('a reverted protected path still needs sign-off', (t) => {
  const r = repo(t)
  r.init({ tasks: [{ ...task(), paths: ['api', 'package.json'] }] })
  r.develop()
  const file = path.join(r.cwd, 'package.json')
  fs.writeFileSync(file, '{}')
  r.commit(r.cwd)
  fs.unlinkSync(file)
  const head = r.commit(r.cwd)
  r.call('audit', '--review', r.review(head))
  assert.equal(r.fail('gate').state, 'review_required')
  r.call('approve', '--commit', head, '--reason', 'checked history')
  r.call('gate')
})

test('dispatch reserves the worktree of a ready external task and leaves native tasks to claim', async (t) => {
  const r = repo(t)
  r.stub(
    'codex',
    "console.log(JSON.stringify({type:'thread.started',thread_id:'" +
      sid +
      "'}));require('fs').writeFileSync(require('path').basename(process.cwd()),'worker');console.log(JSON.stringify({type:'turn.completed'}))",
  )
  r.init({
    tasks: [
      task('api', { tool: 'codex' }),
      task('web', { tool: 'codex' }),
      task('docs', { tool: 'native', provider: 'openai' }),
    ],
  })
  r.call('dispatch', 'api', '--wait')
  assert.equal(r.call('history').tasks[0].runs.length, 1)
  r.call('dispatch', 'web')
  await until(() => r.call('history').tasks[1].runs.length, 'the web attempt to start')
  assert.equal(r.call('history').tasks[1].runs.length, 1)
  r.fail('dispatch', 'docs')
  assert.equal(r.call('history').tasks[2].state, 'pending')
})

test('a completed attempt clears the failure count and a failed start adds to it', (t) => {
  const r = repo(t)
  const pass =
    "console.log(JSON.stringify({type:'thread.started',thread_id:'" +
    sid +
    "'}));require('fs').writeFileSync('api','worker');console.log(JSON.stringify({type:'turn.completed'}))"
  r.stub('codex', "console.log(JSON.stringify({type:'thread.started',thread_id:'" + sid + "'}));process.exit(1)")
  r.init({ tasks: [task('api', { tool: 'codex' })] })
  r.fail('dispatch', 'api', '--wait')
  r.fail('resume', 'api')
  assert.equal(r.call('status', 'api').tasks[0].remaining, 1)
  r.stub('codex', pass)
  r.call('resume', 'api')
  assert.equal(r.call('status', 'api').tasks[0].remaining, 3)
  assert.equal(r.call('status', 'api').tasks[0].attempts, 3)
})

for (const where of ['checked out', 'not checked out'])
  test('finish commits worker output and integrates parallel work without an agent running Git · ' + where, (t) => {
    const r = repo(t)
    r.stub(
      'codex',
      "console.log(JSON.stringify({type:'thread.started',thread_id:'" +
        sid +
        "'}));const n=require('path').basename(process.cwd());require('fs').writeFileSync(n,'worker '+n);console.log(JSON.stringify({type:'turn.completed'}))",
    )
    r.init({ tasks: [task('api', { tool: 'codex' }), task('web', { tool: 'codex' })] })
    r.call('dispatch', 'api', '--wait')
    r.call('dispatch', 'web', '--wait')
    if (where === 'not checked out') r.git(r.cwd, 'checkout', '-q', '-b', 'elsewhere')
    const api = r.call('finish', 'api'),
      web = r.call('finish', 'web')
    assert.equal(api.integrated, true)
    assert.equal(web.integrated, true)
    const head = r.git(r.cwd, 'rev-parse', 'integration').trim()
    assert.equal(web.head, head)
    assert.equal(r.git(r.cwd, 'show', head + ':api'), 'worker api')
    assert.equal(r.git(r.cwd, 'show', head + ':web'), 'worker web')
    assert.equal(r.git(r.cwd, 'rev-list', '--parents', '-n', '1', head).trim().split(' ').length, 3)
    assert.equal(r.git(r.cwd, 'status', '--porcelain'), '')
    assert.deepEqual(r.call('status').progress.integrate ?? [], [])
  })

for (const where of ['checked out', 'not checked out'])
  test('finish reports a conflict with the integration branch and changes nothing · ' + where, (t) => {
    const r = repo(t)
    r.stub(
      'codex',
      "console.log(JSON.stringify({type:'thread.started',thread_id:'" +
        sid +
        "'}));require('fs').writeFileSync('shared','worker');console.log(JSON.stringify({type:'turn.completed'}))",
    )
    r.init({ tasks: [{ ...task('api', { tool: 'codex' }), paths: ['shared'] }] })
    r.call('dispatch', 'api', '--wait')
    fs.writeFileSync(path.join(r.cwd, 'shared'), 'someone else')
    r.git(r.cwd, 'add', 'shared')
    r.commit(r.cwd)
    const before = r.git(r.cwd, 'rev-parse', 'integration').trim()
    if (where === 'not checked out') r.git(r.cwd, 'checkout', '-q', '-b', 'elsewhere')
    const done = r.call('finish', 'api')
    assert.equal(done.integrated, false)
    assert.match(done.reason, /Merge stopped|Conflicts/)
    assert.match(done.next, /resolve the conflict/)
    assert.equal(r.git(r.cwd, 'rev-parse', 'integration').trim(), before)
    assert.equal(r.git(r.cwd, 'status', '--porcelain'), '')
    assert.equal(r.call('history').tasks[0].state, 'done')
  })

test('finish seals worker output although a commit hook rewrites files', (t) => {
  const r = repo(t)
  r.stub(
    'codex',
    "console.log(JSON.stringify({type:'thread.started',thread_id:'" +
      sid +
      "'}));require('fs').writeFileSync('api','worker');console.log(JSON.stringify({type:'turn.completed'}))",
  )
  r.init({ tasks: [task('api', { tool: 'codex' })] })
  const hook = path.join(r.cwd, '.git', 'hooks', 'pre-commit')
  fs.mkdirSync(path.dirname(hook), { recursive: true })
  fs.writeFileSync(hook, '#!/bin/sh\necho formatted > api\ngit add api\n', { mode: 0o755 })
  r.call('dispatch', 'api', '--wait')
  const done = r.call('finish', 'api')
  assert.equal(done.integrated, true)
  assert.equal(r.git(r.cwd, 'show', done.commit + ':api'), 'worker')
  const { worktree } = r.call('history').tasks[0]
  assert.equal(r.git(worktree, 'status', '--porcelain'), '')
})

test('three failed starts exhaust the budget and a user may dispatch once more', async (t) => {
  const r = repo(t)
  r.stub(
    'codex',
    "console.log(JSON.stringify({type:'thread.started',thread_id:'" +
      sid +
      "'}));require('fs').writeFileSync('api','worker');console.log(JSON.stringify({type:'turn.completed'}))",
  )
  r.init({ tasks: [task('api', { tool: 'codex' })] })
  const { worktree } = r.call('claim', 'api')
  fs.writeFileSync(path.join(worktree, 'api'), 'unexpected')
  for (let i = 1; i <= 3; i++) {
    r.call('dispatch', 'api')
    for (let n = 0; n < 60 && (r.call('history').tasks[0].dispatchFailures ?? 0) < i; n++)
      await new Promise((f) => setTimeout(f, 80))
    assert.equal(r.call('history').tasks[0].dispatchFailures, i)
  }
  assert.equal(r.call('status').progress.nextAction, 'budget_exhausted')
  fs.unlinkSync(path.join(worktree, 'api'))
  assert.match(r.fail('dispatch', 'api').message, /dispatch api --once/)
  Object.assign(r.env, { FLEET_ROLE: 'leader', FLEET_NAME: 'demo' })
  assert.match(r.fail('dispatch', 'api', '--once').message, /Only a user/)
  delete r.env.FLEET_ROLE
  assert.equal(r.call('dispatch', 'api', '--wait', '--once').state, 'passed')
})

test('an attempt cut short counts toward the breaker and a user stop does not', (t) => {
  const r = repo(t)
  r.stub('codex', "console.log(JSON.stringify({type:'thread.started',thread_id:'" + sid + "'}))")
  r.init({ tasks: [task('api', { tool: 'codex' })] })
  r.fail('dispatch', 'api', '--wait')
  assert.equal(r.call('history').tasks[0].runs[0].state, 'interrupted')
  assert.equal(r.call('status', 'api').tasks[0].remaining, 2)
  r.fail('resume', 'api')
  r.fail('resume', 'api')
  assert.equal(r.call('status').progress.nextAction, 'budget_exhausted')
  const file = path.join(r.cwd, '.git', 'fleet-node', 'demo', 'state.json')
  const s = JSON.parse(fs.readFileSync(file, 'utf8'))
  for (const run of s.tasks[0].runs) run.userStopped = true
  fs.writeFileSync(file, JSON.stringify(s))
  assert.equal(r.call('status', 'api').tasks[0].remaining, 3)
})

test('a refused dispatch reserves no worktree or slot', (t) => {
  const r = repo(t)
  r.stub('codex', '')
  r.init({ tasks: [task('api', { tool: 'codex' })] })
  const before = r.call('status').slots
  for (const args of [
    ['dispatch', 'api', '--verify-only'],
    ['dispatch', 'api', '--verify-only', '--wait'],
  ]) {
    assert.match(r.fail(...args).message, /recorded attempt/)
    const s = r.call('history').tasks[0]
    assert.equal(s.state, 'pending')
    assert.equal(s.worktree, undefined)
    assert.equal(r.call('status').slots, before)
  }
  assert.equal(r.git(r.cwd, 'worktree', 'list').split('\n').length, 1)
})
