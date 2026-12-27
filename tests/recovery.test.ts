import type { Fields } from '../src/types.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { setTimeout as wait } from 'node:timers/promises'
import { repo, task, sid, native } from './helpers.ts'

const codex = { tool: 'codex' },
  agy = { tool: 'agy', model: 'Gemini High', transport: 'cli' }
const verify = { ...task('check'), type: 'verify' }
const emit = "console.log(JSON.stringify({type:'thread.started',thread_id:'" + sid + "'}));"
function bind(r: ReturnType<typeof repo>) {
  const { brief } = r.call('claim', 'check')
  r.call('bind', 'check', '--session', 'test', '--brief', brief.id)
}
test('verify paths never authorize integration changes or repair scope', (t) => {
  const r = repo(t)
  r.init({ tasks: [verify] })
  bind(r)
  r.call('finish', 'check', '--session', 'test')
  fs.writeFileSync(r.cwd + '/check', 'outside')
  const head = r.commit(r.cwd)
  assert.match(r.fail('audit', '--review', r.review(head)).error, /scoped/)
  r.fail('gate')
  const plan = r.file({ tasks: [{ ...task('fix'), paths: ['check'] }] })
  assert.match(r.fail('repair', '--plan', plan, '--reason', 'fix', '--commit', head).message, /contract/)
})

test('failed verification retries pinned checks and runs again after scoped repair', (t) => {
  const r = repo(t)
  r.init({
    tasks: [task(), { ...verify, after: ['api'] }],
    checks: { unit: [process.execPath, '-e', "if(require('fs').readFileSync('api','utf8')!=='fixed')process.exit(1)"] },
  })
  const head = r.develop()
  bind(r)
  for (let i = 0; i < 4; i++) assert.match(r.fail('finish', 'check', '--session', 'test').message, /Failed check/)
  assert.equal(r.call('status').tasks[1].state, 'verification_failed')
  assert.equal(r.call('status').progress.nextAction, 'repair_required')
  assert.match(r.fail('finish', 'check', '--session', 'test').message, /budget/)
  r.fail('gate')
  r.call(
    'repair',
    '--plan',
    r.file({ tasks: [{ ...task('fix'), paths: ['api'] }] }),
    '--commit',
    head,
    '--reason',
    'repair',
  )
  r.fail('claim', 'check')
  const { worktree, brief } = r.call('claim', 'fix')
  r.call('bind', 'fix', '--session', 'fix', '--brief', brief.id)
  fs.writeFileSync(worktree + '/api', 'fixed')
  r.commit(worktree)
  const next = r.integrate('fix', '--session', 'fix')
  bind(r)
  assert.equal(r.call('finish', 'check', '--session', 'test').commit, next)
  r.call('audit', '--review', r.review(next))
  r.call('gate')
})

function setup(t: Pick<import('node:test').TestContext, 'after'>, code: string, fields: Fields = {}) {
  const r = repo(t)
  r.stub('agy', code)
  r.stub('codex', emit + "console.log(JSON.stringify({type:'turn.completed'}))")
  r.stub('claude', '')
  r.init({ tasks: [{ ...task('api', agy), ...fields }], reviewer: { tool: 'claude' }, alternates: [codex] })
  r.call('claim', 'api')
  return r
}
const failure = (error: string) =>
  "console.log(JSON.stringify({event:'result',result:{conversation_id:'" +
  sid +
  "',status:'ERROR',error:'" +
  error +
  "'}}));process.exit(1)"
