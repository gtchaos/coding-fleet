import { scope } from '../src/devices/scope.ts'
import { workspace } from '../src/store/workspace.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { repo, cli, openScreen, typesKeys } from './helpers.ts'
import { deviceRegistry } from '../src/devices/registry.ts'
import { settings, update } from '../src/store/settings.ts'
import { automaticBackup, backupStatus, backups, snapshot, restore } from '../src/store/db/backups.ts'
import { databaseFile, transaction } from '../src/store/db/orchestration-connection.ts'
import { watch, leave } from '../src/store/presence.ts'
import { managedLeader, edit } from '../src/store/store.ts'
import { send } from '../src/runtime/orchestration/leader.ts'
import { loadRun, writeRun } from '../src/store/db/runs/run-store.ts'
import { post } from '../src/runtime/orchestration/protocol.ts'

test('storage snapshots preserve messages, protect active Runs and restore with a rollback point', async (t) => {
  const r = repo(t)
  r.init()
  const dir = r.runDir()
  r.call('send', 'api', '--message', 'First instruction')
  const attempts = [
    { id: 'one', answer: 'first' },
    { id: 'two', answer: 'second' },
  ]
  edit(dir, (s) => {
    s.leader = { id: 'leader', agent: s.tasks[0].agent, goal: 'Coordinate', state: 'idle', attempts }
  })
  const saved = r.call('storage', 'backup')
  edit(dir, (s) => managedLeader(s).attempts.push({ id: 'three', answer: 'third' }))
  assert.equal(fs.statSync(saved.file).mode & 0o777, 0o600)
  assert.equal(r.call('storage', 'status').messages, 1)
  send(dir, 'api', 'Second instruction', { key: 'late-request' })
  const stale = loadRun(dir)
  r.fail('storage', 'restore', saved.id)
  watch(dir, 'open', process.pid)
  r.fail('storage', 'archive', 'demo')
  r.fail('storage', 'restore', saved.id, '--confirm')
  leave(dir, 'open', process.pid)
  r.fail('storage', 'delete', 'demo', '--confirm')
  r.call('storage', 'archive', 'demo')
  assert.equal(r.call('list').length, 0)
  assert.equal(r.call('storage', 'archived')[0].name, 'demo')
  r.call('storage', 'unarchive', 'demo')
  assert.equal(r.call('list').length, 1)
  const restored = r.call('storage', 'restore', saved.id, '--confirm')
  assert.equal(r.history().mail.length, 1)
  assert.deepEqual(r.history().leader.attempts, attempts)
  assert.throws(() => writeRun(dir, stale.state, stale), /changed during update/)
  assert.throws(() => send(dir, 'api', 'Second instruction', { key: 'late-request' }), /rolled back/)
  assert.equal(r.history().mail[0].body, 'First instruction')
  r.call('storage', 'restore', restored.safety, '--confirm')
  assert.equal(r.history().mail.length, 2)
  assert.deepEqual(r.history().leader.attempts, [...attempts, { id: 'three', answer: 'third' }])
  assert.equal(send(dir, 'api', 'Second instruction', { key: 'late-request' }).duplicate, true)
  r.call('storage', 'archive', 'demo')
  r.fail('storage', 'delete', 'demo')
  const beforeDelete = loadRun(dir)
  const deleted = r.call('storage', 'delete', 'demo', '--confirm')
  assert.equal(r.call('storage', 'status').runs, 0)
  r.call('storage', 'restore', saved.id, '--confirm')
  assert.ok(loadRun(dir).revision > beforeDelete.revision)
  assert.throws(() => send(dir, 'api', 'Second instruction', { key: 'late-request' }), /rolled back/)
  r.call('storage', 'restore', deleted.safety, '--confirm')
  assert.equal(r.call('storage', 'archived').length, 1)
  assert.equal(r.history().mail.length, 2)
  fs.appendFileSync(saved.file, 'damage')
  r.fail('storage', 'restore', saved.id, '--confirm')
  assert.equal(r.history().mail.length, 2)
})
test('foreign SQLite imports are scoped read-only transcripts without decisions, settings or runnable state', (t) => {
  const from = repo(t)
  from.init()
  edit(from.runDir(), (s) => {
    post(s, 'user', 'api', 'Question')
    post(s, 'api', 'user', 'Answer')
    post(s, 'api', 'other', 'Secret internal note')
    post(s, 'api', 'user', 'Approval', 'test', 'decision_gate')
  })
  const copy = from.call('storage', 'backup')
  const dest = repo(t)
  const file = path.join(dest.tmp, 'transfer.db')
  fs.copyFileSync(copy.file, file)
  assert.deepEqual(dest.call('storage', 'import', file), { chats: 1, messages: 2, readOnly: true })
  assert.equal(dest.call('storage', 'import', file).messages, 0)
  assert.deepEqual(dest.call('list'), [])
  const [{ id }] = dest.call('storage', 'imported')
  assert.deepEqual(
    dest.call('storage', 'read', id).map((m: { body: string }) => m.body),
    ['Question', 'Answer'],
  )
  assert.deepEqual(dest.call('storage', 'imported', '--repo', dest.tmp), [])
  dest.fail('storage', 'restore', copy.id, '--confirm')
  dest.call('storage', 'delete', id, '--confirm')
  assert.deepEqual(dest.call('storage', 'imported'), [])
})
test('a manual backup during automatic maintenance still makes its own snapshot', async (t) => {
  repo(t)
  transaction(() => {})
  automaticBackup()
  const requested = snapshot('manual')
  const cancel = new AbortController()
  const waiting = snapshot('manual', cancel.signal)
  cancel.abort()
  const [manual] = await Promise.all([requested, assert.rejects(waiting, { name: 'AbortError' })])
  assert.ok(manual)
  assert.match(manual.id, /^manual-/)
  const copies = backups()
  assert.equal(copies.length, 2)
  assert.ok(copies.some((b) => b.id.startsWith('auto-')))
})

