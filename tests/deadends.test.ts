import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { repo, task, cli, sid, until } from './helpers.ts'

// Mirrors Claude Code stream-json: an init event at startup, one result at the end.
const claude = (hang: string, init = true) =>
  [
    "const fs=require('fs'),a=process.argv",
    "const fresh=a.indexOf('--session-id'), sid=a[(fresh>0?fresh:a.indexOf('--resume'))+1]",
    "if(!a.includes('stream-json')||!a.includes('--verbose'))process.exit(9)",
    "fs.appendFileSync(process.env.HOME+'/calls',(fresh>0?'new ':'resume ')+sid+'\\n')",
    init ? "console.log(JSON.stringify({type:'system',subtype:'init',session_id:sid}))" : '',
    'if(' + hang + '){setTimeout(()=>{},20000)}',
    "else console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,session_id:sid,result:'ok',usage:{input_tokens:1,output_tokens:1}}))",
  ].join('\n')
const calls = (home: string) => fs.readFileSync(path.join(home, 'calls'), 'utf8').trim().split('\n')

test('a timed-out Claude worker keeps its observed session and resumes it', (t) => {
  const r = repo(t)
  r.stub(
    'claude',
    "if(process.argv.includes('--session-id'))require('fs').writeFileSync('api','draft')\n" +
      "else require('fs').writeFileSync('api','done')\n" +
      claude('fresh>0'),
  )
  r.init({ tasks: [task('api', { tool: 'claude' })], reviewer: { tool: 'native', provider: 'anthropic' } })
  r.call('claim', 'api')
  const first = r.fail('dispatch', 'api', '--wait', '--timeout', '3')
  assert.equal(first.state, 'timed_out')
  assert.equal(first.evidence, 'observed')
  assert.equal(r.call('status', 'api').tasks[0].resumable, true)
  const second = r.call('resume', 'api')
  assert.equal(second.state, 'passed')
  assert.equal(second.session, first.session)
  assert.deepEqual(calls(r.tmp), ['new ' + first.session, 'resume ' + first.session])
})

test('a timed-out leader continues the same session, and one that failed waits for a person', async (t) => {
  const r = repo(t)
  r.stub('claude', claude('fresh>0'))
  assert.equal(r.call('run', 'Plan it', '--agent', 'claude', '--timeout', '3', '-f', 'demo').lastTurn, 'passed')
  const [cut, next] = r.history().leader.attempts
  assert.deepEqual([cut.state, next.state], ['timed_out', 'passed'])
  assert.match(cut.error, /timed out/)
  r.stub('claude', claude('false').replace('is_error:false', 'is_error:true'))
  r.call('send', 'leader', '--message', 'go on')
  await until(r.history, 'the turn to fail', (s) => s.leader.state === 'blocked')
  assert.match(
    r.fail('handoff', 'leader', '--agent', 'claude', '--summary', 'again', '--reason', 'test').message,
    /Resume the existing session/,
  )
  r.stub('claude', claude('false'))
  const second = r.call('resume', 'leader')
  assert.equal(second.lastTurn, 'passed')
  const [started, resumed] = calls(r.tmp)
  assert.equal(resumed, started.replace('new', 'resume'))
})

test('a leader without a confirmed session can restart on the same vendor', (t) => {
  const r = repo(t)
  r.stub('claude', claude("!fs.readFileSync(process.env.HOME+'/calls','utf8').includes('\\n',sid.length+5)", false))
  assert.equal(r.fail('run', 'Plan it', '--agent', 'claude', '--timeout', '3').lastTurn, 'timed_out')
  assert.match(r.fail('resume', 'leader').message, /No matching interrupted leader session/)
  r.stub('claude', claude('false'))
  const next = r.call(
    'handoff',
    'leader',
    '--agent',
    'claude',
    '--summary',
    'again',
    '--reason',
    'session never confirmed',
  )
  assert.equal(next.lastTurn, 'passed')
  assert.equal(calls(r.tmp).filter((line) => line.startsWith('new ')).length, 2)
})

test('a write lock left by a dead process is reclaimed', (t) => {
  const r = repo(t)
  r.init()
  const lock = path.join(r.cwd, '.git', 'fleet-node', 'demo', 'writing')
  fs.mkdirSync(lock)
  fs.writeFileSync(path.join(lock, spawnSync(process.execPath, ['-e', '']).pid + '.dead'), '')
  const started = Date.now()
  assert.equal(r.call('claim', 'api').state, 'claimed')
  assert.ok(Date.now() - started < 8000)
})

