import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { repo, testFolder } from './helpers.ts'
import { version20 } from '../src/store/db/schema/020-workspace-ownership.ts'
import { checkoutIdentity, workspace } from '../src/store/workspace.ts'
import { directory } from '../src/store/db/runs/home.ts'
import { generateId } from '../src/store/db/generated-id.ts'
import { pendingOrigins, verifyOrigin, type Selection } from '../src/store/db/workspaces/verification.ts'
import { verifySelectedOrigins } from '../src/runtime/workspaces/verification.ts'
import { discoverWorkspace } from '../src/runtime/workspaces/discovery.ts'
import { runLifecycleWriteTransaction } from '../src/store/db/lifecycle-transition.ts'

function history(t: TestContext, file = ':memory:') {
  const db = new DatabaseSync(file)
  t.after(() => db.close())
  db.exec(version20.source)
  function run(root: string, name: string, legacy = false) {
    const ws = workspace(root)
    fs.mkdirSync(ws.home, { recursive: true })
    const id = generateId('run')
    const dir = path.join(ws.home, legacy ? name : id)
    fs.mkdirSync(dir)
    const home = legacy ? ws.home : JSON.stringify([ws.home, directory(ws.home)])
    db.prepare(`INSERT INTO runs(id,home,name,directory,updated_at,metadata,data_key,launch_key,launch_request)
      VALUES(?,?,?,?,'today',?,?,?,'request')`).run(
      id,
      home,
      name,
      directory(dir),
      JSON.stringify({ root: ws.root, leader: { state: 'queued', gate: 'decision' } }),
      legacy ? null : id,
      name,
    )
    return { dir, id }
  }
  function chat(root: string, id: string) {
    const ws = workspace(root)
    const scope = JSON.stringify([ws.root, directory(ws.root), ws.home, ws.repository])
    db.prepare("INSERT INTO conversations(id,workspace,owner,paused) VALUES(?,?,'owner',1)").run(id, scope)
    db.prepare(
      "INSERT INTO conversation_items(id,conversation_id,kind,body,caller,request_id) VALUES(?,?,'first','waiting','owner',?)",
    ).run(id, id, id)
  }
  function migrate() {
    db.exec('PRAGMA foreign_keys=OFF')
    runLifecycleWriteTransaction(db, 'upgrade_profile', () => version20.apply(db))
    db.exec('PRAGMA foreign_keys=ON')
    return pendingOrigins(db)
  }
  const verify = async (selections: Selection[], excluded = new Set<string>()) =>
    (await verifySelectedOrigins(db, selections, excluded, new AbortController().signal)).map((r) => r.status)
  return { db, run, chat, migrate, verify }
}

test('a local open combines only independently verified origins and keeps sibling worktrees separate', async (t) => {
  const r = repo(t)
  const { db, run, chat, migrate, verify } = history(t)
  const sibling = path.join(r.tmp, 'peer')
  r.git(r.cwd, 'worktree', 'add', '--detach', sibling)
  run(r.cwd, 'legacy', true)
  run(r.cwd, 'main')
  run(sibling, 'peer')
  chat(r.cwd, 'chat')
  chat(sibling, 'other')
  const selected = migrate()
  assert.equal(selected.length, 5)
  r.git(sibling, 'switch', '-c', 'different')
  assert.deepEqual(await verify(selected), Array(5).fill('verified'))
  assert.deepEqual(await verify(selected), Array(5).fill('skipped'))
  assert.equal(db.prepare('SELECT count(*) n FROM workspaces').get()?.n, 2)
  assert.equal(db.prepare('SELECT count(*) n FROM workspace_roots').get()?.n, 2)
  assert.equal(db.prepare('SELECT count(*) n FROM project_sources').get()?.n, 1)
  const owners = db.prepare('SELECT name,origin_root_id,verified_home_identity FROM runs')
  const chatRoot = db.prepare("SELECT origin_root_id FROM conversations WHERE id='chat'").get()?.origin_root_id
  for (const row of owners.all()) {
    assert.equal(row.origin_root_id === chatRoot, row.name !== 'peer')
    assert.equal(row.verified_home_identity, directory(workspace(r.cwd).home))
  }
  assert.equal(db.prepare('SELECT count(*) n FROM conversations WHERE paused=1').get()?.n, 2)
  assert.equal(db.prepare('SELECT count(*) n FROM conversation_items WHERE attempt_id IS NULL').get()?.n, 2)
  assert.equal(
    db.prepare(`SELECT count(*) n FROM runs WHERE json_extract(metadata,'$.leader.gate')='decision'`).get()?.n,
    3,
  )
  assert.equal(db.prepare('PRAGMA foreign_key_check').get(), undefined)
})

