import { generateId } from '../src/store/db/generated-id.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { registry } from '../src/server/devices.ts'
import { remoteCode } from '../src/runtime/orchestration/remote-code.ts'
import { post } from '../src/runtime/orchestration/protocol.ts'
import {
  cli,
  openScreen,
  typesKeys,
  testFolder,
  repo,
  pullRequest,
  emptyRun,
  native,
  task,
  workersPolicy,
} from './helpers.ts'
import { update } from '../src/store/settings.ts'
import { workspace } from '../src/store/workspace.ts'
import { save, read } from '../src/store/store.ts'
import { query, transaction, databaseFile } from '../src/store/db/orchestration-connection.ts'
import { runId, storedRun, runDirectory } from '../src/store/db/runs/run-store.ts'
import { selectRuns, lookupLaunch } from '../src/store/store.ts'
import { snapshot, restore } from '../src/store/db/backups.ts'
import { conversations } from '../src/store/db/conversations.ts'
import { workspaceUpgrade } from '../src/runtime/workspaces/preview.ts'
import { terminalDirectory } from '../src/runtime/terminal/endpoint.ts'
import { upgradeLines } from '../src/tui/workspace-upgrade.ts'

test('a symlink replacing the Run home cannot expose another repository', (t) => {
  const r = repo(t)
  r.init()
  const ws = workspace(r.cwd)
  const foreign = path.join(r.tmp, 'foreign')
  fs.mkdirSync(foreign)
  r.git(foreign, 'init', '-q')
  const other = workspace(foreign)
  fs.symlinkSync(ws.home, other.home)
  assert.throws(() => selectRuns(other), /Unsafe Run home/)
  assert.deepEqual(selectRuns(ws).list, ['demo'])
})

test('preview counts work without touching evidence, isolates missing paths and flags replaced locations and unknown Daemons', async (t) => {
  const r = repo(t)
  assert.deepEqual((await workspaceUpgrade()).roots, [])
  assert.equal(fs.existsSync(databaseFile()), false)
  const ws = workspace(r.cwd)

  const chat = conversations(ws, 'owner', {
    route: JSON.stringify(['claude', null, 'anthropic', 'anthropic']),
    storage: 'local',
  })
  workersPolicy()
  const { conversation } = chat.send({
    request: 'start',
    body: 'private message',
    options: { workMode: 'workers', permissions: 'ask' },
  })
  chat.saveAutomation(conversation, 'private rule', 'current')
  update((profile) => {
    profile.workMode = 'self'
  })
  const missing = path.join(r.tmp, 'missing')
  const replaced = path.join(r.tmp, 'replaced')
  for (const dir of [missing, replaced]) {
    fs.mkdirSync(dir)
    conversations(workspace(dir), 'owner').send({ request: dir, body: 'private' })
    fs.renameSync(dir, dir + '-old')
  }
  fs.mkdirSync(replaced)
  fs.mkdirSync(ws.home, { recursive: true })
  save(path.join(ws.home, generateId('run')), emptyRun(ws.root, 'demo'))
  transaction((db) => db.exec("UPDATE runs SET metadata=json_set(metadata,'$.leader.gate','decision')"))
  const terminal = terminalDirectory(false)
  const before = fs.readFileSync(databaseFile())
  const report = await workspaceUpgrade()
  assert.equal(report.daemon, 'absent')
  assert.equal(fs.existsSync(terminal), false)
  assert.deepEqual(
    report.roots.find((row) => row.root === ws.root),
    { root: ws.root, status: 'ready', inputs: 1, decisions: 1, unpublished: 1, rules: 1, checkouts: 0, branches: 0 },
  )
  assert.equal(report.roots.find((row) => row.root.endsWith('/missing'))?.status, 'missing')
  assert.equal(report.roots.find((row) => row.root.endsWith('/replaced'))?.status, 'conflict')
  assert.doesNotMatch(JSON.stringify(report), /private message|private rule/)
  assert.deepEqual(fs.readFileSync(databaseFile()), before)
})

test('an unknown Daemon is reported even without a database', async (t) => {
  testFolder(t)
  const terminal = terminalDirectory()
  t.after(() => fs.rmSync(terminal, { recursive: true, force: true }))
  const lock = path.join(terminal, 'owner')
  fs.mkdirSync(lock, { mode: 0o700 })
  fs.writeFileSync(path.join(lock, 'unknown'), '')
  assert.match(upgradeLines(await workspaceUpgrade()).join('\n'), /Incompatible or unknown Terminal Daemon/)
  assert.equal(fs.existsSync(databaseFile()), false)
})

