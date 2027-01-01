/** What a Run does when a process, a lock or a checkout fails it halfway. Each case lost work or stopped a Run. */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { runId } from '../src/store/db/runs/run-store.ts'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { codexPolicy, repo, sid, task, until } from './helpers.ts'
import type { Fields, Run, Attempt } from '../src/types.ts'
import { stalled } from '../src/agents/agents.ts'
import { classifyFailure } from '../src/agents/stream.ts'
import { callers } from '../src/runtime/orchestration/caller.ts'
import { connectLeader } from '../src/runtime/orchestration/leader-host.ts'
import { dispatch, failStart } from '../src/runtime/orchestration/dispatch.ts'
import {
  continueLostLeader,
  chatSendLeader,
  finishLeaderTurn,
  reply,
  send,
} from '../src/runtime/orchestration/leader.ts'
import {
  failedDispatch,
  inbox,
  noteStalled,
  owedMail,
  post,
  reserve,
  resting,
  waiting,
} from '../src/runtime/orchestration/protocol.ts'
import { control, finishWorker } from '../src/runtime/orchestration/workers.ts'
import { callRuntime } from '../src/runtime/rpc/client.ts'
import { endpoint } from '../src/runtime/rpc/endpoint.ts'
import { acquire } from '../src/store/lock.ts'
import { slots, strikes } from '../src/store/rules.ts'
import { managedLeader, edit, read } from '../src/store/store.ts'
import { progress, view } from '../src/store/view.ts'

type Repo = ReturnType<typeof repo>
const codex = { tool: 'codex', provider: 'openai' }
const at = () => new Date().toISOString()
const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid!
const running = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

// A leader turn ends at once and logs what it was asked. A worker writes its file and waits for `go` before it passes.
const script = (home: string) => `
const fs=require('fs'), home=${JSON.stringify(home)}, role=process.env.FLEET_ROLE, args=process.argv
const send=e=>process.stdout.write(JSON.stringify(e)+'\\n')
const answer=text=>send({type:'item.completed',item:{type:'agent_message',text}})
const log=text=>fs.appendFileSync(home+'/turns',JSON.stringify(text)+'\\n')
if(args[2]==='app-server'){
  let n=0
  require('readline').createInterface({input:process.stdin}).on('line',line=>{
    const m=JSON.parse(line)
    if(m.method==='initialize')send({id:m.id,result:{userAgent:'x'}})
    if(m.method==='thread/resume')send({id:m.id,result:{${codexPolicy('m.params')},thread:{id:m.params.threadId}}})
    if(m.method==='thread/start')send({id:m.id,result:{${codexPolicy('m.params')},thread:{id:'${sid}'}}})
    if(m.method==='turn/interrupt')send({method:'turn/completed',params:{turn:{id:m.params.turnId,status:'interrupted'}}})
    if(m.method==='turn/start'){
      const id='t'+(++n)
      log(m.params.input[0].text)
      send({id:m.id,result:{turn:{id,status:'inProgress'}}})
      send({method:'turn/started',params:{threadId:'${sid}',turn:{id}}})
      if(fs.existsSync(home+'/hang'))return
      send({method:'item/completed',params:{turnId:id,item:{type:'agentMessage',text:'ok'}}})
      send({method:'turn/completed',params:{turn:{id,status:'completed'}}})
    }
  })
}else if(role==='leader'){
  log(args.at(-1))
  send({type:'thread.started',thread_id:'${sid}'});answer('ok');send({type:'turn.completed'})
}else{
  send({type:'thread.started',thread_id:require('crypto').randomUUID()})
  fs.writeFileSync(role,'work')
  if(role==='api')fs.writeFileSync('README','from api\\n')
  const child=require('child_process').spawn('sleep',['60'],{stdio:'ignore'});child.unref()
  fs.writeFileSync(home+'/child-'+role,String(child.pid))
  const timer=setInterval(()=>{
    if(!fs.existsSync(home+'/go'))return
    clearInterval(timer);answer('RESULT-'+role);send({type:'turn.completed'})
  },50)
}`

