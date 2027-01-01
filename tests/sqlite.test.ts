import { generateId } from '../src/store/db/generated-id.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openSnapshot, snapshot } from '../src/store/db/backups.ts'
import { settings, update } from '../src/store/settings.ts'
import { emptyRun, readManaged, repo, task } from './helpers.ts'
import { managedLeader, edit, read, save, onChange, lookupLaunch } from '../src/store/store.ts'
import {
  databaseFile,
  query,
  schemaVersion,
  transaction,
  retainConnections,
} from '../src/store/db/orchestration-connection.ts'
import { loadRun, writeRun } from '../src/store/db/runs/run-store.ts'
import { runLifecycleWriteTransaction } from '../src/store/db/lifecycle-transition.ts'
import {
  post,
  reserve,
  transferMail,
  confirm,
  inbox,
  ack,
  readDelivery,
} from '../src/runtime/orchestration/protocol.ts'

function create(home: string, name = 'demo') {
  const dir = path.join(home, generateId('run'))
  fs.mkdirSync(home, { recursive: true })
  const tasks = ['api', 'web'].map((id) => ({
    ...task(id),
    agent: { tool: 'native' as const, provider: 'openai', vendor: 'openai' },
    type: 'implement' as const,
    contracts: [],
    state: 'pending' as const,
    after: id === 'api' ? [] : ['api'],
    attempts: [],
  }))
  save(dir, { ...emptyRun(home, name), tasks, startRequest: { key: 'launch', request: 'build' } })
  return dir
}

test('one profile shares global IDs across projects, including same-named tasks and caller keys', (t) => {
  const tmp = fs.realpathSync(repo(t).tmp)
  assert.equal(
    query(() => true),
    undefined,
  )
  assert.ok(!fs.existsSync(databaseFile()))
  const dirs = ['a', 'b'].map((project) => create(path.join(tmp, project)))
  for (const dir of dirs) {
    assert.equal(lookupLaunch({ home: path.dirname(dir), root: path.dirname(dir) }, 'launch')?.name, 'demo')
    assert.deepEqual(read(dir).tasks[1].after, ['api'])
    edit(dir, (s) => post(s, 'user', 'api', dir, undefined, 'message', { key: 'build' }))
    assert.equal(read(dir).mail[0].body, dir)
    assert.deepEqual(fs.readdirSync(dir), [])
  }
  assert.equal(fs.statSync(databaseFile()).mode & 0o777, 0o600)
  query((db) => {
    assert.equal(db.prepare('PRAGMA journal_mode').get()?.journal_mode, 'wal')
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
    assert.equal(db.prepare('SELECT count(DISTINCT id) n FROM tasks').get()?.n, 4)
    assert.equal(db.prepare('SELECT count(DISTINCT caller_fingerprint) n FROM mutation_receipts').get()?.n, 2)
    assert.deepEqual(
      db
        .prepare("SELECT body FROM messages WHERE to_handle='api' ORDER BY sequence")
        .all()
        .map((r) => r.body),
      dirs,
    )
  })
  const dir = dirs[0]
  fs.renameSync(dir, dir + '.old')
  fs.mkdirSync(dir)
  assert.throws(() => read(dir), /directory changed/)
})

test('failed claims roll back tasks, mail and receipts together and never notify', (t) => {
  const dir = create(fs.realpathSync(repo(t).tmp))
  const first = loadRun(dir)
  let notices = 0
  const stop = onChange(() => notices++)
  t.after(() => {
    stop()
  })
  const send = () =>
    edit(dir, (s) => {
      s.tasks[0].dispatch = { id: 'reservation', pid: process.pid, startedAt: s.updated }
      post(s, 'user', 'api', 'go', undefined, 'message', { key: 'request' })
    })
  const db = new DatabaseSync(databaseFile())
  t.after(() => db.close())
  db.exec("CREATE TRIGGER full BEFORE INSERT ON deliveries BEGIN SELECT RAISE(ABORT,'out of space'); END")
  assert.throws(send, /out of space/)
  assert.deepEqual(loadRun(dir), first)
  for (const table of ['messages', 'mutation_receipts', 'task_claims'])
    assert.equal(db.prepare('SELECT count(*) AS n FROM ' + table).get()?.n, 0)
  assert.equal(notices, 0)
  db.exec('DROP TRIGGER full')
  send()
  assert.equal(notices, 1)
  assert.equal(read(dir).tasks[0].dispatch?.id, 'reservation')
  assert.throws(() => writeRun(dir, first.state, first), /Run changed/)
  assert.throws(
    () => edit(dir, (s) => post(s, 'user', 'api', 'different', undefined, 'message', { key: 'request' })),
    /UNIQUE/,
  )
  assert.equal(read(dir).mail.length, 1)
  assert.throws(() => edit(dir, (s) => s.mail.pop()), /Cannot remove messages/)
  assert.throws(
    () =>
      edit(dir, (s) => {
        s.mail[0].body = 'different'
      }),
    /Cannot rewrite message content/,
  )
  assert.equal(read(dir).mail[0].body, 'go')
  db.exec('DELETE FROM mutation_receipts')
  assert.throws(() => read(dir), /Missing message receipt/)
})

