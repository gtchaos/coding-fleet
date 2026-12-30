import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  application,
  checkVersion,
  minimumVersion,
  schemaVersion,
  upgradeOnOpen,
  type Schema,
} from '../src/store/db/schema/upgrade.ts'

// Exercise future steps without assigning a real version or changing the Fleet schema.
const base = 'CREATE TABLE owner(id INTEGER PRIMARY KEY) STRICT;'
const middle = base + 'CREATE TABLE item(id INTEGER PRIMARY KEY REFERENCES owner(id)) STRICT;'
const schema: Schema = {
  current: middle + 'CREATE INDEX item_lookup ON item(id);',
  steps: [
    {
      version: minimumVersion + 1,
      source: base,
      apply(db) {
        db.exec(
          'CREATE TABLE item(id INTEGER PRIMARY KEY REFERENCES owner(id)) STRICT; INSERT INTO item SELECT id FROM owner',
        )
      },
    },
    {
      version: minimumVersion + 2,
      source: middle,
      apply(db) {
        db.exec('CREATE INDEX item_lookup ON item(id)')
      },
    },
  ],
}
function fixture(t: test.TestContext) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'fleet-upgrade-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = path.join(root, 'profile.db')
  const db = new DatabaseSync(file)
  db.exec(
    base + 'PRAGMA journal_mode=WAL; PRAGMA application_id=' + application + ';PRAGMA user_version=' + minimumVersion,
  )
  db.exec('INSERT INTO owner VALUES (42)')
  const main = readFileSync(file)
  const wal = readFileSync(file + '-wal')
  db.close()
  writeFileSync(file, main)
  writeFileSync(file + '-wal', wal)
  return file
}
function open(file: string, plan = schema, setup?: (db: DatabaseSync) => void) {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    upgradeOnOpen(
      db,
      () => {
        const writer = new DatabaseSync(file)
        writer.exec('PRAGMA busy_timeout=10000;PRAGMA trusted_schema=OFF')
        setup?.(writer)
        return writer
      },
      plan,
    )
  } finally {
    db.close()
  }
}
function inspect(file: string, complete: boolean) {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, minimumVersion + (complete ? 2 : 0))
    assert.equal(db.prepare('SELECT id FROM owner').get()?.id, 42)
    if (complete) {
      assert.equal(db.prepare('SELECT id FROM item INDEXED BY item_lookup').get()?.id, 42)
    } else assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='item'").get(), undefined)
  } finally {
    db.close()
  }
}
test('the next unsupported version is refused without opening a writer', (t) => {
  const file = fixture(t)
  const future = new DatabaseSync(file)
  try {
    future.exec('PRAGMA user_version=' + (schemaVersion + 1))
    assert.throws(() => checkVersion(future), /Unknown Fleet database version/)
    assert.throws(() => upgradeOnOpen(future, () => assert.fail('unexpected write')), /Unknown Fleet database version/)
    assert.equal(future.prepare('PRAGMA user_version').get()?.user_version, schemaVersion + 1)
  } finally {
    future.close()
  }
})

test('a read open upgrades committed WAL rows once and rereads the version after election', (t) => {
  const file = fixture(t)
  open(file, schema, () => open(file))
  inspect(file, true)
  open(file, schema, () => assert.fail('opened another writer'))
})
test('a version on the wrong schema cannot open a writer or checkpoint the WAL', (t) => {
  const file = fixture(t)
  const main = readFileSync(file)
  const wal = readFileSync(file + '-wal')
  const steps = [{ ...schema.steps[0], source: middle }, schema.steps[1]]
  assert.throws(() => open(file, { ...schema, steps }, () => assert.fail('opened a writer')), /Unexpected Fleet schema/)
  assert.deepEqual(readFileSync(file), main)
  assert.deepEqual(readFileSync(file + '-wal'), wal)
})
test('step errors, invalid layouts, foreign keys and a full database roll back all steps before retry', (t) => {
  for (const failure of ['step', 'layout', 'reference', 'full']) {
    const file = fixture(t)
    const steps = [
      schema.steps[0],
      {
        ...schema.steps[1],
        apply(db: DatabaseSync) {
          assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, minimumVersion)
          if (failure === 'step') throw Error('step failed')
          if (failure === 'layout') return
          if (failure === 'reference') db.exec('PRAGMA defer_foreign_keys=ON;INSERT INTO item VALUES (999)')
          if (failure === 'full')
            db.exec('CREATE TABLE overflow(b BLOB); INSERT INTO overflow VALUES(zeroblob(500000))')
          schema.steps[1].apply(db)
        },
      },
    ]
    assert.throws(
      () =>
        open(file, { ...schema, steps }, (db) => {
          if (failure === 'full') db.exec('PRAGMA max_page_count=8')
        }),
      /step failed|Unexpected Fleet schema|foreign keys|disk is full/,
    )
    inspect(file, false)
    open(file)
    inspect(file, true)
  }
})
test('process loss before or after upgrade commit leaves one complete version', async (t) => {
  for (const committed of [false, true]) {
    const file = fixture(t)
    const mod = new URL('../src/store/db/schema/upgrade.ts', import.meta.url)
    const child = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
 import { DatabaseSync } from 'node:sqlite'
 import { upgradeOnOpen } from '${mod.href}'
 const file=process.argv[1]
 const db=new DatabaseSync(file,{readOnly:true})
 const plan=${JSON.stringify(schema)}
 plan.steps[0].apply=db=>db.exec('CREATE TABLE item(id INTEGER PRIMARY KEY REFERENCES owner(id)) STRICT; INSERT INTO item SELECT id FROM owner')
 plan.steps[1].apply=db=>{
 db.exec('CREATE INDEX item_lookup ON item(id)')
 if(!${committed})process.exit(23)
 }
 upgradeOnOpen(db,()=>new DatabaseSync(file),plan)
 process.exit(24)
 `,
        file,
      ],
      { stdio: ['ignore', 'ignore', 'inherit'] },
    )
    const [code] = await once(child, 'exit')
    assert.equal(code, committed ? 24 : 23)
    inspect(file, committed)
    open(file)
    inspect(file, true)
  }
})

test('a rebuild waits for a separate database owner and retries on next open', async (t) => {
  const file = fixture(t)
  const steps = [{ ...schema.steps[0], rebuild: true as const }, schema.steps[1]]
  const other = spawn(process.execPath, [
    '--input-type=module',
    '-e',
    `
   import { DatabaseSync } from 'node:sqlite'
   const db=new DatabaseSync(process.argv[1],{readOnly:true})
   console.log(db.prepare('SELECT id FROM owner').get().id)
   process.stdin.resume()
 `,
    file,
  ])
  try {
    await once(other.stdout, 'data')
    assert.throws(() => open(file, { ...schema, steps }), new RegExp('Close Fleet processes .*' + other.pid))
    inspect(file, false)
  } finally {
    const closed = once(other, 'exit')
    other.stdin.end()
    await closed
  }
  open(file, { ...schema, steps })
  inspect(file, true)
})
