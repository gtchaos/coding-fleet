import { generateId } from '../src/store/db/generated-id.ts'
import { workspaceUpgrade } from '../src/runtime/workspaces/preview.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  codexPolicy,
  workersPolicy,
  readManaged,
  testFolder,
  sid,
  openScreen,
  cli,
  typesKeys,
  until,
} from './helpers.ts'
import { attachTarget } from '../src/runtime/orchestration/attach.ts'
import { createTask, projectMembers, taskRoot } from '../src/runtime/orchestration/project.ts'
import { remoteDirectory } from '../src/devices/scope.ts'
import { registry } from '../src/server/devices.ts'
import { conversations } from '../src/store/db/conversations.ts'
import { workspace } from '../src/store/workspace.ts'
import { runId as identity } from '../src/store/db/runs/run-store.ts'
import { callRuntime } from '../src/runtime/rpc/client.ts'
import { remoteCode } from '../src/runtime/orchestration/remote-code.ts'
import { managedLeader, findRunById, selectRuns, read } from '../src/store/store.ts'
import { valid, type Capability } from '../src/shared/protocol/actions.ts'
import { validHostFields } from '../src/server/access.ts'
import type { Fields } from '../src/types.ts'

function project(t: import('node:test').TestContext) {
  const r = testFolder(t)
  for (const name of ['web', 'api', 'other']) {
    const dir = path.join(r.cwd, name)
    fs.mkdirSync(dir)
    r.git(dir, 'init', '-q', '-b', name === 'web' ? 'main' : 'develop')
    fs.writeFileSync(path.join(dir, 'file'), name)
    r.git(dir, 'add', '.')
    r.git(dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', name)
  }
  return r
}
test('one native conversation edits two isolated repositories and keeps its launch receipt', async (t) => {
  const r = project(t)
  fs.writeFileSync(r.cwd + '/web/file', 'original draft')
  r.stub(
    'codex',
    `const fs=require('node:fs')
 if(!process.env.FLEET_ROLE)process.exit(0)
 const status=require('node:child_process').execFileSync(process.execPath,[${JSON.stringify(cli)},'status','--json'])
 if(JSON.parse(status).project.root!==process.cwd())process.exit(8)
 for(const name of ['web','api'])fs.appendFileSync(name+'/file',' updated')
 console.log(JSON.stringify({type:'thread.started',thread_id:'${sid}'}))
 console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'Both changed'}}))
 console.log(JSON.stringify({type:'turn.completed'}))`,
  )
  const args = ['run', 'change both', '--agent', 'codex', '-f', 'two', '--key', 'multi-test', '--members']
  const run = r.call(...args, 'web,api')
  assert.equal(run.answer, 'Both changed', JSON.stringify(run))
  const { project: p } = r.call('status', '-f', 'two')
  const ws = workspace(r.cwd)
  const dir = selectRuns(ws).runDir('two')
  const saved = read(dir)
  const report = (await workspaceUpgrade()).roots[0]
  assert.equal(report.root, ws.root)
  assert.equal(report.status, 'ready')
  assert.equal(report.branches, 2)
  assert.equal(report.checkouts, 2)
  assert.equal(saved.root, p.root)
  for (const dir of [p.root, path.join(p.root, 'web')]) {
    const chat = conversations(workspace(dir), 'owner')
    assert.throws(() => chat.send({ request: 'nested', body: 'independent' }), /reserved by a Run/)
  }
  assert.equal(path.basename(p.root), identity(dir))
  assert.equal(p.branch, 'fleet/' + identity(dir) + '/project')
  assert.equal(saved.project?.parent, fs.realpathSync(r.cwd))
  const priorPath = process.env.PATH
  try {
    process.env.PATH = r.env.PATH
    assert.equal(attachTarget(saved, 'leader').cwd, p.root)
  } finally {
    process.env.PATH = priorPath
  }
  assert.deepEqual(p.members, ['web', 'api'])
  assert.equal(fs.readFileSync(r.cwd + '/web/file', 'utf8'), 'original draft')
  assert.equal(fs.readFileSync(r.cwd + '/api/file', 'utf8'), 'api')
  assert.equal(fs.existsSync(p.root + '/other'), false)
  for (const name of p.members) {
    assert.equal(r.git(p.root + '/' + name, 'branch', '--show-current'), p.branch)
    assert.equal(fs.readFileSync(p.root + '/' + name + '/file', 'utf8'), name + ' updated')
  }
  assert.match(r.call('diff', 'web', '-f', 'two'), /web updated/)
  assert.doesNotMatch(r.call('diff', 'api', '-f', 'two'), /web updated/)
  assert.equal(r.call(...args, 'web,api').duplicate, true)
  assert.match(r.fail(...args, 'web').message, /different request/)
  assert.equal(r.fail('gate', '-f', 'two').status, 'error')
  assert.equal(fs.readdirSync(r.tmp + '/fleet-worktrees').length, 1)

  const origin = 'https://example.test'
  fs.mkdirSync(remoteDirectory(), { recursive: true, mode: 0o700 })
  const devices = registry(ws, origin)
  const device = devices.identify((await devices.exchange(devices.invite(['chat', 'create'], workersPolicy())))!)
  assert.ok(device)
  const runId = identity(dir)
  fs.renameSync(p.root, p.root + '-moved')
  const input = { runId, name: 'leader', requestId: randomUUID(), message: 'Continue', expected: 'original' }
  await callRuntime({ method: 'remote.chat', workspace: ws, runId, wakeEnv: r.env, args: { input, device, origin } })
  const blocked = await until(
    () => read(dir),
    'missing task blocks the queued turn',
    (s) => managedLeader(s).state === 'blocked',
    15000,
  )
  assert.match(managedLeader(blocked).error ?? '', /worktrees changed/)
  assert.equal(managedLeader(blocked).attempts.length, 1)
  assert.ok(blocked.mail.some((m) => m.status === 'queued' && m.body === 'Continue'))
  fs.renameSync(p.root + '-moved', p.root)
  assert.equal(r.call('resume', 'leader', '-f', 'two').state, 'idle')
  assert.equal(readManaged(dir).leader.attempts.length, 2)
  assert.equal(fs.readFileSync(r.cwd + '/api/file', 'utf8'), 'api')
})
test('task creation rejects invalid members and cleans up a partial checkout without discarding edits', async (t) => {
  const r = project(t)
  fs.symlinkSync(r.cwd + '/web', r.cwd + '/linked')
  assert.deepEqual(projectMembers(r.cwd), ['api', 'other', 'web'])
  for (const invalid of ['linked', '../api', 'web,web', 'web,unknown', '/api', 'web,'])
    await assert.rejects(createTask(r.cwd, invalid, generateId('run'), () => {}))
  await assert.rejects(
    createTask(r.cwd, 'web', generateId('run'), () => {
      throw Error('No project access')
    }),
    /No project access/,
  )
  assert.equal(fs.existsSync(r.tmp + '/fleet-worktrees'), false)
  for (const dirty of [false, true]) {
    let count = 0
    await assert.rejects(
      createTask(r.cwd, 'web,api', generateId('run'), () => {
        if (++count === 4) {
          const home = r.tmp + '/fleet-worktrees'
          const member = path.join(home, fs.readdirSync(home)[0], 'web')
          const chat = conversations(workspace(member), 'owner')
          assert.throws(() => chat.send({ request: 'pending', body: 'independent' }), /reserved by a Run/)
          if (dirty) fs.writeFileSync(path.join(member, 'file'), 'save me')
          throw Error('Revoked')
        }
      }),
      /Revoked/,
    )
    assert.equal(fs.readdirSync(r.tmp + '/fleet-worktrees').length, Number(dirty))
    assert.equal(!!r.git(r.cwd + '/web', 'branch', '--list', 'fleet/*'), dirty)
  }
})
test('phone creation and per-repo review bind the project, device, selected members and revision', async (t) => {
  const r = project(t)
  const ws = workspace(r.cwd)
  fs.mkdirSync(remoteDirectory(), { recursive: true, mode: 0o700 })
  const origin = 'https://example.test'
  const devices = registry(ws, origin)
  const grant = async (...allow: Capability[]) =>
    devices.identify(
      (await devices.exchange(devices.invite(allow, allow.includes('create') ? workersPolicy() : undefined)))!,
    )!
  const device = await grant('projects', 'chat', 'create', 'code', 'publish')
  r.stub(
    'codex',
    "console.log(JSON.stringify({type:'thread.started',thread_id:'" +
      sid +
      "'}));console.log(JSON.stringify({type:'turn.completed'}))",
  )
  const input = { agent: 'codex', message: 'Update both', requestId: randomUUID(), members: 'api,web' }
  assert.ok(valid('create', input))
  assert.equal(valid('create', { ...input, path: '/' }), false)
  const start = async (id: string, request = input) =>
    (
      await callRuntime({
        method: 'remote.create',
        workspace: ws,
        wakeEnv: r.env,
        args: { input: request, device: id, origin },
      })
    ).value as Fields
  await assert.rejects(start(await grant('chat', 'create')), /revoked/)
  const first = await start(device)
  assert.equal((await start(device)).runId, first.runId)
  await assert.rejects(start(device, { ...input, members: 'other' }), /different request/)
  const runId = first.runId
  const s = read(findRunById(selectRuns(ws), runId)!)
  const root = taskRoot(s)
  fs.writeFileSync(root + '/web/file', 'frontend change')
  fs.writeFileSync(root + '/api/new', 'untracked')
  const summary = { kind: 'summary', runId, head: '', path: '' }
  const view = (a: Fields, id = device, action = 'repository') =>
    remoteCode({ origin, device: id, ws, input: { ...summary, ...a }, action }) as Fields
  assert.ok(validHostFields('repository', { ...summary, member: 'web' }))
  assert.deepEqual(view({}).members, ['api', 'web'])
  assert.throws(() => view({ member: 'other' }))
  const codeOnly = await grant('code')
  assert.throws(() => view({ member: 'api' }, codeOnly))
  assert.throws(() => view({ member: 'api' }, device, 'merge'))
  const web = view({ member: 'web' })
  r.git(r.cwd + '/web', 'remote', 'add', 'origin', 'https://github.com/example/shop-web.git')
  const row = {
    number: 17,
    headRefOid: web.head,
    baseRefName: 'main',
    headRefName: s.project!.branch,
    isCrossRepository: false,
    state: 'OPEN',
    statusCheckRollup: [{ conclusion: 'SUCCESS' }],
  }
  const oldPath = process.env.PATH
  try {
    process.env.PATH = r.env.PATH
    r.stub('gh', 'console.log(' + JSON.stringify(JSON.stringify([row])) + ')')
    const verified = view({ member: 'web' })
    assert.equal(verified.target.repo, 'example/shop-web')
    assert.equal(verified.pr.number, 17)
    assert.equal(view({ member: 'api' }).pr, undefined)
    r.stub('gh', 'console.log(' + JSON.stringify(JSON.stringify([{ ...row, headRefOid: 'a'.repeat(40) }])) + ')')
    assert.equal(view({ member: 'web' }).pr, undefined)
  } finally {
    process.env.PATH = oldPath
  }
  assert.match(web.diff, /frontend change/)
  assert.deepEqual(view({ member: 'api' }).untracked, ['new'])
  assert.throws(() => view({ kind: 'file', member: 'api', path: 'file', head: web.head }))
  assert.equal(view({ kind: 'file', member: 'web', path: 'file', head: web.head }).body, 'web')
  fs.renameSync(root + '/api', root + '/moved')
  fs.symlinkSync(r.cwd + '/api', root + '/api')
  assert.throws(() => taskRoot(s))
  assert.throws(() => view({ member: 'api' }))
  assert.match(view({ member: 'web' }).diff, /frontend change/)
  assert.match(r.call('diff', 'web', '-f', s.name), /frontend change/)
  assert.equal(r.fail('diff', 'api', '-f', s.name).status, 'error')
})
test('select repositories from a fresh chat and open the task folder in a local shell', {
  skip: !typesKeys,
}, async (t) => {
  const r = project(t)
  r.stub(
    'codex',
    String.raw`
    const send=m=>console.log(JSON.stringify(m))
    const fs=require('node:fs')
    if(process.argv[2]!=='app-server')process.exit(2)
    require('readline').createInterface({input:process.stdin}).on('line',line=>{
      const {method,params,id}=JSON.parse(line)
      if(method==='initialize')return send({id,result:{}})
      if(method==='thread/start'){
        if(params.cwd!==process.cwd() || !fs.existsSync('api/file') || !fs.existsSync('web/file'))process.exit(3)
        return send({id,result:{${codexPolicy('params')},thread:{id:'${sid}'}}})
      }
      if(method==='turn/start'){
        fs.appendFileSync('calls','turn')
        send({id,result:{turn:{id:'first',status:'inProgress'}}})
        send({method:'turn/started',params:{threadId:'${sid}',turn:{id:'first',status:'inProgress'}}})
        send({method:'item/agentMessage/delta',params:{turnId:'first',delta:'Both done'}})
        send({method:'turn/completed',params:{turn:{id:'first',status:'completed'}}})
      }
    })`,
  )
  const screen = openScreen('node "' + cli + '" --agent codex --permissions ask', 120, 28, {
    cwd: r.cwd,
    env: { ...r.env, TERM: 'xterm', NO_COLOR: '1' },
  })
  t.after(() => screen.child.kill())
  await screen.see('Ask Fleet anything')
  screen.type('/project\r')
  await screen.see('Repositories for this task')
  screen.type('\r')
  await screen.see('✓ api')
  screen.type('\x1b[B\x1b[B\r')
  await screen.see('✓ web')
  screen.type('\x1b[B\r')
  await screen.see('api,web')
  assert.equal(fs.existsSync(r.tmp + '/fleet-worktrees'), false)
  screen.type('!echo wrong > web/file\r')
  await screen.see('Send the first message to create task worktrees')
  screen.type('\x15')
  assert.equal(fs.readFileSync(r.cwd + '/web/file', 'utf8'), 'web')
  screen.type('Update both\r')
  await screen.see('Both done', 25000)
  const scope = selectRuns(workspace(r.cwd))
  const dir = scope.runDir(scope.list[0])
  const task = read(dir)
  screen.type('!echo from-task > web/file && echo checked=$(git -C api branch --show-current)\r')
  await screen.see('checked=' + task.project!.branch)
  screen.type('/diff web\r')
  await screen.see('+from-task')
  screen.type('\x1b')
  await screen.see('Both done')
  r.git(task.root + '/web', 'switch', '-q', '--detach')
  screen.type('One more change\r')
  await until(() => readManaged(dir).leader.state === 'blocked', 'reject changed task worktree', Boolean, 15000)
  assert.equal(fs.readFileSync(task.root + '/calls', 'utf8'), 'turn')
  assert.ok(read(dir).mail.some((m) => m.status === 'queued' && m.to === 'leader'))
  screen.type('/quit\r')
  assert.equal(await screen.exited, 0)
})
test('disconnect during a local project checkout cancels before saving or waking the Run', async (t) => {
  const r = project(t)
  const ws = workspace(r.cwd)
  const web = r.cwd + '/web'
  fs.writeFileSync(web + '/.git/info/attributes', 'file filter=slow\n')
  r.git(web, 'config', 'filter.slow.smudge', 'touch "$HOME/in-filter" && sleep 1 && cat')
  const controller = new AbortController()
  const args = {
    agent: { tool: 'codex', vendor: 'openai', provider: 'openai' },
    permissions: 'ask',
    members: 'web',
    message: 'Only once',
  } as const
  const request = callRuntime({ method: 'create', workspace: ws, args, wakeEnv: r.env }, undefined, controller.signal)
  await until(() => fs.existsSync(r.tmp + '/in-filter'), 'checkout filter')
  controller.abort()
  await assert.rejects(request, /disconnected/)
  await until(() => fs.readdirSync(r.tmp + '/fleet-worktrees').length === 0, 'checkout rollback', Boolean, 15000)
  assert.deepEqual(selectRuns(ws, undefined, true).list, [])
  assert.equal(r.git(web, 'branch', '--list', 'fleet/*'), '')
})

test('project creation stops if the parent becomes a repository during checkout', async (t) => {
  const r = project(t)
  let calls = 0
  await assert.rejects(
    createTask(r.cwd, 'web', generateId('run'), () => {
      if (++calls === 3) r.git(r.cwd, 'init', '-q')
    }),
    /Project folder changed/,
  )
  assert.equal(r.git(r.cwd + '/web', 'branch', '--list', 'fleet/*'), '')
  assert.deepEqual(fs.readdirSync(r.tmp + '/fleet-worktrees'), [])
})

test('a failed second checkout leaves no branch and never redirects writes to the original repository', async (t) => {
  const r = project(t)
  const api = path.join(r.cwd, 'api')
  fs.writeFileSync(api + '/.git/info/attributes', 'file filter=required\n')
  r.git(api, 'config', 'filter.required.smudge', 'false')
  r.git(api, 'config', 'filter.required.required', 'true')
  await assert.rejects(createTask(r.cwd, 'web,api', generateId('run'), () => {}))
  for (const member of ['web', 'api']) assert.equal(r.git(r.cwd + '/' + member, 'branch', '--list', 'fleet/*'), '')
  let step = 0
  await assert.rejects(
    createTask(r.cwd, 'web', generateId('run'), () => {
      if (++step !== 3) return
      const home = r.tmp + '/fleet-worktrees'
      const dir = home + '/' + fs.readdirSync(home).find((p) => fs.existsSync(home + '/' + p + '/web')) + '/web'
      fs.renameSync(dir, dir + '-moved')
      fs.symlinkSync(r.cwd + '/web', dir)
    }),
    /changed/,
  )
  assert.equal(r.git(r.cwd + '/web', 'branch', '--show-current'), 'main')
})