test('leader edits write only changed attempts and roll back with the Run', async (t) => {
  const dir = create(fs.realpathSync(repo(t).tmp))
  const attempts = Array.from({ length: 12 }, (_, i) => ({ id: 'turn-' + i, answer: '蓝'.repeat(4000) + i }))
  edit(dir, (s) => {
    s.leader = { id: 'leader', agent: s.tasks[0].agent, goal: 'Coordinate', state: 'idle', attempts }
    post(s, 'user', 'api', 'original')
  })
  const stale = loadRun(dir)
  transaction((db) =>
    db.exec(`
    CREATE TRIGGER unchanged BEFORE UPDATE ON leader_history
    BEGIN SELECT RAISE(ABORT,'rewrote history'); END;
    CREATE TRIGGER blocked BEFORE INSERT ON leader_history
    BEGIN SELECT RAISE(ABORT,'history full'); END`),
  )
  edit(dir, (s) => {
    managedLeader(s).attempts.at(-1)!.tokens = 42
  })
  const next = { id: 'next', answer: 'final' }
  const append = () =>
    edit(dir, (s) => {
      managedLeader(s).attempts.push(next)
      post(s, 'user', 'api', 'after')
    })
  const before = loadRun(dir)
  assert.throws(append, /history full/)
  assert.deepEqual(loadRun(dir), before)
  transaction((db) => db.exec('DROP TRIGGER blocked'))
  append()
  assert.throws(() => writeRun(dir, stale.state, stale), /Run changed/)
  assert.deepEqual(readManaged(dir).leader.attempts, [...managedLeader(before.state).attempts, next])
  assert.deepEqual(
    read(dir).mail.map((m) => m.body),
    ['original', 'after'],
  )
  transaction((db) => db.exec('DROP TRIGGER unchanged'))
  edit(dir, (s) => {
    assert.ok(s.leader)
    s.leader.attempts[0].answer = 'edited'
    s.leader.attempts.length = 3
  })
  assert.deepEqual(readManaged(dir).leader.attempts, [{ ...attempts[0], answer: 'edited' }, ...attempts.slice(1, 3)])
  // An interrupted or damaged history must never be renumbered by the next edit.
  transaction((db) => db.exec('DELETE FROM leader_history WHERE position=0'))
  assert.throws(append, /Incomplete leader history/)
  await assert.rejects(snapshot('manual'), /Incomplete leader history/)
})

test('reassignment fences the former consumer and repeated ACK preserves its original receipt', (t) => {
  const dir = create(fs.realpathSync(repo(t).tmp))
  edit(dir, (s) => {
    const message = post(s, 'user', 'api', 'review', 'old', 'message', { key: 'instruction', required: true })
    reserve([message], 'old')
    post(s, 'api', 'user', 'hello')
  })
  edit(dir, (s) => transferMail(s, s.tasks[0]))
  edit(dir, (s) => {
    reserve([s.mail[0]], 'new')
    s.tasks[0].state = 'running'
    s.tasks[0].attempts.push({ id: 'new', state: 'running' })
  })
  const id = read(dir).mail[0].id
  const { FLEET_ROLE, FLEET_TURN } = process.env
  try {
    process.env.FLEET_ROLE = 'api'
    process.env.FLEET_TURN = 'old'
    assert.throws(() => readDelivery(dir, id), /Stale/)
    assert.throws(() => ack(dir, id), /Stale/)
    process.env.FLEET_TURN = 'new'
    assert.equal(readDelivery(dir, id).body, 'review')
    assert.throws(() => readDelivery(dir, read(dir).mail[1].id), /foreign/)
  } finally {
    if (FLEET_ROLE === undefined) delete process.env.FLEET_ROLE
    else process.env.FLEET_ROLE = FLEET_ROLE
    if (FLEET_TURN === undefined) delete process.env.FLEET_TURN
    else process.env.FLEET_TURN = FLEET_TURN
  }
  assert.throws(
    () =>
      edit(dir, (s) => {
        s.mail[0].turn = 'old'
        confirm(s.mail[0], 'api')
      }),
    /another turn/,
  )
  edit(dir, (s) => confirm(s.mail[0], 'api'))
  assert.deepEqual(read(dir).mail[0].previousTurns, ['old'])
  assert.deepEqual(
    query((db) =>
      db
        .prepare('SELECT consumer,status FROM deliveries WHERE consumer IS NOT NULL ORDER BY consumer_generation')
        .all()
        .map((r) => [r.consumer, r.status]),
    ),
    [
      ['old', 'fenced'],
      ['new', 'acknowledged'],
    ],
  )
  const [taken] = inbox(dir, { take: true })
  assert.equal(taken.body, 'hello')
  assert.deepEqual(inbox(dir, { take: true }), [])
  const receipt = ack(dir, taken.id)
  const revision = loadRun(dir).revision
  assert.deepEqual(ack(dir, taken.id), receipt)
  assert.equal(loadRun(dir).revision, revision)
})

