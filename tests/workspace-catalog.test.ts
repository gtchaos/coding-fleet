import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { DatabaseSync } from 'node:sqlite'
import { repo, testFolder } from './helpers.ts'
import { discoverWorkspace } from '../src/runtime/workspaces/discovery.ts'
import { addSource, saveWorkspace, selectWorkspace } from '../src/runtime/workspaces/catalog.ts'
import {
  catalog,
  beginCatalogEdit,
  createProject,
  applyGrouping,
  previewGrouping,
  updateProject,
  updateSource,
  updateWorkspace,
} from '../src/store/db/workspaces/catalog.ts'
import { databaseFile, transaction, query, schemaVersion } from '../src/store/db/orchestration-connection.ts'
import { application } from '../src/store/db/schema/upgrade.ts'
import { version16 } from '../src/store/db/schema/016-workspaces.ts'
import { snapshot, restore } from '../src/store/db/backups.ts'

const none = new Set<string>()
const discover = (dir: string) => discoverWorkspace(dir, none)
const request = (id: string) => ({ id, generation: beginCatalogEdit() })

test('concurrent first saves converge without a Project, discovery and browsing stay read only', async (t) => {
  const { cwd, env } = testFolder(t)
  const location = discover(cwd)
  assert.equal(catalog(), undefined)
  assert.equal(fs.existsSync(databaseFile()), false)
  const url = new URL('../src/runtime/workspaces/catalog.ts', import.meta.url)
  const save = (id: string) =>
    promisify(execFile)(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
    import {saveWorkspace} from '${url}'
    console.log(saveWorkspace(${JSON.stringify(request(id))},${JSON.stringify(location)},new Set()))
  `,
      ],
      { env },
    )
  const [a, b] = await Promise.all([save('a'), save('b')])
  assert.equal(a.stdout, b.stdout)
  assert.equal(saveWorkspace(request('a'), location, none), a.stdout.trim())
  const state = catalog()!
  assert.equal(state.projects.length, 0)
  assert.equal(state.sources.length, 1)
  assert.equal(state.workspaces.length, 1)
  assert.equal(state.roots.length, 1)
  assert.equal(state.workspaces[0].project_id, null)
  assert.equal(selectWorkspace(state.generation, a.stdout.trim(), location, none), state.roots[0].id)
  assert.throws(() => createProject(request('a'), 'reuse'), /already used/)
  fs.renameSync(cwd, cwd + '-old')
  fs.mkdirSync(cwd)
  assert.throws(() => saveWorkspace(request('new'), location, none), /changed/)
  assert.throws(() => selectWorkspace(state.generation, a.stdout.trim(), discover(cwd), none), /changed/)
  assert.notEqual(saveWorkspace(request('new'), discover(cwd), none), a.stdout.trim())
})

test('a failure recording the request rolls back the root, workspace and source together', (t) => {
  const { cwd } = testFolder(t)
  const first = request('first')
  const location = discover(cwd)
  transaction((db) =>
    db.exec("CREATE TRIGGER stop BEFORE INSERT ON catalog_requests BEGIN SELECT RAISE(ABORT,'stop'); END"),
  )
  const empty = catalog()
  assert.throws(() => saveWorkspace(first, location, none), /stop/)
  assert.deepEqual(catalog(), empty)
  transaction((db) => db.exec('DROP TRIGGER stop'))
  assert.throws(() => saveWorkspace(first, location, new Set([location.root.path])), /reserved/)
  saveWorkspace(first, location, none)
  assert.equal(catalog()!.roots.length, 1)
  assert.throws(() => transaction((db) => db.exec("UPDATE workspaces SET primary_root='missing'")), /FOREIGN KEY/)
  assert.throws(() => transaction((db) => db.exec("UPDATE workspace_roots SET git_path='invalid'")), /CHECK/)
})

test('moving a repository during checkout selection preserves both roots and removing a Project only ungroups', (t) => {
  const { cwd, tmp, git } = repo(t)
  const a = createProject(request('a'), 'A')
  const b = createProject(request('b'), 'B')
  const sibling = path.join(tmp, 'other')
  git(cwd, 'worktree', 'add', '--detach', sibling)
  const first = saveWorkspace(request('keep'), discover(sibling), none, a)
  const state = catalog()!
  const source = String(state.sources[0].id)
  assert.equal(state.sources[0].main_path, fs.realpathSync(cwd))
  assert.throws(() => updateProject(request('invalid'), b, 0, 'B', source), /FOREIGN KEY/)
  updateProject(request('default'), a, 1, 'A', source)
  const move = previewGrouping({ action: 'move', source, to: b })
  updateWorkspace(request('pin'), first, 0, { name: 'Review', pinned: true, hidden: false, project: a })
  assert.throws(() => applyGrouping(request('old-move'), move), /Preview again/)
  const selected = discover(cwd)
  const stale = previewGrouping({ action: 'remove', project: a })
  applyGrouping(request('move'), previewGrouping({ action: 'move', source, to: b }))
  assert.throws(() => applyGrouping(request('stale'), stale), /Preview again/)
  const second = saveWorkspace(request('second'), selected, none, a)
  assert.notEqual(first, second)
  const both = catalog()!
  assert.equal(both.sources.length, 1)
  assert.equal(both.sources[0].project_id, b)
  assert.equal(both.projects.find((row) => row.id === a)!.default_source, null)
  assert.ok(both.workspaces.every((row) => row.project_id === a))
  assert.equal(both.roots.length, 2)
  applyGrouping(request('detach'), previewGrouping({ action: 'move', source, to: null }))
  const remove = previewGrouping({ action: 'remove', project: a })
  assert.equal(remove.workspaces.length, 2)
  applyGrouping(request('remove'), remove)
  const after = catalog()!
  assert.deepEqual(after.roots, both.roots)
  assert.ok(after.workspaces.every((row) => row.project_id === null))
  assert.equal(after.sources[0].project_id, null)
  assert.equal(git(sibling, 'rev-parse', 'HEAD'), git(cwd, 'rev-parse', 'HEAD'))
})

test('restoring a matching snapshot preserves catalog references and rejects stale views and consumed requests', async (t) => {
  const { cwd } = repo(t)
  const project = createProject(request('project'), 'Fleet')
  const location = discover(cwd)
  const id = saveWorkspace(request('save'), location, none, project)
  updateProject(request('default'), project, 1, 'Fleet', String(catalog()!.sources[0].id))
  const before = catalog()!
  const saved = await snapshot('manual')
  const edit = request('edit')
  const settings = { name: 'changed', pinned: true, hidden: true, project: null }
  updateWorkspace(edit, id, 0, settings)
  assert.equal(catalog()!.workspaces[0].hidden, 1)
  assert.throws(() => updateWorkspace(request('again'), id, 0, settings), /changed/)
  applyGrouping(request('remove'), previewGrouping({ action: 'remove', project }))
  await restore(saved!.id, new AbortController().signal)
  const after = catalog()!
  assert.notEqual(after.generation, before.generation)
  assert.deepEqual(after, { ...before, generation: after.generation })
  assert.throws(() => selectWorkspace(before.generation, id, location, none), /catalog changed/)
  assert.throws(() => updateWorkspace({ ...edit, id: 'unused' }, id, 0, settings), /catalog changed/)
  assert.throws(() => updateWorkspace(request('edit'), id, 0, settings), /already used/)
  assert.equal(selectWorkspace(after.generation, id, location, none), before.roots[0].id)
  assert.equal(
    query((db) => db.prepare('PRAGMA foreign_key_check').get()),
    undefined,
  )
})

test('opening v15 adds an empty catalog without adopting existing work', (t) => {
  testFolder(t)
  const file = databaseFile()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const db = new DatabaseSync(file)
  fs.chmodSync(file, 0o600)
  db.exec(version16.source)
  db.exec('PRAGMA application_id=' + application + '; PRAGMA user_version=15; PRAGMA journal_mode=WAL')
  db.exec(`INSERT INTO conversations(id,workspace,owner,route,native_scope) VALUES('c','project','owner','route','scope');
    INSERT INTO conversation_items(id,conversation_id,kind,body,caller,request_id) VALUES('i','c','first','saved','owner','first')`)
  db.close()
  assert.equal(catalog()!.roots.length, 0)
  assert.equal(
    query((db) => db.prepare("SELECT body FROM conversation_items WHERE id='i'").get()?.body),
    'saved',
  )
  assert.equal(
    query((db) => db.prepare('PRAGMA user_version').get()?.user_version),
    schemaVersion,
  )
})

test('adding a source sets future defaults without allocating a workspace or moving another Project’s source', (t) => {
  const { cwd } = repo(t)
  const project = createProject(request('project'), 'Web')
  const other = createProject(request('other'), 'Other')
  const location = discover(cwd)
  const source = addSource(request('add'), location, none, project)
  assert.throws(() => addSource(request('duplicate'), location, none, other), /move first/)
  const settings = { name: 'API', included: false, baseRef: 'HEAD', remote: null }
  assert.throws(
    () => updateSource(request('url'), source, 0, { ...settings, remote: 'https://example.org/repo' }),
    /remote name/,
  )
  updateSource(request('settings'), source, 0, settings)
  assert.equal(
    updateSource(request('settings'), source, 0, { remote: null, baseRef: 'HEAD', included: false, name: 'API' }),
    source,
  )
  assert.throws(() => updateSource(request('stale'), source, 0, settings), /Source changed/)
  const state = catalog()!
  assert.equal(state.workspaces.length, 0)
  assert.equal(state.sources[0].included, 0)
  assert.equal(state.sources[0].base_ref, 'HEAD')
  assert.equal(state.sources[0].project_id, project)
  saveWorkspace(request('save'), location, none)
  assert.equal(catalog()!.roots[0].source_id, source)
})