test('blank TUI stays quiet with saved work and doctor opens the same read-only report', {
  skip: !typesKeys,
}, async (t) => {
  const r = testFolder(t)
  const start = () => {
    const screen = openScreen('node "' + cli + '"', 120, 30, { cwd: r.cwd, env: { ...r.env, TERM: 'xterm' } })
    t.after(() => screen.child.kill())
    return screen
  }
  const fresh = start()
  assert.doesNotMatch(await fresh.see('Folder mode'), /Workspace upgrade preview/)
  fresh.type('\x04')
  await fresh.exited
  conversations(workspace(r.cwd), 'owner').send({ request: 'first', body: 'hello' })
  const next = start()
  assert.doesNotMatch(await next.see('Folder mode'), /Workspace upgrade preview/)
  next.type('/doctor\r')
  await next.see('Local environment')
  next.type('\r')
  await next.see('Search roots')
  next.type('\r')
  await next.see('queued inputs')
  next.type('\x1b')
  await next.see('Ask Fleet anything')
  next.type('\x04')
  await next.exited
  const cliReport = r.invoke('doctor', '--json')
  assert.equal(JSON.parse(cliReport.stdout).workspaceUpgrade.roots[0].inputs, 1)
  assert.match(r.invoke('doctor').stdout, /Workspace health[\s\S]*Ready/)
})

test('preview counts retained handoff checkouts and stale PRs but not human-facing mail as queued agent input', async (t) => {
  const r = repo(t)
  const ws = workspace(r.cwd)
  const old = path.join(fs.realpathSync(r.tmp), 'handoff')
  r.git(ws.root, 'worktree', 'add', '-b', 'fleet/demo/old', old)
  fs.mkdirSync(ws.home, { recursive: true })
  const dir = path.join(ws.home, generateId('run'))
  const run = { ...emptyRun(ws.root, 'demo'), ref: 'refs/heads/integration', pr: pullRequest({ head: r.base }) }
  post(run, 'leader', 'user', 'Progress')
  post(run, 'user', 'leader', 'Inbound')
  save(dir, run)
  transaction((db) =>
    db
      .prepare("INSERT INTO tasks(id,run_id,name,position,status,data) SELECT 't',id,'api',0,'pending',? FROM runs")
      .run(JSON.stringify({ retained: [old] })),
  )
  const [current] = (await workspaceUpgrade()).roots
  assert.equal(current.inputs, 1)
  assert.equal(current.checkouts, 1)
  assert.equal(current.branches, 2)
  assert.equal(current.unpublished, 0)
  r.git(ws.root, 'commit', '--allow-empty', '-qm', 'unpublished')
  assert.equal((await workspaceUpgrade()).roots[0].unpublished, 1)
})

test('sibling worktrees cannot list, inspect or change each other’s Runs through a shared Git home', (t) => {
  const r = repo(t)
  const sibling = path.join(r.tmp, 'other checkout')
  r.git(r.cwd, 'worktree', 'add', '--detach', sibling, 'HEAD')
  const original = workspace(r.cwd)
  const other = workspace(sibling)
  assert.equal(other.home, original.home)
  r.init()
  const dir = r.runDir()
  const id = runId(dir)
  const before = read(dir)
  const args = ['--repo', sibling]
  assert.deepEqual(r.call('list', ...args), [])
  assert.deepEqual(selectRuns(other, id).list, [])
  assert.throws(() => runDirectory(other, id), /Unknown Run/)
  assert.match(r.fail('history', '--run', 'demo', ...args).message, /Unknown fleet/)
  assert.match(r.fail('send', 'api', '-f', 'demo', '--message', 'wrong checkout', ...args).message, /Unknown fleet/)
  assert.match(r.fail('storage', 'archive', 'demo', ...args).message, /in this workspace/)
  r.init({ name: 'demo', branch: 'separate' }, ...args)
  const second = selectRuns(other).runDir('demo')
  assert.notEqual(second, dir)
  assert.notEqual(runId(second), id)
  assert.equal(read(second).ref, 'refs/heads/separate')
  assert.deepEqual(read(dir), before)
  r.git(sibling, 'switch', '-c', 'different-branch')
  assert.deepEqual(selectRuns(other).list, ['demo'])
  assert.deepEqual(selectRuns(original).list, ['demo'])
  assert.equal(r.call('status', '-f', 'demo', ...args).run, 'demo')
  assert.equal(r.call('status', '--run', 'demo').run, 'demo')
})