test('nested lifecycle failures only roll back to their savepoint', (t) => {
  const dir = create(fs.realpathSync(repo(t).tmp))
  transaction((db) => {
    db.exec('UPDATE runs SET revision=2')
    assert.throws(
      () =>
        runLifecycleWriteTransaction(db, 'inner', () => {
          db.exec('UPDATE runs SET revision=3')
          throw Error('cancel')
        }),
      /cancel/,
    )
    assert.ok(db.isTransaction)
  })
  assert.equal(loadRun(dir).revision, 2)
})

test('profile settings ignore JSON and keep simultaneous chat and notification changes', async (t) => {
  repo(t)
  const home = path.dirname(databaseFile())
  fs.mkdirSync(home, { recursive: true })
  const legacy = path.join(home, 'settings.json')
  const old = '{"chatPermissions":"auto","notify":{"channel":"command","target":"old"}}'
  fs.writeFileSync(legacy, old)
  assert.deepEqual(settings(), {})
  assert.equal(fs.existsSync(databaseFile()), false)
  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  const store = new URL('../src/store/settings.ts', import.meta.url)
  await Promise.all(
    ["s.chatPermissions='ask'", "s.notify={events:['decision']}"].map((change) =>
      promisify(execFile)(process.execPath, [
        '--input-type=module',
        '-e',
        `import {update} from '${store.href}';update(s=>{${change}})`,
      ]),
    ),
  )
  const expected = { chatPermissions: 'ask', notify: { events: ['decision'] } }
  assert.deepEqual(settings(), expected)
  assert.throws(
    () =>
      update((s) => {
        delete s.notify
        throw Error('cancelled')
      }),
    /cancelled/,
  )
  assert.deepEqual(settings(), expected)
  assert.equal(fs.readFileSync(legacy, 'utf8'), old)
  fs.chmodSync(databaseFile(), 0o644)
  assert.throws(() => settings(), /unsafe Fleet database/)
  assert.throws(
    () =>
      update((s) => {
        s.chatPermissions = 'auto'
      }),
    /unsafe Fleet database/,
  )
})

test('simultaneous first writers publish one complete schema and preserve every Run', async (t) => {
  const tmp = fs.realpathSync(repo(t).tmp)
  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  const store = new URL('../src/store/store.ts', import.meta.url)
  const names = ['one', 'two', 'three', 'four']
  const dirs = names.map(() => path.join(tmp, generateId('run')))
  await Promise.all(
    names.map((name, index) => {
      const dir = dirs[index]
      const program =
        "import {save} from '" +
        store.href +
        "';save(process.argv[1],{root:process.argv[3],name:process.argv[2],tasks:[],audits:[]})"
      return promisify(execFile)(process.execPath, ['--input-type=module', '-e', program, dir, name, tmp])
    }),
  )
  assert.deepEqual(
    dirs.map((dir) => read(dir).name),
    names,
  )
  assert.equal(
    query((db) => db.prepare('SELECT count(*) AS n FROM workspace_roots').get()?.n),
    1,
  )
  assert.deepEqual(
    fs.readdirSync(path.dirname(databaseFile())).filter((f) => f.includes('init_')),
    [],
  )
  fs.chmodSync(databaseFile(), 0o644)
  assert.throws(() => read(dirs[0]), /unsafe Fleet database/)
})