test('a surviving Run cannot vouch for a replaced path-only sibling, and a missing mount can retry', async (t) => {
  const { cwd } = testFolder(t)
  const { db, run, migrate, verify } = history(t)
  const changed = run(cwd, 'changed', true)
  const missing = run(cwd, 'missing', true)
  run(cwd, 'good', true)
  const selected = migrate()
  fs.renameSync(changed.dir, changed.dir + '.old')
  fs.mkdirSync(changed.dir)
  fs.renameSync(missing.dir, missing.dir + '.offline')
  assert.deepEqual((await verify(selected)).sort(), ['retired', 'unavailable', 'verified'])
  fs.renameSync(missing.dir + '.offline', missing.dir)
  assert.deepEqual((await verify(selected)).sort(), ['skipped', 'skipped', 'verified'])
  assert.equal(
    db
      .prepare(`SELECT name FROM runs r JOIN workspace_roots w ON r.origin_root_id=w.id
    WHERE w.status='retired'`)
      .get()?.name,
    'changed',
  )
  assert.equal(db.prepare('SELECT count(DISTINCT origin_root_id) n FROM runs').get()?.n, 2)
})

test('a selection cannot cross a restore, a changed record, competing verification or cancellation', async (t) => {
  const { cwd } = testFolder(t)
  const { db, chat, migrate, verify } = history(t)
  chat(cwd, 'one')
  const [selected] = migrate()
  const cancel = new AbortController()
  cancel.abort()
  assert.deepEqual(await verifySelectedOrigins(db, [selected], new Set(), cancel.signal), [])
  assert.deepEqual(await verify([selected], new Set([selected.path])), ['unavailable'])
  db.exec("UPDATE catalog_state SET generation='other'")
  await assert.rejects(verify([selected]), /catalog changed/)
  const [current] = pendingOrigins(db)
  const inspect = () => ({ state: 'match' as const, location: discoverWorkspace(cwd, new Set()) })
  let calls = 0
  assert.equal(
    verifyOrigin(db, current, () => {
      assert.equal(db.isTransaction, false)
      if (++calls === 1) db.exec('UPDATE workspace_roots SET revision=revision+1')
      return inspect()
    }),
    'skipped',
  )
  const [latest] = pendingOrigins(db)
  let first = true
  assert.equal(
    verifyOrigin(db, latest, () => {
      if (first) {
        first = false
        assert.equal(verifyOrigin(db, latest, inspect), 'verified')
      }
      return inspect()
    }),
    'skipped',
  )
  assert.equal(db.prepare('SELECT count(*) n FROM workspace_roots').get()?.n, 1)
})

test('failure at the last write rolls back source registration and leaves the Run independently retryable', async (t) => {
  const { cwd } = testFolder(t)
  const { db, run, migrate, verify } = history(t)
  run(cwd, 'retry')
  const selection = migrate()
  db.exec("CREATE TRIGGER fail BEFORE UPDATE ON runs BEGIN SELECT RAISE(ABORT,'failed save'); END")
  await assert.rejects(verify(selection), /failed save/)
  assert.deepEqual(pendingOrigins(db), selection)
  assert.equal(db.prepare('SELECT count(*) n FROM project_sources').get()?.n, 0)
  db.exec('DROP TRIGGER fail')
  assert.deepEqual(await verify(selection), ['verified'])
})

test('cancelling a ten-root batch keeps finished checks and a stale Run revision cannot be admitted', async (t) => {
  const { tmp } = testFolder(t)
  const { db, run, migrate, verify } = history(t)
  for (let i = 0; i < 10; i++) {
    const dir = path.join(tmp, 'folder-' + i)
    fs.mkdirSync(dir)
    run(dir, 'same')
  }
  const selected = migrate()
  const controller = new AbortController()
  const work = verifySelectedOrigins(db, selected, new Set(), controller.signal)
  controller.abort()
  assert.deepEqual(await work, [{ id: selected[0].id, status: 'verified' }])
  const stale = selected[1]
  db.prepare('UPDATE runs SET revision=revision+1 WHERE origin_root_id=?').run(stale.id)
  assert.deepEqual(await verify(selected), ['skipped', 'skipped', ...Array(8).fill('verified')])
  assert.deepEqual(await verify(pendingOrigins(db)), ['verified'])
  assert.equal(db.prepare('SELECT count(*) n FROM workspace_roots').get()?.n, 10)
})

