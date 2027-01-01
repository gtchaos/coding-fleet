import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { remoteDirectory } from '../src/devices/scope.ts'
import { registry } from '../src/server/devices.ts'
import { remoteCode } from '../src/runtime/orchestration/remote-code.ts'
import { post } from '../src/runtime/orchestration/protocol.ts'
import { cli, openScreen, typesKeys, testFolder, repo, pullRequest, emptyRun, workersPolicy } from './helpers.ts'
import { update } from '../src/store/settings.ts'
import { workspace } from '../src/store/workspace.ts'
import { save, read, edit } from '../src/store/store.ts'
import { directory } from '../src/store/db/runs/home.ts'
import { query, transaction, databaseFile } from '../src/store/db/orchestration-connection.ts'
import { application } from '../src/store/db/schema/upgrade.ts'
import { version19 } from '../src/store/db/schema/019-run-directories.ts'
import { runId, storedRun, runDirectory } from '../src/store/db/runs/run-store.ts'
import { selectRuns, lookupLaunch } from '../src/store/store.ts'
import { version18 } from '../src/store/db/schema/018-run-sources.ts'
import { snapshot, restore } from '../src/store/db/backups.ts'
import { conversations } from '../src/store/db/conversations.ts'
import { workspaceUpgrade } from '../src/runtime/workspaces/preview.ts'
import { hasWorkspaceHistory } from '../src/store/db/workspaces/preview.ts'
import { terminalDirectory } from '../src/runtime/terminal/endpoint.ts'
import { upgradeLines } from '../src/tui/workspace-upgrade.ts'

test('v18 keeps old directories and receipts while new Runs use IDs without probing short-name paths', (t) => {
  const r = repo(t)
  const ws = workspace(r.cwd)
  const legacy = path.join(ws.home, 'prior')
  const oldId = 'run_' + '1'.repeat(24)
  fs.mkdirSync(legacy, { recursive: true })
  const file = databaseFile()
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(file)
  fs.chmodSync(file, 0o600)
  try {
    db.exec(version19.source)
    db.exec('PRAGMA application_id=' + application + '; PRAGMA user_version=18; PRAGMA journal_mode=WAL')
    const metadata = JSON.stringify({
      root: ws.root,
      base: r.base,
      leader: {
        id: 'leader',
        state: 'idle',
        agent: { tool: 'codex', provider: 'openai', vendor: 'openai' },
        attempts: [],
        goal: 'existing work',
      },
      audits: [],
      permissions: 'auto',
      vendors: [],
      limit: 0,
    })
    db.prepare(
      "INSERT INTO runs(id,name,home,directory,updated_at,metadata,launch_key,launch_request) VALUES(?,?,?,?,'today',?,'old','original')",
    ).run(oldId, 'prior', JSON.stringify([ws.home, directory(ws.home)]), directory(legacy), metadata)
  } finally {
    db.close()
  }
  const hidden = legacy + '.away'
  fs.renameSync(legacy, hidden)
  assert.equal(
    query((db) => db.prepare('PRAGMA user_version').get()?.user_version),
    19,
  )
  fs.renameSync(hidden, legacy)
  assert.deepEqual(lookupLaunch(ws, 'old'), { id: oldId, name: 'prior', dir: legacy })
  const sibling = path.join(r.tmp, 'legacy-peer')
  r.git(r.cwd, 'worktree', 'add', '--detach', sibling)
  const other = workspace(sibling)
  assert.throws(() => lookupLaunch(other, 'old'), /receipt unavailable/)
  assert.throws(() => runDirectory(other, oldId), /Unknown Run/)
  assert.deepEqual(selectRuns(other).list, [])
  assert.equal(storedRun(oldId).dir, legacy)
  assert.equal(runDirectory(ws, oldId), legacy)
  assert.equal(read(legacy).startRequest?.key, 'old')
  assert.equal(r.call('status', '-f', 'prior').run, 'prior')
  const orphan = path.join(ws.home, 'demo')
  fs.mkdirSync(orphan)
  fs.writeFileSync(path.join(orphan, 'keep'), 'original')
  r.init()
  const runs = selectRuns(ws)
  const dir = runs.runDir('demo')
  const id = runId(dir)
  assert.equal(dir, path.join(ws.home, id))
  assert.equal(storedRun(id).dir, dir)
  assert.equal(runDirectory(ws, id), dir)
  assert.throws(() => runDirectory(ws, 'demo'), /Unknown Run/)
  assert.throws(() => runDirectory({ ...ws, home: r.tmp }, id), /Unknown Run/)
  assert.equal(runs.runDir('prior'), legacy)
  assert.equal(fs.readFileSync(path.join(orphan, 'keep'), 'utf8'), 'original')
  assert.throws(() => read(orphan), /Unknown Run/)
  assert.equal(r.call('status', '--run', 'demo').run, 'demo')
  fs.renameSync(dir, dir + '.away')
  fs.symlinkSync(orphan, dir)
  assert.throws(() => runDirectory(ws, id), /Invalid Run directory/)
  fs.unlinkSync(dir)
  fs.mkdirSync(dir)
  assert.throws(() => runDirectory(ws, id), /directory changed/)
  assert.throws(() => storedRun(id), /directory changed/)
  assert.equal(runId(legacy), oldId)
})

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