test('a rejected launch leaves its name free for retry', (t) => {
  const tmp = fs.realpathSync(repo(t).tmp)
  const dir = path.join(tmp, generateId('run'))
  const state = emptyRun(tmp, 'retry')
  transaction((db) =>
    db.exec("CREATE TRIGGER reject BEFORE INSERT ON runs BEGIN SELECT RAISE(ABORT,'reject launch'); END"),
  )
  assert.throws(() => save(dir, state), /reject launch/)
  assert.equal(fs.existsSync(dir), false)
  assert.equal(
    query((db) =>
      db
        .prepare(
          'SELECT 1 FROM workspace_roots UNION ALL SELECT 1 FROM workspaces UNION ALL SELECT 1 FROM project_sources',
        )
        .get(),
    ),
    undefined,
  )
  transaction((db) => db.exec('DROP TRIGGER reject'))
  save(dir, state)
  assert.equal(read(dir).name, 'retry')
})

test('a retry reads the indexed receipt without replaying effects or updating the Run', async (t) => {
  const { send } = await import('../src/runtime/orchestration/leader.ts')
  const dir = create(fs.realpathSync(repo(t).tmp))
  const args = { key: 'one', payload: '{"grant":true}', priority: 'urgent', threadId: 'issue-7' }
  const original = send(dir, 'api', 'run', args)
  const before = loadRun(dir)
  assert.deepEqual(send(dir, 'api', 'run', args), { ...before.state.mail[0], duplicate: true })
  assert.throws(() => send(dir, 'api', 'run', { ...args, payload: '{"grant":false}' }), /different event/)
  assert.deepEqual(loadRun(dir), before)
  const { MAIL_PRIORITY_ORDER_SQL } = await import('../src/store/db/messages/message-priority-order.ts')
  query((db) => {
    const plan = db
      .prepare(
        'EXPLAIN QUERY PLAN SELECT id FROM messages WHERE run_id=? AND to_handle=? ORDER BY ' +
          MAIL_PRIORITY_ORDER_SQL +
          ' LIMIT 10',
      )
      .all(before.id, 'api')
    assert.ok(plan.some((r) => String(r.detail).includes('idx_run_priority')))
    assert.ok(!plan.some((r) => String(r.detail).includes('TEMP B-TREE')))
    assert.equal(db.prepare('SELECT message_id FROM mutation_receipts').get()?.message_id, original.id)
  })
})

test('CLI batches receipts atomically and takes the next page in the same revision', (t) => {
  const r = repo(t)
  r.init()
  const dir = r.runDir()
  const ids = edit(dir, (s) => Array.from({ length: 54 }, (_, i) => post(s, 'api', 'user', 'item ' + i).id))
  const foreign = edit(dir, (s) => post(s, 'user', 'api', 'wrong owner').id)
  const revision = () => loadRun(dir, 'none').revision
  const before = revision()
  r.fail('inbox', '--take', '--ack', ids[0], '--ack', foreign)
  r.fail('ack', ids[0], ids[0])
  r.fail('inbox', '--ack', ids[0])
  assert.equal(revision(), before)
  const page = r.call('inbox', '--take', '--ack', ids[0], '--ack', ids[1])
  assert.deepEqual(
    page.map((m: any) => m.id),
    ids.slice(2, 52),
  )
  assert.equal(revision(), before + 1)
  const result = r.call('ack', ids[3], ids[0], ids[2])
  assert.deepEqual(
    result.map((m: any) => m.id),
    [ids[3], ids[0], ids[2]],
  )
  assert.ok(result.every((m: any) => m.ack.by === 'user'))
  assert.equal(revision(), before + 2)
  assert.deepEqual(r.call('ack', ids[3], ids[0], ids[2]), result)
  assert.equal(revision(), before + 2)
  assert.deepEqual(
    inbox(dir, { take: true }).map((m) => m.id),
    ids.slice(52),
  )
})

