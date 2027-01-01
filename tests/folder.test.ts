import test from 'node:test'
import { conversations } from '../src/store/db/conversations.ts'
import { workspace } from '../src/store/workspace.ts'
import { query } from '../src/store/db/orchestration-connection.ts'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { cli, openScreen, testFolder, sid, task, native, typesKeys } from './helpers.ts'

function folders(t: import('node:test').TestContext) {
  const r = testFolder(t)
  const cwd = path.join(r.tmp, 'ordinary folder')
  fs.mkdirSync(cwd)
  const env: NodeJS.ProcessEnv & { PATH: string } = { ...r.env, PATH: r.bin }
  function invoke(success: boolean, ...args: string[]) {
    const result = spawnSync(process.execPath, [cli, ...args, '--json'], { cwd, env, encoding: 'utf8', timeout: 20000 })
    assert.equal(result.status, success ? 0 : 2, args.join(' ') + result.stderr + result.stdout)
    return JSON.parse(result.stdout)
  }
  return {
    ...r,
    cwd,
    env,
    call: (...args: string[]) => invoke(true, ...args),
    fail: (...args: string[]) => invoke(false, ...args).message,
  }
}

test('doctor reports folder capabilities without Git, exposing neither credentials nor raw errors', (t) => {
  const r = folders(t)
  r.stub(
    'codex',
    `
    if(process.argv.slice(2).join(' ')==='login status') console.error('Not logged in')
    else console.error('hidden diagnostic')
    process.exit(1)
  `,
  )
  r.stub(
    'claude',
    `
    if(process.argv.slice(2).join(' ')!=='auth status --json') process.exit(1)
    console.log(JSON.stringify({loggedIn:true,email:'hidden@example.test'}))
  `,
  )
  const d = r.call('doctor')
  assert.equal(d.mode, 'folder')
  assert.match(d.git, /Git unavailable/)
  assert.equal(d.local, 'ok')
  assert.ok(d.pty === 'ok' || d.pty.includes('Embedded terminal unavailable'))
  assert.equal(d.agents.find((a: { tool: string }) => a.tool === 'claude').authorization, 'Signed in')
  assert.equal(d.agents.find((a: { tool: string }) => a.tool === 'codex').next, '/login codex')
  assert.doesNotMatch(JSON.stringify(d), /hidden/)
  assert.deepEqual(fs.readdirSync(r.cwd), [])
})

test('doctor survives an unavailable Git launcher and a broken native PTY module', (t) => {
  const r = folders(t)
  r.stub('git', "console.error('developer tools unavailable');process.exit(1)")
  r.stub('claude', 'process.exit(1)')
  fs.writeFileSync(
    path.join(r.cwd, 'fail-pty.cjs'),
    `
    const Module=require('node:module'),load=Module._load
    Module._load=function(name,...args){
      if (name==='@lydell/node-pty') throw Error('private native loader error')
      return load.call(this,name,...args)
    }
  `,
  )
  r.env.NODE_OPTIONS = '--require=./fail-pty.cjs'
  const d = r.call('doctor')
  assert.equal(d.mode, 'folder')
  assert.match(d.git, /Git unavailable/)
  assert.match(d.pty, /Reinstall Fleet/)
  assert.doesNotMatch(JSON.stringify(d), /private native/)
  assert.deepEqual(r.call('list'), [])
})

test('a blank terminal and native CLI work with no Git or Run', { skip: !typesKeys, timeout: 25000 }, async (t) => {
  const r = folders(t)
  const start = () =>
    openScreen('PATH="$HOME/bin" node "' + cli + '"', 110, 24, {
      cwd: r.cwd,
      env: { ...r.env, PATH: r.bin + ':/usr/bin:/bin', TERM: 'xterm' },
    })
  const first = start()
  t.after(() => first.child.kill())
  assert.match(await first.see('Folder mode'), /No coding agent found/)
  first.type('/doctor\r')
  await first.see('Install and sign in')
  first.type('\x1b')
  await first.see('Ask Fleet anything')
  first.type('\x04')
  assert.equal(await first.exited, 0)
  r.stub(
    'codex',
    `
    if (!process.stdin.isTTY || process.argv.length!==2) process.exit(1)
    console.log("Standalone terminal active")
    process.stdin.setRawMode(true)
    process.stdin.on('data',()=>process.exit(0))
  `,
  )
  const s = start()
  t.after(() => s.child.kill())
  await s.see('Ask Fleet anything')
  s.type('@codex\r')
  await s.see('Standalone terminal active')
  s.type('\x04')
  await s.see('Ask Fleet anything')
  s.type('\x04')
  assert.equal(await s.exited, 0)
  assert.deepEqual(r.call('list'), [])
  assert.deepEqual(fs.readdirSync(r.cwd), [])
})