function managed(t: Parameters<typeof repo>[0], fields: Fields = {}) {
  const r = repo(t)
  r.stub('codex', script(r.tmp))
  r.init({ tasks: [{ ...task('api', codex), paths: ['api', 'README'] }], ...fields })
  process.env.PATH = r.env.PATH
  const dir = r.runDir()
  const change = (fn: (s: Run) => void) => edit(dir, (s) => void fn(s))
  const go = () => fs.writeFileSync(path.join(r.tmp, 'go'), '')
  const turns = () =>
    fs.existsSync(path.join(r.tmp, 'turns')) ? fs.readFileSync(path.join(r.tmp, 'turns'), 'utf8').split('\n') : []
  const heard = (what: string) => until(turns, 'the leader to hear ' + what, (all) => all.some((x) => x.includes(what)))
  return { ...r, dir, change, go, turns, heard, state: () => read(dir) }
}
/** Give the Run an idle leader that has not had a turn yet. */
function lead(r: Repo & { change(fn: (s: Run) => void): void }, attempts: Partial<Attempt>[] = []) {
  r.change((s) => {
    const agent = { tool: 'codex', vendor: 'openai', provider: 'openai', binary: path.join(r.bin, 'codex') }
    s.leader = { id: 'leader', state: 'idle', goal: 'g', timeout: 60, attempts: attempts, agent } as Run['leader']
  })
}
function work(s: Run, owner: number, id = 'w1') {
  s.tasks[0].state = 'running'
  s.tasks[0].attempts.push({ id, owner, state: 'running', startedAt: at(), log: '/nowhere' } as Attempt)
}
const wake = (r: { dir: string; env: NodeJS.ProcessEnv }) =>
  callRuntime({ method: 'job', dir: r.dir, job: { kind: 'wake' }, env: { ...r.env } })

test('a result outlives a busy Run and the Runtime that was taking it', { timeout: 90000 }, async (t) => {
  const r = managed(t)
  lead(r)
  r.call('dispatch', 'api')
  await until(() => fs.existsSync(path.join(r.tmp, 'child-api')), 'the worker to start')
  const release = acquire(r.dir, 'writing')!
  r.go()
  await new Promise((resolve) => setTimeout(resolve, 2000))
  const [owner] = fs.readdirSync(path.join(endpoint().dir, 'owner'))
  process.kill(Number(owner.split('.')[0]), 'SIGKILL')
  release()
  await r.heard('RESULT-api')
  const [attempt] = r.state().tasks[0].attempts
  assert.equal(attempt.state, 'passed')
  // A host that never saw the reply asks again. It gets the same receipt and the wake, not a second event.
  const again = finishWorker(r.dir, 'api', attempt.id, attempt.owner!, { state: 'failed' })
  assert.deepEqual([again.value.state, again.wake], ['passed', r.dir])
  assert.equal(r.state().mail.filter((m) => m.kind === 'worker_done').length, 1)
  // What the worker left running could still have written to its checkout.
  const child = Number(fs.readFileSync(path.join(r.tmp, 'child-api'), 'utf8'))
  await until(() => !running(child), 'the child to end')
})

test('a duplicate failure gets its own receipt across later reservations', (t) => {
  const r = managed(t)
  const pid = process.pid,
    first = randomUUID(),
    second = randomUUID()
  dispatch(r.dir, 'api', { pid, id: first })
  const receipt = failStart(r.dir, 'api', first, pid, 'a'.repeat(499) + '😀').value
  dispatch(r.dir, 'api', { pid, id: second })
  const replay = () => failStart(r.dir, 'api', first, pid, 'changed').value
  assert.deepEqual(replay(), receipt)
  assert.equal(r.state().tasks[0].dispatch?.id, second)
  assert.throws(() => failStart(r.dir, 'api', first, pid + 1, 'wrong'), /reservation changed/)
  failStart(r.dir, 'api', second, pid, 'second')
  assert.deepEqual(replay(), receipt)
  assert.equal(r.state().tasks[0].dispatchError, 'second')
  assert.equal(r.state().mail.length, 2)
})