test('v17 project backfill rolls back malformed evidence, retries in order and round trips through restore', async (t) => {
  const { cwd, tmp } = testFolder(t)
  const ws = workspace(cwd)
  const dir = path.join(ws.home, 'demo')
  fs.mkdirSync(dir, { recursive: true })
  const root = path.join(tmp, 'offline task')
  const project = {
    parent: ws.root,
    branch: 'fleet/original',
    identity: 'task',
    members: ['web', 'api'].map((name) => ({
      name,
      base: (name === 'web' ? 'a' : 'b').repeat(40),
      identity: 'id-' + name,
      source: 'source-' + name,
      checkout: '/git/' + name,
    })),
  }
  const original = JSON.stringify({ root, project, base: '', audits: [], title: 'original' })
  const file = databaseFile()
  const db = new DatabaseSync(file)
  fs.chmodSync(file, 0o600)
  db.exec(version18.source)
  db.exec('PRAGMA application_id=' + application + '; PRAGMA user_version=17; PRAGMA journal_mode=WAL')
  const add = db.prepare("INSERT INTO runs(id,name,home,directory,updated_at,metadata) VALUES(?,?,?,?,'today',?)")
  add.run('r', 'demo', ws.home, directory(dir), original)
  add.run(
    'bad',
    'other',
    ws.home,
    'other',
    JSON.stringify({ root, project: { ...project, unknown: 'cannot discard' } }),
  )
  db.close()
  assert.throws(() => read(dir), /Cannot preserve Run sources/)
  const repair = new DatabaseSync(file)
  try {
    assert.equal(repair.prepare('PRAGMA user_version').get()?.user_version, 17)
    assert.equal(repair.prepare("SELECT metadata FROM runs WHERE id='r'").get()?.metadata, original)
    assert.equal(repair.prepare("SELECT 1 FROM sqlite_schema WHERE name='run_sources'").get(), undefined)
    repair.exec("DELETE FROM runs WHERE id='bad'")
  } finally {
    repair.close()
  }
  // A phone may be the first reader after the upgrade. This must not consume the local notice.
  const origin = 'https://example.test'
  fs.mkdirSync(remoteDirectory(), { recursive: true, mode: 0o700 })
  const devices = registry(ws, origin)
  const device = devices.identify((await devices.exchange(devices.invite(['projects', 'code'])))!)
  const input = { kind: 'summary', runId: 'r' }
  assert.deepEqual(remoteCode({ origin, device, ws, input, action: 'repository' }), { members: ['web', 'api'] })
  assert.equal(hasWorkspaceHistory(), true)
  assert.equal((await workspaceUpgrade()).roots[0].status, 'missing')
  const saved = read(dir)
  assert.deepEqual(saved.project, project)
  assert.equal(saved.root, root)
  assert.equal(fs.existsSync(root), false)
  const metadata = () =>
    query((db) => JSON.parse(String(db.prepare("SELECT metadata FROM runs WHERE id='r'").get()?.metadata)))
  assert.deepEqual(metadata(), { root: ws.root, base: '', audits: [], title: 'original' })
  assert.throws(() => edit(dir, (s) => s.project!.members.reverse()), /Run source changed/)
  edit(dir, (s) => {
    s.title = 'changed'
  })
  assert.equal(metadata().project, undefined)
  const backup = await snapshot('manual')
  transaction((db) => db.exec("DELETE FROM runs WHERE id='r'"))
  assert.equal(
    query((db) => db.prepare('SELECT count(*) AS n FROM run_sources').get()?.n),
    0,
  )
  await restore(backup!.id, new AbortController().signal)
  assert.deepEqual(read(dir).project, project)
  assert.equal(read(dir).title, 'changed')
  transaction((db) => db.exec('UPDATE runs SET task_folder=NULL'))
  assert.throws(() => read(dir), /Missing Run task folder binding/)
  transaction((db) => db.exec('UPDATE runs SET task_folder=id'))
  transaction((db) => db.exec('DELETE FROM run_sources WHERE ordinal=1'))
  assert.throws(() => read(dir), /Incomplete Run sources/)
  await assert.rejects(snapshot('manual'), /Incomplete Run sources/)
})

test('preview counts work without touching evidence, isolates missing paths and flags replaced locations and unknown Daemons', async (t) => {
  const r = repo(t)
  assert.equal(hasWorkspaceHistory(), false)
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
  save(path.join(ws.home, 'demo'), emptyRun(ws.root, 'demo'))
  transaction((db) => db.exec("UPDATE runs SET metadata=json_set(metadata,'$.leader.gate','decision')"))
  assert.equal(hasWorkspaceHistory(), true)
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

test('blank TUI stays quiet until saved work exists, then doctor opens the same read-only report', {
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
  const frame = await next.see('Workspace upgrade preview · /doctor')
  assert.equal(frame.match(/Workspace upgrade preview/g)?.length, 1)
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
  assert.match(r.invoke('doctor').stdout, /Workspace upgrade preview[\s\S]*Ready to verify/)
})

test('preview counts retained handoff checkouts and stale PRs but not human-facing mail as queued agent input', async (t) => {
  const r = repo(t)
  const ws = workspace(r.cwd)
  const old = path.join(fs.realpathSync(r.tmp), 'handoff')
  r.git(ws.root, 'worktree', 'add', '-b', 'fleet/demo/old', old)
  fs.mkdirSync(ws.home, { recursive: true })
  const dir = path.join(ws.home, 'demo')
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
  const plan = r.file({
    name: 'demo',
    base: r.base,
    branch: 'must-not-exist',
    tasks: before.tasks,
    reviewer: before.reviewer,
    checks: { unit: ['true'] },
  })
  assert.match(r.fail('init', plan, ...args).message, /name unavailable/)
  assert.equal(r.git(r.cwd, 'branch', '--list', 'must-not-exist'), '')

  r.init({ name: 'second', branch: 'separate' }, ...args)
  r.git(sibling, 'switch', '-c', 'different-branch')
  assert.deepEqual(selectRuns(other).list, ['second'])
  assert.deepEqual(selectRuns(original).list, ['demo'])
  assert.equal(r.call('status', '-f', 'second', ...args).run, 'second')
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
  const dir = path.join(folder.home, 'prior')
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