const draft = "require('fs').writeFileSync('api','draft');"
const switchArgs = ['handoff', 'api', '--agent', 'codex', '--summary', 'verify existing changes']
test('login pause survives a modified verification checkout', (t) => {
  const r = setup(t, draft + failure('session expired'), { type: 'verify' })
  assert.equal(r.fail('dispatch', 'api', '--wait').state, 'modified')
  assert.deepEqual(r.call('status').progress.login, ['api'])
  Object.assign(r.env, { FLEET_ROLE: 'leader', FLEET_NAME: 'demo' })
  assert.match(r.fail(...switchArgs, '--reason', 'switch').message, /human/)
})
test('login retry without an ID keeps the previously verified target only', (t) => {
  const r = setup(t, draft + failure('session expired'))
  r.fail('dispatch', 'api', '--wait')
  r.stub('agy', failure('session expired').replace(sid, ''))
  assert.equal(r.fail('resume', 'api').evidence, 'unverified')
  assert.equal(r.call('status').tasks[0].resumable, true)
  r.fail('finish', 'api')
  r.stub(
    'agy',
    "if(!process.argv.includes('" +
      sid +
      "'))process.exit(2);require('fs').appendFileSync('api','done');console.log(JSON.stringify({event:'result',result:{conversation_id:'" +
      sid +
      "',status:'SUCCESS'}}))",
  )
  assert.equal(r.call('resume', 'api', '--session', sid).evidence, 'confirmed')
})
for (const cmd of ['sync', 'dispatch'])
  test(cmd + ' verification handoff accepts existing work without another edit', async (t) => {
    const r = setup(t, draft + failure('quota exhausted'))
    r.fail('dispatch', 'api', '--wait')
    const { worktree } = r.call(...switchArgs)
    r.call('dispatch', 'api', '--verify-only', ...(cmd === 'sync' ? ['--wait'] : []))
    let state
    for (let i = 0; i < 40; i++) {
      state = r.call('status', 'api').tasks[0].state
      if (!['dispatching', 'running'].includes(state)) break
      await wait(100)
    }
    assert.equal(state, 'passed')
    assert.equal(fs.readFileSync(worktree + '/api', 'utf8'), 'draft')
    r.commit(worktree)
    r.integrate()
  })
test('explicit Codex failure outweighs exit zero and partial output', (t) => {
  const r = repo(t)
  r.stub('codex', emit + draft + "console.log(JSON.stringify({type:'turn.failed',error:{message:'internal error'}}))")
  r.init({ tasks: [task('api', codex)], reviewer: native })
  r.call('claim', 'api')
  r.fail('dispatch', 'api', '--wait', '--verify-only')
  assert.equal(r.fail('dispatch', 'api', '--wait').state, 'failed')
  r.fail('finish', 'api')
})

test('truncated Codex turn preserves progress but cannot finish until confirmed resume', (t) => {
  const r = repo(t)
  r.stub('codex', emit + draft)
  r.init({ tasks: [task('api', codex)] })
  const { worktree } = r.call('claim', 'api')
  assert.equal(r.fail('dispatch', 'api', '--wait').state, 'interrupted')
  r.fail('finish', 'api')
  r.stub(
    'codex',
    emit + "require('fs').appendFileSync('api',' done');console.log(JSON.stringify({type:'turn.completed'}))",
  )
  assert.equal(r.call('resume', 'api').state, 'passed')
  assert.equal(fs.readFileSync(worktree + '/api', 'utf8'), 'draft done')
  r.commit(worktree)
  r.integrate()
})

test('structured numeric code does not hide expired login', (t) => {
  const r = repo(t)
  r.stub('codex', emit + "console.log(JSON.stringify({type:'turn.failed',error:{code:401,message:'session expired'}}))")
  r.init({ tasks: [task('api', codex)] })
  r.call('claim', 'api')
  assert.equal(r.fail('dispatch', 'api', '--wait').failure, 'login_required')
  Object.assign(r.env, { FLEET_ROLE: 'leader', FLEET_NAME: 'demo' })
  assert.match(r.fail('resume', 'api').message, /sign in/)
})

for (const action of ['resume', 'handoff'])
  test('only user can authorize one more ' + action, (t) => {
    const r = setup(t, draft + failure('network'))
    r.fail('dispatch', 'api', '--wait')
    for (let i = 0; i < 2; i++) assert.equal(r.fail('resume', 'api').state, 'failed')
    const state = r.call('status')
    assert.equal(state.tasks[0].resumable, false)
    assert.equal(state.progress.nextAction, 'budget_exhausted')
    const args = action === 'resume' ? ['resume', 'api'] : switchArgs
    assert.match(r.fail(...args).message, /budget/)
    Object.assign(r.env, { FLEET_ROLE: 'leader', FLEET_NAME: 'demo' })
    assert.match(r.fail(...args, '--once').message, /user/)
    delete r.env.FLEET_ROLE
    if (action === 'resume') {
      assert.equal(r.fail(...args, '--once').state, 'failed')
      assert.match(r.fail(...args).message, /budget/)
    } else {
      const { worktree } = r.call(...args, '--once')
      assert.equal(fs.readFileSync(worktree + '/api', 'utf8'), 'draft')
      assert.equal(r.call('dispatch', 'api', '--wait', '--verify-only').state, 'passed')
    }
  })