test('a dead live leader without a session releases the Run for archiving', (t) => {
  const r = managed(t)
  lead(r, [
    {
      id: 'lost',
      state: 'running',
      live: randomUUID(),
      mark: 3,
      owner: deadPid(),
      startedAt: at(),
      log: r.dir + '/lost.log',
    },
  ])
  r.change((s) => {
    managedLeader(s).state = 'running'
  })
  continueLostLeader(r.dir)
  const s = r.state()
  assert.equal(managedLeader(s).state, 'blocked')
  assert.equal(managedLeader(s).attempts[0].state, 'interrupted')
  assert.equal(r.call('storage', 'archive', 'demo').action, 'archive')
})

test('a wake continues a leader whose process is gone', async (t) => {
  const r = managed(t)
  const run = { session: sid, requested: sid, resuming: true, evidence: 'confirmed' as const }
  lead(r, [{ ...run, id: 'lost', owner: deadPid(), state: 'running', startedAt: at(), log: r.dir + '/lost.log' }])
  r.change((s) => {
    managedLeader(s).state = 'running'
    post(s, 'api', 'leader', 'news', undefined, 'message')
  })
  await wake(r)
  await until(r.state, 'the lost turn to be settled', (s) => managedLeader(s).attempts[0].state === 'interrupted')
  await r.heard('news')
})

test('a live leader takes events while its dashboard asks for nothing', async (t) => {
  const r = managed(t)
  lead(r)
  chatSendLeader(r.dir, 'hello')
  const channel = connectLeader(
    r.dir,
    r.cwd,
    () => {},
    () => {},
  )
  t.after(() => channel.detach())
  await r.heard('hello')
  await until(r.state, 'the first turn to end', (s) => managedLeader(s).attempts.at(-1)?.state === 'passed')
  r.change((s) => void post(s, 'api', 'leader', 'progress in the background'))
  await r.heard('progress in the background')
})

test('a live timeout schedules a retry of the same confirmed session', async (t) => {
  const r = managed(t)
  lead(r)
  fs.writeFileSync(path.join(r.tmp, 'hang'), '')
  r.change((s) => {
    managedLeader(s).timeout = 1
    post(s, 'user', 'leader', 'hello')
  })
  const channel = connectLeader(
    r.dir,
    r.cwd,
    () => {},
    () => {},
  )
  t.after(() => channel.detach())
  const paused = await until(r.state, 'a timed-out turn', (s) => managedLeader(s).attempts[0]?.state === 'timed_out')
  assert.ok(resting(paused) > 0)
  fs.unlinkSync(path.join(r.tmp, 'hang'))
  const done = await until(r.state, 'a resumed live turn', (s) => managedLeader(s).attempts[1]?.state === 'passed')
  assert.equal(managedLeader(done).attempts[1].requested, sid)
  assert.equal(managedLeader(done).attempts[1].evidence, 'confirmed')
})

test('a person can stop a leader that waits out an outage', (t) => {
  const r = managed(t)
  const last = { id: 'cut', session: sid, evidence: 'observed' as const, state: 'failed' as const, startedAt: at() }
  lead(r, [{ ...last, failure: 'unavailable' }])
  r.change((s) => {
    const notBefore = new Date(Date.now() + 60000).toISOString()
    post(s, 'user', 'leader', 'continue', 'cut', 'resume', { notBefore })
  })
  const s = r.state()
  assert.deepEqual([waiting(s).length, waiting(s, Infinity).length], [0, 1])
  // The two answers share one moment, so an event that falls due between them is never missed.
  const due = Date.parse(s.mail[0].notBefore!)
  assert.deepEqual([waiting(s, due - 1).length, resting(s, due - 1)], [0, 1])
  assert.deepEqual([waiting(s, due).length, resting(s, due)], [1, 0])
  assert.throws(() => control(r.dir, 'leader', { attempt: 'earlier' }, 'stop'), /Attempt changed/)
  assert.ok(resting(r.state()) > 0)
  assert.match(String(control(r.dir, 'leader', { attempt: 'cut' }, 'stop')), /stopped before its next turn/)
  const leader = managedLeader(r.state())
  assert.deepEqual([leader.state, leader.userStopped, resting(r.state())], ['blocked', true, 0])
  assert.deepEqual(waiting(r.state(), Infinity), [])
})