test('a Device in another worktree cannot observe, stop or inspect code for a known Run ID', async (t) => {
  const r = repo(t)
  const sibling = path.join(r.tmp, 'other checkout')
  r.git(r.cwd, 'worktree', 'add', '--detach', sibling, 'HEAD')
  const other = workspace(sibling)
  r.init()
  const dir = r.runDir()
  const id = runId(dir)
  const before = read(dir)
  const origin = 'https://other.example'
  const devices = registry(other, origin)
  const device = devices.identify((await devices.exchange(devices.invite(['read', 'stop', 'code'])))!)!
  const { callRuntime } = await import('../src/runtime/rpc/client.ts')
  const { value } = await callRuntime({
    method: 'inspect',
    workspace: other,
    args: { op: 'observe', selected: id, approval: { device, origin, revision: 1 } },
  })
  assert.deepEqual((value as { runs: unknown[] }).runs, [])
  assert.ok(!JSON.stringify(value).includes(id))
  await assert.rejects(
    callRuntime({
      method: 'remote.stop',
      workspace: other,
      runId: id,
      args: { device, origin, input: { runId: id, name: 'api', attempt: 'first' } },
    }),
    /Unknown Run/,
  )
  assert.throws(
    () => remoteCode({ origin, device, ws: other, input: { kind: 'summary', runId: id }, action: 'repository' }),
    /Unknown Run/,
  )
  assert.deepEqual(read(dir), before)
})

test('a Device gets a definite rejection when the Run directory moves or is replaced', async (t) => {
  const r = repo(t)
  r.init()
  const ws = workspace(r.cwd)
  const dir = r.runDir()
  const id = runId(dir)
  const origin = 'https://example.test'
  const devices = registry(ws, origin)
  const device = devices.identify((await devices.exchange(devices.invite(['read', 'stop'])))!)!
  const { callRuntime } = await import('../src/runtime/rpc/client.ts')
  const stop = () =>
    callRuntime({
      method: 'remote.stop',
      workspace: ws,
      runId: id,
      args: { device, origin, input: { runId: id, name: 'api', attempt: 'first' } },
    })
  fs.renameSync(dir, dir + '.away')
  await assert.rejects(stop(), /Unknown Run/)
  fs.mkdirSync(dir)
  await assert.rejects(stop(), /Unknown Run/)
})

test('git init retains local folder history without making it visible to Git Devices', async (t) => {
  const r = testFolder(t)
  const folder = workspace(r.cwd)
  fs.mkdirSync(folder.home, { recursive: true })
  const dir = path.join(folder.home, generateId('run'))
  const run = emptyRun(folder.root, 'prior')
  const message = post(run, 'leader', 'user', 'private folder reply')
  save(dir, run)
  const { callRuntime } = await import('../src/runtime/rpc/client.ts')
  const history = (ws: typeof folder) =>
    callRuntime({
      method: 'inspect',
      workspace: ws,
      args: { op: 'chatHistory', selected: runId(dir), mode: 'message', cursor: message.id },
    })
  assert.match(JSON.stringify((await history(folder)).value), /private folder reply/)
  r.git(r.cwd, 'init', '-q')
  const checkout = workspace(r.cwd)
  assert.equal(selectRuns(checkout).runDir('prior'), dir)
  assert.equal((await history(checkout)).value, null)
})