test('daily backup rotation keeps seven generations plus manual copies and refuses foreign databases', async (t) => {
  repo(t)
  transaction(() => {})
  const manual = await snapshot('manual')
  assert.ok(manual)
  for (let i = 0; i < 8; i++) {
    const auto = await snapshot('auto')
    assert.ok(auto)
    assert.equal(await snapshot('auto'), undefined)
    const dir = path.dirname(auto.file)
    fs.renameSync(dir, dir.replace(auto.id, 'auto-' + (Date.now() - 86400000 * (9 - i)) + '-abcdef01'))
  }
  assert.equal(backupStatus().backups, 8)
  assert.ok(backups().some((b) => b.id === manual.id))
  const db = new DatabaseSync(databaseFile())
  db.exec('PRAGMA application_id=0')
  db.close()
  await assert.rejects(snapshot('manual'), /Unknown Fleet/)
  assert.equal(backups().length, 8)
})
test('cleanup previews stale notification rows and compacts without modifying chats', (t) => {
  const r = repo(t)
  r.init()
  transaction((db) =>
    db.exec(`CREATE TABLE notification_history(id INTEGER PRIMARY KEY,time INTEGER,outcome TEXT);
 INSERT INTO notification_history VALUES (1,0,'sent'),(2,0,'unconfirmed'),(3,${Date.now()},'sent')`),
  )
  assert.equal(r.call('storage', 'clean').notifications, 1)
  assert.equal(r.call('storage', 'clean', '--confirm').notifications, 1)
  assert.equal(r.call('storage', 'clean').notifications, 0)
  assert.equal(r.call('storage', 'compact').after.runs, 1)
  r.env.FLEET_ROLE = 'leader'
  r.fail('storage', 'backup')
})
test('storage picker writes a backup and lists it in a terminal', { skip: !typesKeys }, async (t) => {
  const r = repo(t)
  r.init()
  const screen = openScreen('node "' + cli + '"', 100, 28, {
    cwd: r.cwd,
    env: { ...r.env, TERM: 'xterm', NO_COLOR: '1' },
  })
  t.after(() => screen.child.kill())
  await screen.see('Ask Fleet anything')
  screen.type('/storage\r')
  await screen.see('Back up now')
  screen.type('\r')
  await screen.see('Backup saved')
  screen.type('/storage backups\r')
  await screen.see('manual-')
})

test('recovering a missing work database keeps later Device pairings and revocations', async (t) => {
  const ws = workspace(repo(t).cwd)
  const devices = deviceRegistry(ws)
  const origin = 'https://host.example'
  const target = { host: devices.initialize(), origin, page: origin, workspace: scope(ws, origin) }
  const lost = devices.issue(target, ['terminal'])
  update((profile) => {
    profile.chatPermissions = 'ask'
    profile.workMode = 'workers'
  })
  const saved = await snapshot('manual')
  assert.ok(saved)
  devices.revoke(lost.grant.id)
  const paired = devices.issue(target, [])
  const before = devices.authenticate(target, paired.token)
  assert.equal(before?.id, paired.grant.id)
  const damaged = await snapshot('manual')
  assert.ok(damaged)
  fs.writeFileSync(path.join(path.dirname(damaged.file), 'manifest.json'), '{')
  fs.unlinkSync(databaseFile())
  const signal = new AbortController().signal
  const wal = databaseFile() + '-wal'
  if (!fs.existsSync(wal)) fs.writeFileSync(wal, 'orphan')
  await assert.rejects(restore(saved.id, signal), /orphaned/)
  for (const suffix of ['-wal', '-shm']) {
    const file = databaseFile() + suffix
    if (fs.existsSync(file)) fs.renameSync(file, file + '.aside')
  }
  await restore(saved.id, new AbortController().signal)
  assert.deepEqual(settings(), { chatPermissions: 'ask', workMode: 'workers' })
  assert.equal(devices.authenticate(target, lost.token), undefined)
  assert.equal(devices.evidence(lost.grant).state, 'denied')
  assert.deepEqual(devices.authenticate(target, paired.token), before)
})
test('a backup from active work is readable but cannot restore a live owner or authorize deletion', async (t) => {
  const r = repo(t)
  r.init()
  r.call('storage', 'archive', 'demo')
  r.init({ name: 'busy', branch: undefined })
  edit(r.runDir('busy'), (s) => {
    s.tasks[0].state = 'running'
  })
  const busy = r.call('storage', 'backup')
  assert.ok(busy?.historyOnly)
  await assert.rejects(restore(busy.id, new AbortController().signal), /active work/)
  r.fail('storage', 'delete', 'demo', '--confirm')
  assert.equal(r.call('storage', 'archived').length, 1)
})

test('a snapshot cannot restore an attached native session after its owner has released it', async (t) => {
  const r = repo(t)
  r.init()
  const dir = r.runDir()
  edit(dir, (s) => {
    s.tasks[0].attachment = {
      version: 1,
      kind: 'process',
      id: 'lease',
      pid: process.pid,
      startedAt: new Date().toISOString(),
    }
  })
  const busy = await snapshot('manual')
  assert.ok(busy)
  assert.equal(busy.historyOnly, true)
  edit(dir, (s) => {
    delete s.tasks[0].attachment
  })
  await assert.rejects(restore(busy.id, new AbortController().signal), /active work/)
  assert.equal((await snapshot('manual'))?.historyOnly, false)
})