test('a leader that ignores a waiting worker is told once more', (t) => {
  const r = managed(t)
  lead(r)
  const turn = (fill: (s: Run) => void) => {
    const s = structuredClone(r.state())
    fill(s)
    const take = (id: string) => {
      const attempt: Attempt = { id, state: 'running', startedAt: at() }
      managedLeader(s).attempts.push(attempt)
      managedLeader(s).state = 'running'
      reserve(waiting(s), id)
      finishLeaderTurn(s, { ...attempt, state: 'passed' })
      return waiting(s).map((m) => m.kind)
    }
    return [take('one'), take('two')]
  }
  const question = (s: Run) => void post(s, 'api', 'leader', 'A or B?', 'w1', 'question')
  assert.deepEqual(
    turn((s) => {
      work(s, process.pid)
      question(s)
    }),
    [['question'], []],
  )
  assert.deepEqual(
    turn((s) => {
      work(s, deadPid())
      noteStalled(s)
    }),
    [['stalled'], []],
  )
  // Nobody waits for this answer any more.
  assert.deepEqual(turn(question), [[], []])
})

test('an answer that comes after its question timed out still reaches the worker', (t) => {
  const r = managed(t)
  lead(r, [{ id: 'l1', owner: process.pid, state: 'running', startedAt: at() }])
  r.change((s) => {
    managedLeader(s).state = 'running'
    work(s, process.pid)
  })
  const as = <T>(role: string, turn: string, fn: () => T) => callers.run({ role, turn }, fn)
  const question = as('api', 'w1', () => send(r.dir, 'leader', 'A or B?', { asking: true }))
  as('leader', 'l1', () => reply(r.dir, question.id, 'B'))
  assert.match(owedMail(r.state(), 'api', 'w1')!, /never read/)
  assert.deepEqual(
    as('api', 'w1', () => inbox(r.dir, { take: true })).map((m) => m.body),
    ['B'],
  )
  assert.equal(owedMail(r.state(), 'api', 'w1'), undefined)
})

test('half an emoji in a keyed message leaves the Run readable', (t) => {
  const r = managed(t)
  lead(r)
  const half = 'hi \ud83d'
  send(r.dir, 'leader', half, { key: 'k1' })
  assert.equal(r.state().mail[0].body, 'hi \ufffd')
  assert.equal(send(r.dir, 'leader', half, { key: 'k1' }).duplicate, true)
})

test('running checks and untaken events keep a Run out of the archive', (t) => {
  const r = managed(t)
  const checking = { id: 'c', owner: process.pid, startedAt: at(), commit: r.base, checks: [] }
  r.change((s) => void Object.assign(s.tasks[0], { state: 'passed', checking }))
  assert.match(r.fail('storage', 'archive', 'demo').message, /Finish workers/)
  r.change((s) => void delete s.tasks[0].checking)
  lead(r)
  r.change((s) => void post(s, 'api', 'leader', 'news'))
  assert.match(r.fail('storage', 'archive', 'demo').message, /take its events first/)
})

test('a launcher that died before its agent started shows as stale and is reported', (t) => {
  const r = managed(t)
  lead(r)
  r.change((s) => {
    s.tasks[0].state = 'dispatching'
    s.tasks[0].dispatch = { id: randomUUID(), pid: deadPid(), startedAt: at() }
  })
  assert.ok(stalled(r.state().tasks[0]))
  assert.equal(view(r.dir).tasks.find((row) => row.task === 'api')!.stale, true)
  r.change(noteStalled)
  assert.match(r.state().mail[0].body, /launcher exited.*recover api, then dispatch it again/)
  r.call('recover', 'api')
  assert.equal(r.state().tasks[0].state, 'dispatch_failed')
})