test('a parent task waits for its original checkouts and branch before admitting the parent', async (t) => {
  const { cwd, git } = testFolder(t)
  const parent = fs.realpathSync(cwd)
  const { createTask } = await import('../src/runtime/orchestration/project.ts')
  const { insertTaskFolder } = await import('../src/store/db/runs/sources.ts')
  const { db, run, migrate, verify } = history(t)
  for (const name of ['api', 'web']) {
    const dir = path.join(parent, name)
    fs.mkdirSync(dir)
    git(dir, 'init', '-q')
    git(dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-qm', 'test')
  }
  const { id } = run(parent, 'task')
  const task = await createTask(parent, 'web,api', id, () => {})
  insertTaskFolder(db, id, task.root, task.task)
  db.prepare('UPDATE runs SET task_folder=id WHERE id=?').run(id)
  const selected = migrate()
  const target = path.join(task.root, 'web')
  git(target, 'switch', '--detach')
  assert.deepEqual(await verify(selected), ['unavailable'])
  git(target, 'switch', task.task.branch)
  assert.deepEqual(await verify(selected), ['verified'])
  assert.equal(db.prepare('SELECT path FROM workspace_roots').get()?.path, parent)
  assert.equal(db.prepare('SELECT path FROM run_task_folders').get()?.path, task.root)
})

for (const nested of [false, true])
  test(
    'a missing Git marker pauses verification inside ' + (nested ? 'a surrounding repository' : 'a plain folder'),
    async (t) => {
      const r = repo(t)
      const root = nested ? path.join(r.cwd, 'nested') : r.cwd
      if (nested) {
        fs.mkdirSync(root)
        r.git(root, 'init', '-q')
      }
      const { run, chat, migrate, verify } = history(t)
      run(root, 'main')
      chat(root, 'owner')
      const selected = migrate()
      const marker = path.join(root, '.git')
      fs.renameSync(marker, marker + '.offline')
      assert.deepEqual(await verify(selected), ['unavailable', 'unavailable'])
      fs.renameSync(marker + '.offline', marker)
      assert.deepEqual(await verify(selected), ['verified', 'verified'])
    },
  )

test('recreating a linked worktree cannot inherit either linked or previously attempted Runs', async (t) => {
  const r = repo(t)
  const peer = path.join(r.tmp, 'linked')
  const create = () => r.git(r.cwd, 'worktree', 'add', '--detach', peer)
  create()
  const { db, run, chat, migrate, verify } = history(t)
  chat(peer, 'owner')
  const linked = run(peer, 'linked')
  const direct = run(peer, 'direct')
  db.prepare(`INSERT INTO conversation_items(id,conversation_id,kind,body,caller,request_id,run_id)
    VALUES('work','owner','work','objective','owner','start',?)`).run(linked.id)
  db.prepare("UPDATE runs SET metadata=json_set(metadata,'$.leader.attempts',json(?)) WHERE id=?").run(
    JSON.stringify([{ worktreeIdentity: checkoutIdentity(peer) }]),
    direct.id,
  )
  const selected = migrate()
  r.git(r.cwd, 'worktree', 'remove', peer)
  create()
  assert.deepEqual(await verify(selected), Array(3).fill('retired'))
  assert.equal(db.prepare('SELECT count(*) n FROM project_sources').get()?.n, 0)
})

test('a busy writer cannot commit the old proof after a replacement', async (t) => {
  const { tmp, cwd } = testFolder(t)
  const file = path.join(tmp, 'writer.db')
  const { db, chat, migrate, verify } = history(t, file)
  chat(cwd, 'owner')
  const selected = migrate()
  db.exec('PRAGMA busy_timeout=10000')
  const writer = new DatabaseSync(file)
  try {
    writer.exec('BEGIN IMMEDIATE')
    assert.deepEqual(await verify(selected), ['unavailable'])
    assert.equal(db.prepare('PRAGMA busy_timeout').get()?.timeout, 10000)
    fs.renameSync(cwd, cwd + '-old')
    fs.mkdirSync(cwd)
  } finally {
    writer.close()
  }
  assert.deepEqual(await verify(selected), ['retired'])
})

test('conflicting legacy names and consumed launch keys never merge or discard either Run', async (t) => {
  const { cwd } = testFolder(t)
  const { db, run, migrate, verify } = history(t)
  const legacy = run(cwd, 'demo', true)
  const other = run(cwd, 'demo')
  const selected = migrate()
  const pick = (id: string) =>
    selected.find((r) => r.id === db.prepare('SELECT origin_root_id FROM runs WHERE id=?').get(id)?.origin_root_id)!
  assert.deepEqual(await verify([pick(legacy.id)]), ['verified'])
  assert.deepEqual(await verify([pick(other.id)]), ['conflict'])
  assert.equal(db.prepare('SELECT count(*) n FROM runs').get()?.n, 2)
  assert.equal(pendingOrigins(db).length, 1)
  db.prepare("UPDATE runs SET name='fresh' WHERE id=?").run(other.id)
  assert.deepEqual(await verify([pick(other.id)]), ['conflict'])
  db.prepare("UPDATE runs SET launch_key='spent' WHERE id=?").run(other.id)
  db.prepare(`INSERT INTO deleted_launches(home,launch_key,workspace_id)
    SELECT home, 'spent', workspace_id FROM runs WHERE id=?`).run(legacy.id)
  assert.deepEqual(await verify([pick(other.id)]), ['conflict'])
})
