import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { testFolder } from './helpers.ts'
import { application, schemaVersion, upgradeOnOpen, type Schema } from '../src/store/db/schema/upgrade.ts'
import { version14 } from '../src/store/db/schema/014-remote-source.ts'
import { version15 } from '../src/store/db/schema/015-native-attachments.ts'
import { catalogTables, version16 } from '../src/store/db/schema/016-workspaces.ts'
import { version17 } from '../src/store/db/schema/017-creations.ts'
import { version18 } from '../src/store/db/schema/018-run-sources.ts'
import { version19 } from '../src/store/db/schema/019-run-directories.ts'
import { ownershipSQL, version20 } from '../src/store/db/schema/020-workspace-ownership.ts'
import { restoreRows } from '../src/store/db/backups.ts'
import { deletedTable } from '../src/store/db/schema/optional.ts'
import { runLifecycleWriteTransaction } from '../src/store/db/lifecycle-transition.ts'

const plan: Schema = {
  current: ownershipSQL,
  steps: [version14, version15, version16, version17, version18, version19, version20],
}

function fixture(t: TestContext, version = 19) {
  const { tmp } = testFolder(t)
  const file = path.join(tmp, 'profile.db')
  function inspect<T>(read: (db: DatabaseSync) => T) {
    const db = new DatabaseSync(file)
    try {
      return read(db)
    } finally {
      db.close()
    }
  }
  inspect((db) => {
    db.exec(plan.steps.find((step) => step.version === version + 1)!.source)
    db.exec(`PRAGMA application_id=${application}; PRAGMA user_version=${version}; PRAGMA journal_mode=WAL`)
  })
  function open(schema = plan) {
    const reader = new DatabaseSync(file, { readOnly: true })
    try {
      upgradeOnOpen(
        reader,
        () => {
          const db = new DatabaseSync(file)
          db.exec('PRAGMA trusted_schema=OFF')
          return db
        },
        schema,
      )
    } finally {
      reader.close()
    }
  }
  return { file, inspect, open }
}

function seed(db: DatabaseSync) {
  const scope = JSON.stringify(['/offline/a', 'original', '/shared/fleet-node', true])
  const add = db.prepare('INSERT INTO conversations(id,workspace,owner,paused) VALUES(?,?,?,?)')
  add.run('one', scope, 'owner', 1)
  add.run('two', scope, 'peer', 0)
  add.run('replacement', JSON.stringify(['/offline/a', 'different', '/before-git', false]), 'owner', 0)
  const home = JSON.stringify(['/shared/fleet-node', 'home identity'])
  const run =
    db.prepare(`INSERT INTO runs(id,name,home,directory,updated_at,metadata,launch_key,launch_request,data_key)
    VALUES(?,?,?,'directory','now',?,?,?,?)`)
  for (const [id, root] of [
    ['a', '/offline/a'],
    ['second', '/offline/a'],
    ['b', '/offline/b'],
  ]) {
    run.run(
      id,
      id,
      home,
      JSON.stringify({ root, audits: [{ id: 'audit' }], leader: { gate: 'review', attempts: [{ id: 'latest' }] } }),
      id,
      'original ' + id,
      id,
    )
  }
  run.run(
    'older',
    'legacy',
    '/shared/fleet-node',
    JSON.stringify({ root: '/offline/a' }),
    'old',
    'legacy receipt',
    null,
  )
  db.exec(`
    ${deletedTable};
    INSERT INTO deleted_launches VALUES('/shared/fleet-node','deleted');
    INSERT INTO conversation_items(id,conversation_id,kind,body,caller,request_id,run_id)
      VALUES('link','one','work','goal','owner','launch','a'),('queued','two','send','waiting','peer','input',NULL);
    INSERT INTO automations(id,conversation_id,instruction,destination) VALUES('rule','one','keep','current');
    UPDATE runs SET history_count=1 WHERE id='a';
    INSERT INTO leader_history VALUES('a',0,'{"id":"previous"}');
    INSERT INTO archived_runs VALUES('older','yesterday');
    INSERT INTO tasks VALUES('task','a','api',0,'pending','{}');
    INSERT INTO messages(id,run_id,from_handle,to_handle,body,type,runtime_fields,created_at)
      VALUES('mail','a','user','api','queued','message','{}','today');
    INSERT INTO mutation_receipts VALUES('caller','request','send','hash','mail','today');
    INSERT INTO deliveries(id,run_id,mailbox_handle,message_id,consumer_generation,phase) VALUES('delivery','a','api','mail',1,'queued');
    INSERT INTO project_sources(id,name,kind,path,identity) VALUES('src','folder','folder','/kept','physical');
    BEGIN;
    INSERT INTO workspaces(id,name,primary_root) VALUES('kept','existing','here');
    INSERT INTO workspace_roots(id,workspace_id,source_id,kind,path,identity,source_path,source_identity)
      VALUES('here','kept','src','folder','/kept','physical','/kept','physical');
    INSERT INTO workspace_folders(id,workspace_id,root_id) VALUES('existing-link','kept','here');
    COMMIT;
  `)
}