test('a worker keeps a legacy checkout parent and leaves an occupied Run ref alone', (t) => {
  const r = managed(t)
  const workspace = path.join(fs.realpathSync(r.cwd) + '-fleet', 'demo')
  r.replaceState({ workspace })
  const branch = 'fleet/' + runId(r.dir) + '/tasks/api'
  r.git(r.cwd, 'branch', branch, r.base)

  const claimed = r.call('claim', 'api')
  assert.equal(path.dirname(claimed.worktree), workspace)
  assert.match(claimed.branch, new RegExp('^' + branch + '-[0-9a-f]{8}$'))
  assert.equal(r.git(claimed.worktree, 'branch', '--show-current'), claimed.branch)
  assert.equal(r.git(r.cwd, 'rev-parse', 'refs/heads/' + branch), r.base)
})

test('a checkout that failed or was never recorded does not block its task', (t) => {
  const r = managed(t)
  r.go()
  const hook = path.join(r.cwd, '.git/hooks/post-checkout')
  fs.mkdirSync(path.dirname(hook), { recursive: true })
  fs.writeFileSync(hook, '#!/bin/sh\necho lfs missing >&2\nexit 2\n', { mode: 0o755 })
  assert.match(r.fail('claim', 'api').message, /Cannot create the worktree.*lfs missing/s)
  assert.equal(r.git(r.cwd, 'branch', '--list', 'fleet/*'), '')
  fs.unlinkSync(hook)
  const before = r.history()
  const run = runId(r.dir)
  const { worktree: abandoned, branch } = r.call('claim', 'api')
  assert.equal(path.basename(path.dirname(abandoned)), run)
  assert.equal(branch, 'fleet/' + run + '/tasks/api')
  // What the database holds when the claiming process dies before its commit.
  r.replaceState(before)
  assert.equal(r.call('dispatch', 'api', '--wait').state, 'passed')
  const retried = r.history().tasks[0]
  assert.notEqual(retried.worktree, abandoned)
  assert.match(retried.branch, new RegExp('^' + branch + '-[0-9a-f]{8}$'))
  assert.ok(fs.existsSync(abandoned))
})

test('finish repeats after an interruption and never touches an unfinished merge', (t) => {
  const tasks = [{ ...task('api', codex), paths: ['api', 'README'] }, task('web', codex)]
  const r = managed(t, { tasks })
  r.go()
  for (const name of ['api', 'web']) r.call('dispatch', name, '--wait')
  const { worktree, attempts } = r.history().tasks[0]
  const run = attempts.at(-1)
  // Interrupt after the ref moves but before the index is refreshed.
  const sealed = r.git(worktree, 'commit-tree', run.tree, '-p', run.head, '-m', 'api')
  r.git(worktree, 'update-ref', 'HEAD', sealed, run.head)
  fs.writeFileSync(path.join(worktree, 'api'), 'only in index')
  r.git(worktree, 'add', 'api')
  fs.writeFileSync(path.join(worktree, 'api'), 'work')
  assert.match(r.fail('finish', 'api').message, /index changed/)
  assert.equal(r.git(worktree, 'show', ':api'), 'only in index')
  r.git(worktree, 'read-tree', 'HEAD^')
  fs.writeFileSync(path.join(r.cwd, 'README'), 'changed meanwhile\n')
  r.commit(r.cwd)
  const api = r.call('finish', 'api')
  assert.deepEqual([api.integrated, /^Merge stopped/.test(api.reason)], [false, true])
  spawnSync('git', ['merge', api.branch], { cwd: r.cwd, env: r.env })
  fs.writeFileSync(path.join(r.cwd, 'README'), 'carefully resolved\n')
  r.git(r.cwd, 'add', 'README')
  assert.match(r.call('finish', 'web').reason, /Another merge is unfinished/)
  assert.equal(fs.readFileSync(path.join(r.cwd, 'README'), 'utf8'), 'carefully resolved\n')
  r.git(r.cwd, 'commit', '-q', '--no-edit')
  assert.equal(r.git(r.cwd, 'rev-list', '--count', '--min-parents=2', 'HEAD'), '1')
})