test('live leader takes belong to the active turn, even when exchanging receipts', (t) => {
  const dir = create(fs.realpathSync(repo(t).tmp))
  const [a, b] = edit(dir, (s) => {
    s.leader = {
      id: 'leader',
      agent: s.tasks[0].agent,
      goal: 'Coordinate',
      state: 'running',
      attempts: [{ id: 'turn-one', live: 'session' }],
    }
    return ['first', 'next'].map((body) => post(s, 'api', 'leader', body).id)
  })
  const previous = { ...process.env }
  try {
    process.env.FLEET_ROLE = 'leader'
    process.env.FLEET_TURN = 'session'
    assert.equal(inbox(dir, { take: true, limit: 1 })[0].turn, 'turn-one')
    assert.equal(readDelivery(dir, a).body, 'first')
    edit(dir, (s) => managedLeader(s).attempts.push({ id: 'turn-two', live: 'session' }))
    assert.equal(inbox(dir, { take: true, ack: [a] })[0].turn, 'turn-two')
    assert.equal(readDelivery(dir, b).body, 'next')
    assert.throws(() => readDelivery(dir, a), /foreign/)
  } finally {
    for (const name of ['FLEET_ROLE', 'FLEET_TURN']) {
      if (previous[name] === undefined) delete process.env[name]
      else process.env[name] = previous[name]
    }
  }
})

test('recreating a workspace isolates names and launch keys', (t) => {
  const home = path.join(fs.realpathSync(repo(t).tmp), 'runs')
  const old = create(home)
  const first = loadRun(old)
  edit(old, (s) => post(s, 'user', 'api', 'private history'))
  fs.renameSync(home, home + '.old')
  fs.mkdirSync(home)
  assert.equal(lookupLaunch({ home, root: home }, 'launch'), undefined)
  const fresh = create(home)
  assert.notEqual(loadRun(fresh).id, first.id)
  assert.equal(read(fresh).mail.length, 0)
  assert.equal(lookupLaunch({ home, root: home }, 'launch')?.name, 'demo')
  assert.throws(() => writeRun(fresh, first.state, first), /changed/)
  fs.renameSync(home, home + '.new')
  fs.renameSync(home + '.old', home)
  assert.equal(read(old).mail[0].body, 'private history')
})

test('a replaced Run cannot hide a surviving sibling or inherit its authority', (t) => {
  const home = path.join(fs.realpathSync(repo(t).tmp), 'runs')
  fs.mkdirSync(home)
  const bad = path.join(home, generateId('run'))
  save(bad, emptyRun(home, 'aaa'))
  const good = create(home)
  fs.rmdirSync(bad)
  fs.writeFileSync(bad, 'replaced')
  assert.equal(read(good).name, 'demo')
  assert.throws(() => read(bad), /Invalid Run directory/)
  fs.unlinkSync(bad)
  fs.symlinkSync(good, bad)
  assert.equal(lookupLaunch({ home, root: home }, 'launch')?.name, 'demo')
  assert.throws(() => read(bad), /Invalid Run directory/)
})

test('a retained reader and writer recheck the profile version at every transaction', (t) => {
  const tmp = fs.realpathSync(repo(t).tmp)
  const dir = create(tmp)
  const close = retainConnections()
  const other = new DatabaseSync(databaseFile())
  try {
    const inspect = () => read(dir).mail.map((m) => m.body)
    const send = (body: string) => edit(dir, (s) => post(s, 'user', 'api', body))
    const version = () => other.prepare('PRAGMA user_version').get()?.user_version
    send('before')
    assert.deepEqual(inspect(), ['before'])
    assert.equal(version(), schemaVersion)
    for (const unsupported of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 999]) {
      other.exec('PRAGMA user_version=' + unsupported)
      assert.throws(inspect, /Unknown Fleet database version/)
      assert.throws(
        () => transaction((db) => db.exec("UPDATE messages SET body='unsupported'")),
        /Unknown Fleet database version/,
      )
      assert.equal(version(), unsupported)
    }
    other.exec('PRAGMA user_version=' + schemaVersion)
    send('after')
    assert.deepEqual(inspect(), ['before', 'after'])
  } finally {
    other.close()
    close()
  }
})

test('reject an old profile without checkpointing its outstanding WAL on first write', (t) => {
  create(fs.realpathSync(repo(t).tmp))
  const file = databaseFile()
  const wal = file + '-wal'
  const db = new DatabaseSync(file)
  db.exec('PRAGMA user_version=19')
  // Reproduce a stopped host with committed changes still in the WAL.
  const original = fs.readFileSync(file)
  const pending = fs.readFileSync(wal)
  db.close()
  fs.writeFileSync(file, original)
  fs.writeFileSync(wal, pending, { mode: 0o600 })
  assert.throws(() => transaction(() => assert.fail('unexpected write')), /Unknown Fleet database version/)
  assert.throws(() => query(() => assert.fail('unexpected read')), /Unknown Fleet database version/)
  assert.throws(() => openSnapshot(file), /Unknown Fleet database version/)
  assert.ok(fs.readFileSync(file).equals(original))
  assert.ok(fs.readFileSync(wal).equals(pending))
})