test('a run recorded before this boot is recoverable although its PID is in use', async (t) => {
  const r = repo(t)
  r.stub(
    'codex',
    "console.log(JSON.stringify({type:'thread.started',thread_id:'12345678-1234-1234-1234-123456789abc'}))\n" +
      "require('fs').writeFileSync('api','draft');const parent=process.ppid;" +
      'const timer=setInterval(()=>{if(process.ppid!==parent)clearInterval(timer)},100);setTimeout(()=>process.exit(1),60000).unref()',
  )
  r.init({ tasks: [task('api', { tool: 'codex' })] })
  const { worktree } = r.call('claim', 'api')
  const proc = spawn(process.execPath, [cli, 'dispatch', 'api', '--wait'], { cwd: r.cwd, env: r.env, stdio: 'ignore' })
  t.after(() => proc.kill('SIGKILL'))
  await until(() => fs.existsSync(path.join(worktree, 'api')), 'the worker to write its file')
  assert.match(r.fail('recover', 'api').message, /Confirm the controller/)
  assert.equal(r.call('status', 'api').tasks[0].state, 'running')
  const s = r.history()
  s.tasks[0].attempts[0].startedAt = '2000-01-01T00:00:00.000Z'
  r.replaceState(s)
  const row = r.call('status', 'api').tasks[0]
  assert.equal(row.state, 'stale')
  assert.match(row.error, /fleet recover api/)
  const stopped = r.call('stop', 'api')
  assert.equal(stopped.state, 'interrupted')
  assert.match(stopped.next, /fleet resume api/)
  assert.equal(r.call('history').tasks[0].userStopped, true)
  assert.match(r.fail('recover', 'api').message, /No running CLI/)
})

test('an agent whose controller was killed keeps its time limit and can still be stopped', async (t) => {
  const r = repo(t)
  r.stub(
    'codex',
    "console.log(JSON.stringify({type:'thread.started',thread_id:'" +
      sid +
      "'}));require('fs').writeFileSync(process.env.FLEET_ROLE,'draft');setTimeout(()=>{},120000)",
  )
  r.init({ tasks: [task('api', { tool: 'codex' }), task('web', { tool: 'codex' })] })
  const running = (pid: number) => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }
  // Start an attempt, then kill its controller the way an out-of-memory kill would. Nothing gets to clean up.
  async function orphan(name: string, timeout: string) {
    const { worktree } = r.call('claim', name)
    const proc = spawn(process.execPath, [cli, 'dispatch', name, '--wait', '--timeout', timeout], {
      cwd: r.cwd,
      env: r.env,
      stdio: 'ignore',
    })
    t.after(() => proc.kill('SIGKILL'))
    await until(() => fs.existsSync(path.join(worktree, name)), 'the worker to start')
    const run = await until(
      () => r.call('history').tasks.find((x: { id: string }) => x.id === name).attempts[0],
      'the worker PID',
      (x) => x.pid && x.guard,
    )
    t.after(() => {
      try {
        process.kill(-run.pid, 'SIGKILL')
      } catch {
        /* The guard ended it. */
      }
    })
    proc.kill('SIGKILL')
    await until(() => !running(proc.pid!), 'the controller to die')
    assert.ok(running(run.pid), 'the agent outlives its controller')
    assert.equal(r.call('status', name).tasks[0].state, 'running')
    return run
  }
  // The time limit still holds, and what is left is the ordinary recovery of an attempt that ended unreported.
  const limited = await orphan('api', '4')
  await until(() => !running(limited.pid), 'the time limit to end the agent')
  assert.equal(r.call('status', 'api').tasks[0].state, 'stale')
  assert.equal(r.call('recover', 'api').state, 'interrupted')
  // A stop reaches the agent, and a second one settles the attempt as stopped by the user.
  const stopped = await orphan('web', '900')
  assert.equal(r.call('stop', 'web'), 'Stop requested for web')
  await until(() => !running(stopped.pid), 'the stop to end the agent')
  assert.equal(r.call('stop', 'web').state, 'interrupted')
  assert.equal(r.call('history').tasks[1].userStopped, true)
  await until(() => !running(limited.guard) && !running(stopped.guard), 'the guards to exit')
})