test('sibling launch keys survive restore without reopening a discarded request or exposing its Run', async (t) => {
  const r = repo(t)
  const sibling = path.join(r.tmp, 'linked')
  r.git(r.cwd, 'worktree', 'add', '--detach', sibling, 'HEAD')
  const first = workspace(r.cwd)
  const other = workspace(sibling)
  fs.mkdirSync(first.home)
  function launch(ws: typeof first) {
    const dir = path.join(ws.home, generateId('run'))
    save(dir, { ...emptyRun(ws.root, 'demo'), startRequest: { key: 'key', request: 'build' } })
    return dir
  }
  const dir = launch(first)
  const saved = await snapshot('manual')
  const second = launch(other)
  assert.equal(lookupLaunch(first, 'key')?.dir, dir)
  assert.equal(lookupLaunch(other, 'key')?.dir, second)
  assert.notEqual(runId(dir), runId(second))
  assert.throws(() => launch(other), /UNIQUE/)
  const firstId = runId(dir)
  const secondId = runId(second)
  assert.throws(
    () =>
      transaction((db) =>
        db
          .prepare(`UPDATE runs SET origin_root_id=(
    SELECT origin_root_id FROM runs WHERE id=?) WHERE id=?`)
          .run(secondId, firstId),
      ),
    /FOREIGN KEY/,
  )
  await restore(saved!.id, new AbortController().signal)
  assert.equal(lookupLaunch(first, 'key')?.dir, dir)
  assert.throws(() => lookupLaunch(other, 'key'), /deleted/)
  assert.throws(() => launch(other), /deleted/)
  assert.equal(
    query((db) => db.prepare('SELECT count(*) n FROM workspace_roots').get()?.n),
    1,
  )
  assert.throws(() => storedRun(path.basename(second)), /Unknown Run/)
})

test('a linked checkout cannot inherit a Run, draft or Conversation after Git metadata replacement', async (t) => {
  const r = repo(t)
  const sibling = path.join(r.tmp, 'linked')
  r.git(r.cwd, 'worktree', 'add', '--detach', sibling, 'HEAD')
  const ws = workspace(sibling)
  const { conversationClient } = await import('../src/runtime/rpc/conversation.ts')
  const { runClient } = await import('../src/runtime/rpc/run.ts')
  const draft = conversationClient(ws)
  const launch = runClient(ws)
  const agent = { tool: 'codex' as const, provider: 'openai', vendor: 'openai' }
  const chat = conversations(ws, 'owner')
  const { conversation } = chat.send({ request: 'first', body: 'private' })
  const turn = chat.claim(conversation)!
  fs.mkdirSync(ws.home)
  const dir = path.join(ws.home, generateId('run'))
  save(dir, emptyRun(ws.root, 'demo'))
  assert.equal(
    query((db) => db.prepare('SELECT count(*) n FROM runs JOIN conversations USING(origin_root_id)').get()?.n),
    1,
  )
  const git = r.git(sibling, 'rev-parse', '--absolute-git-dir')
  fs.renameSync(git, git + '.old')
  fs.cpSync(git + '.old', git, { recursive: true })
  assert.deepEqual(selectRuns(ws).list, [])
  assert.throws(() => read(dir), /Workspace changed/)
  assert.throws(() => chat.exists(), /Workspace changed/)
  assert.throws(() => chat.submitting(turn), /Workspace changed/)
  await assert.rejects(draft.send('draft', { agent }), /Workspace changed/)
  await assert.rejects(launch.create('draft', agent, { permissions: 'ask' }), /Workspace changed/)
  assert.equal(conversations(ws, 'owner').exists(), false)
})

test('a managed checkout cannot become a workspace through chat or init', (t) => {
  const r = repo(t)
  r.init()
  r.call('claim', 'api')
  const checkout = read(r.runDir()).tasks[0].worktree!
  const chat = conversations(workspace(checkout), 'owner')
  assert.throws(() => chat.send({ request: 'start', body: 'independent' }), /reserved by a Run/)
  const plan = r.file({
    name: 'nested',
    base: r.base,
    branch: 'must-not-exist',
    tasks: [task()],
    reviewer: native,
    checks: { unit: ['true'] },
  })
  assert.match(r.fail('init', plan, '--repo', checkout).message, /reserved by a Run/)
  assert.equal(r.git(r.cwd, 'branch', '--list', 'must-not-exist'), '')
  assert.equal(
    query((db) => db.prepare('SELECT count(*) n FROM workspace_roots').get()?.n),
    1,
  )
})

test('replacing only the data directory cannot release an integration branch', (t) => {
  const r = repo(t)
  r.init()
  const ws = workspace(r.cwd)
  fs.renameSync(ws.home, ws.home + '.old')
  const plan = r.file({
    name: 'second',
    base: r.base,
    branch: 'integration',
    tasks: [task()],
    reviewer: native,
    checks: { unit: ['true'] },
  })
  assert.match(r.fail('init', plan).message, /Integration branch belongs/)
  assert.equal(
    query((db) => db.prepare('SELECT count(*) n FROM runs').get()?.n),
    1,
  )
})