test('a task out of attempts holds up neither a slot nor independent work', (t) => {
  const r = managed(t, { limit: 1, tasks: [task('api', codex), task('web', codex)] })
  r.change((s) => {
    const failed = (id: string) => ({ id, state: 'failed', startedAt: at() }) as Attempt
    Object.assign(s.tasks[0], { state: 'failed', worktree: r.tmp, attempts: ['a', 'b', 'c'].map(failed) })
  })
  const s = r.state()
  assert.equal(slots(s), 1)
  assert.deepEqual([progress(s).nextAction, progress(s).exhausted], ['dispatch_required', ['api']])
  s.tasks[1].state = 'running'
  assert.equal(progress(s).nextAction, 'running')
  s.tasks[1].state = 'passed'
  assert.equal(progress(s).nextAction, 'inspect_required')
  s.tasks[1].state = 'done'
  assert.equal(progress(s).nextAction, 'integration_required')
  s.tasks[1].gate = 'waiting'
  assert.equal(progress(s).nextAction, 'budget_exhausted')
})

test('a spent allowance is no outage, and neither is a tool that failed', () => {
  for (const [notice, failure] of [
    ['You exceeded your current quota, please check your plan. status 429', 'quota_exhausted'],
    ['Claude usage limit reached. Your limit will reset at 3pm', 'quota_exhausted'],
    ['API Error: 529 Overloaded', 'unavailable'],
    ['MCP server github: connection closed', undefined],
    ['hook exited with code 500', undefined],
  ])
    assert.equal(classifyFailure(notice!), failure, notice)
})

test('a retry must reclaim capacity even with a retained checkout and a user override', async (t) => {
  const r = managed(t, { limit: 1, tasks: [{ ...task('api', codex), paths: ['api', 'README'] }, task('web', codex)] })
  r.call('claim', 'api')
  r.change((s) => Object.assign(s.tasks[0], { state: 'dispatch_failed', dispatchFailures: 3 }))
  r.call('dispatch', 'web')
  await until(() => fs.existsSync(path.join(r.tmp, 'child-web')), 'web starts')
  try {
    for (const flags of [[], ['--wait']])
      assert.match(r.fail('dispatch', 'api', '--once', ...flags).message, /concurrency limit/i)
    assert.equal(slots(r.state()), 0)
    assert.equal(r.state().tasks[0].state, 'dispatch_failed')
  } finally {
    r.go()
  }
  await until(() => r.state().tasks[1].state === 'passed', 'web finished')
  assert.equal(r.call('finish', 'web').integrated, true)
  assert.equal(r.call('dispatch', 'api', '--once', '--wait').state, 'passed')
  assert.equal(r.state().tasks[0].attemptLimit, undefined)
})

test('failed starts and unsuccessful work have separate limits', () => {
  const attempts: Attempt[] = [
    { id: 'one', state: 'failed' },
    { id: 'two', state: 'interrupted' },
  ]
  const task: Run['tasks'][number] = {
    id: 'api',
    type: 'implement',
    goal: 'Implement',
    paths: ['api'],
    contracts: [],
    after: [],
    agent: { tool: 'codex', vendor: 'openai', provider: 'openai' },
    attempts,
    state: 'dispatch_failed',
    dispatchFailures: 1,
  }
  // Already paused under the previous combined limit.
  assert.equal(strikes(task), 3)
  failedDispatch(task, 'legacy retry failed')
  assert.ok(strikes(task) >= 3)
  delete task.dispatchFailures
  failedDispatch(task, 'first start failed')
  failedDispatch(task, 'new launch failed')
  assert.equal(strikes(task), 2)
  failedDispatch(task, 'third start failed')
  assert.equal(strikes(task), 3)
  assert.equal(strikes({ ...task, attempts: [...attempts, { id: 'three', state: 'failed' }], dispatchFailures: 1 }), 3)
})