test('folder chat survives a restart, stays private to its real path and remains readable after git init', async (t) => {
  const r = folders(t)
  r.stub(
    'codex',
    `
    if(!process.argv.includes('--skip-git-repo-check') || !process.argv.at(-1).includes('Folder mode')) process.exit(9)
    console.log(JSON.stringify({type:'thread.started',thread_id:'${sid}'}))
    console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'offline answer'}}))
    console.log(JSON.stringify({type:'turn.completed'}))
  `,
  )
  const run = r.call('run', 'hello', '--agent', 'codex', '-f', 'demo', '--key', 'first')
  assert.equal(run.answer, 'offline answer')
  assert.equal(r.call('run', 'hello', '--agent', 'codex', '-f', 'demo', '--key', 'first').duplicate, true)
  assert.equal(r.call('status').progress.nextAction, 'idle')
  assert.equal(r.call('history').base, '')
  assert.deepEqual(fs.readdirSync(r.cwd), [])
  assert.match(r.fail('audit'), /Folder mode/)
  assert.match(r.fail('pr', 'create'), /Folder mode/)
  assert.match(r.fail('init', r.file({ name: 'team' })), /Git/)
  const other = path.join(r.tmp, 'another')
  fs.mkdirSync(other)
  assert.deepEqual(r.call('list', '--repo', other), [])
  const alias = path.join(r.tmp, 'alias')
  fs.symlinkSync(r.cwd, alias)
  assert.equal(r.call('list', '--repo', alias)[0].run, 'demo')
  r.env.PATH += ':/usr/bin:/bin'
  r.git(r.cwd, 'init', '-q')
  assert.equal(r.call('doctor').mode, 'unborn')
  assert.equal(r.call('history', '-f', 'demo').leader.attempts[0].session, sid)
  r.git(r.cwd, '-c', 'user.email=t@example.test', '-c', 'user.name=T', 'commit', '-qm', 'first', '--allow-empty')
  assert.equal(r.call('list')[0].run, 'demo')
  assert.equal(r.call('history', '-f', 'demo').base, '')
  if (typesKeys) {
    const screen = openScreen('node "' + cli + '"', 120, 28, { cwd: r.cwd, env: { ...r.env, TERM: 'xterm' } })
    t.after(() => screen.child.kill())
    await screen.see('Ask Fleet anything')
    screen.type('/resume\r')
    assert.match(await screen.see('Open a run'), /hello.*demo.*Folder/)
    screen.type('\r')
    await screen.see('offline answer')
    screen.type('\x04')
    assert.equal(await screen.exited, 0)
    assert.equal(r.call('history', '-f', 'demo').base, '')
  }
})