test('concurrent writers reclaim a dead lock without overlapping', async (t) => {
  const r = repo(t)
  const lock = path.join(r.tmp, 'writing')
  fs.mkdirSync(lock)
  fs.writeFileSync(path.join(lock, spawnSync(process.execPath, ['-e', '']).pid + '.stale'), '')
  const code = `
    import {locked} from '${new URL('../src/store/store.ts', import.meta.url).href}'
    import fs from 'node:fs'
    for (let i=0;i<5;i++) locked('.',()=>{
      fs.writeFileSync('inside','',{flag:'wx'})
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,5)
      fs.appendFileSync('count','x')
      fs.unlinkSync('inside')
    })`
  await Promise.all(
    Array.from(
      { length: 6 },
      () =>
        new Promise<void>((resolve, reject) => {
          const child = spawn(process.execPath, ['--input-type=module', '-e', code], { cwd: r.tmp, stdio: 'inherit' })
          child.on('error', reject)
          child.on('exit', (status) => (status === 0 ? resolve() : reject(Error('writer failed ' + status))))
        }),
    ),
  )
  assert.equal(fs.readFileSync(path.join(r.tmp, 'count'), 'utf8').length, 30)
  assert.ok(!fs.existsSync(lock))
})

test('a run whose controller died before recording the child PID is recoverable', (t) => {
  const r = repo(t)
  r.stub('codex', "console.log(JSON.stringify({type:'thread.started',thread_id:'" + sid + "'}));process.exit(1)")
  r.init({ tasks: [task('api', { tool: 'codex' })] })
  r.fail('dispatch', 'api', '--wait')
  const s = r.history()
  const dead = spawnSync(process.execPath, ['-e', '']).pid
  Object.assign(s.tasks[0], { state: 'running' })
  Object.assign(s.tasks[0].attempts[0], { state: 'running', owner: dead, startedAt: new Date().toISOString() })
  delete s.tasks[0].attempts[0].pid
  r.replaceState(s)
  assert.equal(r.call('status', 'api').tasks[0].state, 'stale')
  assert.equal(r.call('recover', 'api').state, 'interrupted')
})

test('a lock marker from before this boot is reclaimed although its PID is in use', (t) => {
  const r = repo(t)
  r.init()
  const lock = path.join(r.cwd, '.git', 'fleet-node', 'demo', 'writing'),
    marker = path.join(lock, '1.old-boot')
  fs.mkdirSync(lock)
  fs.writeFileSync(marker, '')
  fs.utimesSync(marker, new Date('2000-01-01'), new Date('2000-01-01'))
  const started = Date.now()
  r.call('claim', 'api')
  assert.ok(Date.now() - started < 5000)
})

test('a first run that cannot start says what to do', (t) => {
  const r = repo(t)
  const run = (cwd: string, ...args: string[]) =>
    JSON.parse(spawnSync(process.execPath, [cli, ...args, '--json'], { cwd, env: r.env, encoding: 'utf8' }).stdout)
  // No agent is installed in this test's PATH.
  assert.match(r.fail('run', 'fix the login bug').message, /No coding agent found\. Install .* fleet doctor/)
  // A sentence is not run by itself, and the message says how to start work.
  for (const typed of ['修复登录', 'fix the login bug', 'stauts'])
    assert.match(r.fail(typed).message, /Unknown command\. Use fleet --help, or fleet run "GOAL" to start work\./)
  const plain = path.join(r.tmp, 'plain'),
    empty = path.join(r.tmp, 'empty')
  for (const dir of [plain, empty]) fs.mkdirSync(dir)
  assert.deepEqual(run(plain, 'list'), [])
  assert.match(run(plain, 'status').message, /No runs here/)
  r.git(empty, 'init', '-q')
  r.stub('codex', 'process.exit(0)')
  assert.equal(run(empty, 'doctor').mode, 'unborn')
  assert.match(run(empty, 'audit').message, /^This repository has no commits yet\. Make a first commit/)
  // Any other failure is still reported in Git's own words.
  assert.match(r.fail('verify', '--base', 'no-such-ref', '--head', 'HEAD').message, /no-such-ref|revision|fatal/)
})