test('ownership rebuild keeps existing evidence and assigns provisional origins without opening any checkout', (t) => {
  const { inspect, open } = fixture(t)
  const tables = [
    'conversations',
    'runs',
    'conversation_items',
    'automations',
    'leader_history',
    'archived_runs',
    'tasks',
    'messages',
    'mutation_receipts',
    'deliveries',
    'deleted_launches',
    'catalog_state',
  ]
  const old = inspect((db) => {
    seed(db)
    return tables.map((table) => ({ table, rows: db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all() }))
  })
  open()
  open()
  inspect((db) => {
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 20)
    assert.equal(db.prepare('PRAGMA foreign_key_check').get(), undefined)
    for (const { table, rows } of old) {
      const columns = Object.keys(rows[0]).join(',')
      assert.deepEqual(db.prepare(`SELECT ${columns} FROM ${table} ORDER BY rowid`).all(), rows, table)
    }
    const roots = db.prepare('SELECT * FROM workspace_roots').all()
    assert.equal(db.prepare('SELECT root_id FROM workspace_folders').get()?.root_id, 'here')
    const pendingFolder = roots.find((r) => r.kind === 'folder' && r.status === 'unverified')!
    assert.throws(
      () =>
        db
          .prepare("INSERT INTO workspace_folders(id,workspace_id,root_id) VALUES('invalid','kept',?)")
          .run(pendingFolder.id),
      /FOREIGN KEY/,
    )
    assert.equal(roots.filter((r) => r.status === 'unverified').length, 6)
    assert.deepEqual(
      roots.filter((r) => r.status === 'current').map((r) => r.id),
      ['here'],
    )
    assert.equal(db.prepare('SELECT count(*) n FROM workspaces WHERE primary_root IS NULL').get()?.n, 6)
    const chats = db.prepare('SELECT origin_root_id FROM conversations WHERE id=?')
    const chat = chats.get('one')!.origin_root_id
    assert.equal(chats.get('two')?.origin_root_id, chat)
    assert.notEqual(chats.get('replacement')?.origin_root_id, chat)
    const owners = db.prepare('SELECT origin_root_id FROM runs').all()
    assert.equal(new Set([chat, ...owners.map((row) => row.origin_root_id)]).size, 5)
    assert.equal(db.prepare('SELECT identity FROM workspace_roots WHERE id=?').get(chat)?.identity, 'original')
    assert.equal(
      db
        .prepare(
          "SELECT 1 FROM workspace_roots WHERE reason='Run origin' AND (identity IS NOT NULL OR kind IS NOT NULL)",
        )
        .get(),
      undefined,
    )
    assert.throws(() => db.exec("UPDATE runs SET workspace_id='kept' WHERE id='a'"), /FOREIGN KEY/)
  })
  assert.equal(schemaVersion, 19)
})

test('a skipped upgrade preserves the parent origin and ordered task sources through the rebuild', (t) => {
  const { inspect, open } = fixture(t, 17)
  const project = {
    parent: '/parent',
    branch: 'fleet/task',
    identity: 'task',
    members: ['web', 'api'].map((name) => ({
      name,
      source: '/parent/' + name,
      checkout: '/task/' + name,
      identity: 'id-' + name,
      base: 'a'.repeat(40),
    })),
  }
  inspect((db) =>
    db
      .prepare(
        "INSERT INTO runs(id,name,home,directory,updated_at,metadata) VALUES('run','demo','/offline','id','now',?)",
      )
      .run(JSON.stringify({ root: '/task', project })),
  )
  open()
  inspect((db) => {
    assert.equal(db.prepare('SELECT path FROM workspace_roots').get()?.path, project.parent)
    assert.equal(db.prepare('SELECT path FROM run_task_folders').get()?.path, '/task')
    assert.deepEqual(
      db
        .prepare('SELECT name FROM run_sources ORDER BY ordinal')
        .all()
        .map((r) => r.name),
      ['web', 'api'],
    )
  })
})

test('invalid origin evidence and broken references roll back the entire rebuild before retry', (t) => {
  const { inspect, open } = fixture(t)
  inspect((db) => {
    seed(db)
    db.exec("UPDATE conversations SET workspace='[]' WHERE id='one'")
  })
  assert.throws(() => open(), /Invalid Conversation workspace evidence/)
  inspect((db) => {
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 19)
    db.exec("UPDATE conversations SET workspace=(SELECT workspace FROM conversations WHERE id='two') WHERE id='one'")
  })
  const broken = {
    ...version20,
    apply(db: DatabaseSync) {
      version20.apply(db)
      db.exec("UPDATE runs SET workspace_id='wrong'")
    },
  }
  assert.throws(() => open({ ...plan, steps: [...plan.steps.slice(0, -1), broken] }), /foreign keys/)
  inspect((db) => {
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 19)
    assert.equal(db.prepare('SELECT count(*) n FROM workspace_roots').get()?.n, 1)
    assert.equal(db.prepare('SELECT count(*) n FROM leader_history').get()?.n, 1)
    assert.equal(db.prepare("SELECT run_id FROM conversation_items WHERE id='link'").get()?.run_id, 'a')
  })
  open()
})