test('folder TUI resumes the original native conversation across launches without Git', {
  skip: !typesKeys,
  timeout: 45000,
}, async (t) => {
  const r = folders(t)
  r.stub(
    'claude',
    String.raw`
    const resumed=process.argv.includes('--resume')
    const id=process.argv[process.argv.indexOf(resumed?'--resume':'--session-id')+1]
    if(!id) process.exit(9)
    require('readline').createInterface({input:process.stdin}).on('line',line=>{
      const prompt=JSON.stringify(JSON.parse(line).message.content)
      if (prompt.includes('fleet init FILE')) process.exit(10)
      console.log(JSON.stringify({type:'system',subtype:'init',session_id:id}))
      const result=resumed?'Resumed reply':prompt.includes('next question')?'Second answer':'First answer'
      console.log(JSON.stringify({type:'result',session_id:id,is_error:false,result}))
    })
  `,
  )
  const start = (args = '') => {
    const s = openScreen('PATH="$HOME/bin" node "' + cli + '" ' + args, 110, 25, {
      cwd: r.cwd,
      env: { ...r.env, PATH: r.bin + ':/usr/bin:/bin', TERM: 'xterm' },
    })
    t.after(() => s.child.kill())
    return s
  }
  const first = start()
  await first.see('Ask Fleet anything')
  first.type('hello\r')
  await first.see('Agent permissions for new chats')
  first.type('\x1b[B\r')
  await first.see('First answer')
  first.type('next question\r')
  await first.see('Second answer')
  first.type('\x04')
  assert.equal(await first.exited, 0)
  const saved = conversations(workspace(r.cwd), 'owner')
  const session = () => query((db) => db.prepare('SELECT session FROM conversations').get()?.session)
  const original = session()
  assert.ok(original)
  const s = start()
  await s.see('Ask Fleet anything')
  s.type('/resume\r')
  await s.see('Open a conversation')
  s.type('\r')
  await s.see('Second answer')
  s.type('continue\r')
  await s.see('Resumed reply')
  s.type('/new\r')
  await s.see('Your agents. One terminal.')
  s.type('/resume\r')
  await s.see('Open a conversation')
  s.type('\r')
  await s.see('Resumed reply')
  s.type('\x04')
  assert.equal(await s.exited, 0)
  assert.equal(session(), original)
  assert.equal(saved.list().length, 1)
  assert.equal(saved.history(saved.list()[0].conversation)!.filter((item) => item.from === 'agent').length, 3)
  assert.deepEqual(r.call('list'), [])
  assert.deepEqual(fs.readdirSync(r.cwd), [])
})

test('the first commit enables new plans without converting existing chats into governed Runs', (t) => {
  const r = folders(t)
  r.env.PATH += ':/usr/bin:/bin'
  r.git(r.cwd, 'init', '-q', '-b', 'main')
  r.git(r.cwd, 'config', 'user.name', 'Test')
  r.git(r.cwd, 'config', 'user.email', 'test@example.invalid')
  r.stub(
    'claude',
    `console.log(JSON.stringify({type:'result',session_id:process.argv[process.argv.indexOf('--session-id')+1],is_error:false,result:'Hello'}))`,
  )
  assert.equal(r.call('run', 'hi', '-f', 'solo', '--agent', 'claude').answer, 'Hello')
  const chat = r.call('history')
  assert.equal(chat.base, '')
  assert.ok(fs.existsSync(path.join(r.tmp, '.coding-fleet/orchestration.db')))
  for (const args of [
    ['audit'],
    ['gate'],
    ['pr', 'create'],
    ['dispatch', 'api'],
    ['claim', 'api'],
    ['run', 'hello', '--agent', 'claude', '--publish', 'draft'],
  ]) {
    assert.match(r.fail(...args), /Git|commit|Folder mode/, args.join(' '))
  }
  const plan = {
    singleVendorReason: 'offline test',
    base: 'HEAD',
    branch: 'integration',
    tasks: [task()],
    checks: { unit: ['node', '--version'] },
    reviewer: native,
  }
  assert.match(r.fail('init', r.file({ ...plan, name: 'solo' })), /first commit/)
  assert.deepEqual(r.call('history'), chat)
  r.git(r.cwd, 'commit', '--allow-empty', '-qm', 'first')
  assert.match(r.fail('init', r.file({ ...plan, name: 'solo' })), /folder mode/)
  assert.equal(r.git(r.cwd, 'branch', '--list', 'integration'), '')
  r.call('init', r.file({ ...plan, name: 'team' }))
  r.call('claim', 'api', '-f', 'team')
  assert.equal(r.git(r.cwd, 'worktree', 'list', '--porcelain').match(/^worktree /gm)?.length, 2)
  assert.deepEqual(r.call('history', '-f', 'solo'), chat)
})