test('worker auth rejection requires manual retry on identical work', (t) => {
  const r = repo(t)
  r.stub('codex', "console.log(JSON.stringify({type:'turn.failed',error:{code:'login_expired'}}))")
  r.init({ tasks: [task('api', codex)] })
  const w = r.call('claim', 'api')
  r.fail('dispatch', 'api', '--wait')
  Object.assign(r.env, { FLEET_ROLE: 'leader', FLEET_NAME: 'demo' })
  r.fail('resume', 'api')
  delete r.env.FLEET_ROLE
  r.stub(
    'codex',
    emit +
      "if(process.argv.includes('resume'))process.exit(2);require('fs').writeFileSync('api','work');console.log(JSON.stringify({type:'turn.completed'}))",
  )
  fs.writeFileSync(w.worktree + '/api', 'other work')
  r.fail('resume', 'api')
  fs.unlinkSync(w.worktree + '/api')
  assert.equal(r.call('resume', 'api').session, sid)
})

test('recovered quota failure retains handoff evidence and never resumes', (t) => {
  const r = setup(t, draft + failure('quota exhausted'))
  r.fail('dispatch', 'api', '--wait')
  const state = r.call('history'),
    worker = state.tasks[0]
  worker.state = 'running'
  Object.assign(worker.runs[0], { state: 'running', owner: 99999999, pid: 99999999, failure: undefined })
  fs.writeFileSync(r.cwd + '/.git/fleet-node/demo/state.json', JSON.stringify(state))
  const recovered = r.call('recover', 'api')
  assert.equal(recovered.failure, 'quota_exhausted')
  assert.match(recovered.next, /fleet handoff api/)
  assert.match(r.fail('resume', 'api').message, /Quota/)
  const next = r.call(...switchArgs)
  assert.equal(fs.readFileSync(next.worktree + '/api', 'utf8'), 'draft')
})

test('abandoned dispatch, checks and audit return local guidance without messages', (t) => {
  const r = repo(t)
  r.stub('codex', 'process.exit(7)')
  r.init({ tasks: [task('api', codex)] })
  r.call('claim', 'api')
  const s = r.call('history'),
    worker = s.tasks[0],
    dead = 99999999
  const save = () => fs.writeFileSync(r.cwd + '/.git/fleet-node/demo/state.json', JSON.stringify(s))
  worker.state = 'dispatching'
  worker.dispatch = { id: 'lost', pid: dead }
  save()
  assert.match(r.call('recover', 'api').next, /fleet dispatch api/)
  assert.deepEqual(r.call('history').mail, s.mail)
  delete worker.dispatch
  worker.state = 'passed'
  worker.checking = { id: 'lost-checks', owner: dead, pid: dead }
  save()
  // Checks whose process died are flagged like any other attempt that stopped without reporting.
  const row = r.call('status', 'api').tasks[0]
  assert.equal(row.state, 'stale')
  assert.match(row.attention, /fleet recover api/)
  assert.doesNotMatch(row.error, /fleet stop/)
  assert.match(r.call('recover', 'api').next, /fleet finish api/)
  assert.equal(r.call('history').tasks[0].checking, undefined)
  delete worker.checking
  s.audits.push({ id: 'review', state: 'running', owner: dead, pid: dead })
  save()
  assert.match(r.fail('resume', 'review').message, /fleet recover review/)
  r.fail('recover', 'review', '--attempt', 'old')
  assert.match(r.call('recover', 'review', '--attempt', 'review').next, /fleet audit/)
  const after = r.call('history')
  assert.equal(after.audits.length, 1)
  assert.equal(after.audits[0].state, 'fail')
  assert.deepEqual(after.mail, s.mail)
  assert.match(r.invoke('recover', '--help').stdout, /No model calls or leader wake/)
  assert.match(r.invoke('resume', '--help').stdout, /may consume model quota/i)
})