test('workspace ownership allows sibling names and retries, and enforces one namespace across member roots', (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(ownershipSQL)
  version20.verify(db)
  const commit = (sql: string) => runLifecycleWriteTransaction(db, 'test_ownership', () => db.exec(sql))
  commit(`
    INSERT INTO project_sources(id,name,kind,path,identity) VALUES
      ('git','main','git','/common','shared'),('docs','docs','folder','/docs','other');
    INSERT INTO workspaces(id,name,primary_root) VALUES ('one','one','a'),('two','two','b');
    INSERT INTO workspace_roots(id,workspace_id,source_id,kind,path,identity,git_path,git_identity,
      common_path,common_identity,source_path,source_identity) VALUES
      ('a','one','git','git','/a','a','/common/a','a','/common','shared','/common','shared'),
      ('b','two','git','git','/b','b','/common/b','b','/common','shared','/common','shared');
    INSERT INTO workspace_roots(id,workspace_id,source_id,kind,path,identity,source_path,source_identity)
      VALUES ('c','one','docs','folder','/docs','other','/docs','other');
  `)
  const create = db.prepare(`INSERT INTO runs(id,data_key,home,name,directory,updated_at,metadata,
    workspace_id,origin_root_id,launch_key,launch_request)
    VALUES(?,?,'/common/fleet-node',?,'dir','today','{}',?,?,?,'goal')`)
  function add(id: string, workspace: string, root: string, name = 'fix-login', key = 'request') {
    create.run(id, id, name, workspace, root, key)
  }
  db.exec("INSERT INTO workspace_folders(id,workspace_id,root_id) VALUES('link','two','c')")
  assert.throws(
    () => commit("UPDATE workspace_roots SET status='retired',reason='replaced',retired_at='now' WHERE id='c'"),
    /FOREIGN KEY/,
  )
  add('first', 'one', 'a')
  add('second', 'two', 'b')
  const consume = db.prepare(
    "INSERT INTO deleted_launches(home,launch_key,workspace_id) VALUES('/common/fleet-node','spent',?)",
  )
  consume.run('one')
  consume.run('two')
  assert.throws(() => consume.run('one'), /UNIQUE/)
  consume.run(null)
  assert.throws(() => consume.run(null), /UNIQUE/)
  assert.throws(() => add('invalid', 'one', 'b', 'new', 'new'), /FOREIGN KEY/)
  assert.throws(() => add('same-name', 'one', 'c', 'fix-login', 'new'), /runs.name/)
  assert.throws(() => add('same-key', 'one', 'c', 'new'), /runs.launch_key/)
  assert.throws(() => db.exec("UPDATE workspace_roots SET git_path='/new' WHERE id='a'"), /evidence changed/)
  assert.throws(() => commit("UPDATE workspaces SET primary_root=NULL WHERE id='one'"), /FOREIGN KEY/)
  assert.throws(() => commit("UPDATE workspaces SET primary_root='a' WHERE id='two'"), /FOREIGN KEY/)
  assert.throws(
    () => commit("UPDATE workspace_roots SET status='retired',reason='replaced',retired_at='now' WHERE id='a'"),
    /FOREIGN KEY/,
  )
  commit(`
    UPDATE workspaces SET primary_root='c' WHERE id='one';
    UPDATE workspace_roots SET status='retired',reason='replaced',retired_at='now' WHERE id='a';
  `)
  assert.throws(
    () => db.exec("UPDATE workspace_roots SET status='current',retired_at=NULL WHERE id='a'"),
    /evidence changed/,
  )
  assert.equal(db.prepare('PRAGMA foreign_key_check').get(), undefined)
})

test('a missing catalog generation cannot commit a profile that will fail its next open', (t) => {
  const { open, inspect } = fixture(t)
  inspect((db) => db.exec('DELETE FROM catalog_state'))
  assert.throws(() => open(), /Unexpected Fleet schema for workspace catalog/)
  inspect((db) => {
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 19)
    db.exec("INSERT INTO catalog_state VALUES(1,'repaired')")
  })
  open()
})

test('matching snapshots restore current and provisional roots without inserting generated fields', (t) => {
  const { file, inspect, open } = fixture(t)
  inspect(seed)
  open()
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec('PRAGMA trusted_schema=OFF')
  db.exec(ownershipSQL)
  db.prepare('ATTACH DATABASE ? AS saved').run(file)
  runLifecycleWriteTransaction(db, 'restore', () => {
    db.exec('PRAGMA defer_foreign_keys=ON; DELETE FROM catalog_state')
    for (const name of [...catalogTables, 'runs', 'conversations', 'deleted_launches']) {
      restoreRows(db, name, false)
      assert.deepEqual(
        db.prepare('SELECT * FROM main.' + name + ' ORDER BY 1').all(),
        db.prepare('SELECT * FROM saved.' + name + ' ORDER BY 1').all(),
        name,
      )
    }
    assert.equal(db.prepare('PRAGMA main.foreign_key_check').get(), undefined)
  })
})
