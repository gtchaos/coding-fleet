import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { repo, testFolder } from './helpers.ts'
import { workspace } from '../src/store/workspace.ts'
import { beginCatalogEdit } from '../src/store/db/workspaces/catalog.ts'
import { saveWorkspace } from '../src/runtime/workspaces/catalog.ts'
import { discoverWorkspace } from '../src/runtime/workspaces/discovery.ts'
import { admitFile } from '../src/runtime/workspaces/files.ts'
import { repository } from '../src/runtime/orchestration/remote-code.ts'

function register(dir: string) {
  saveWorkspace({ id: dir, generation: beginCatalogEdit() }, discoverWorkspace(dir, new Set()), new Set())
}

test('file admission separates sibling and nested targets and distinguishes links from their entries', (t) => {
  const r = testFolder(t)
  const ws = workspace(r.cwd)
  const sibling = ws.root + '-other'
  const nested = path.join(ws.root, 'child')
  for (const dir of [sibling, nested]) {
    fs.mkdirSync(dir)
    fs.writeFileSync(path.join(dir, 'body'), 'private')
    register(dir)
  }
  fs.writeFileSync(path.join(ws.root, 'body'), 'public')
  fs.symlinkSync('body', path.join(ws.root, 'alias'))
  fs.symlinkSync(sibling, path.join(ws.root, 'outside'))
  fs.symlinkSync('child/body', path.join(ws.root, 'hidden'))
  fs.symlinkSync('absent', path.join(ws.root, 'broken'))
  const read = (name: string) => admitFile(ws, { op: 'read', path: name })()?.toString()
  assert.equal(read('alias'), 'public')
  assert.equal(admitFile(workspace(nested), { op: 'read', path: 'body' })()?.toString(), 'private')
  for (const path of [
    '../repo-other/body',
    sibling + '/body',
    'outside/body',
    'child/body',
    'hidden',
    'broken',
    './body',
    'body\0',
  ]) {
    assert.throws(() => read(path))
  }
  admitFile(ws, { op: 'remove', path: 'outside' })()
  admitFile(ws, { op: 'rename', path: 'broken', to: 'outside' })()
  admitFile(ws, { op: 'create', path: 'new/deep/file' })()
  for (const path of ['outside/new', 'child/new', 'broken/new', 'broken']) {
    assert.throws(() => admitFile(ws, { op: 'create', path }))
    assert.throws(() => admitFile(ws, { op: 'rename', path: 'body', to: path + '/destination' }))
  }
  assert.throws(() => admitFile(ws, { op: 'rename', path: 'child/body', to: 'body' }))
  assert.throws(() => admitFile(ws, { op: 'remove', path: 'child' }))
  assert.equal(fs.existsSync(path.join(ws.root, 'new')), false)
})

test('file admission refuses replaced parents and a new nested registration at use time', (t) => {
  const ws = workspace(testFolder(t).cwd)
  const parent = path.join(ws.root, 'sub')
  fs.mkdirSync(parent)
  fs.writeFileSync(path.join(parent, 'file'), 'old')
  fs.writeFileSync(path.join(ws.root, 'body'), 'public')
  const verify = [
    admitFile(ws, { op: 'read', path: 'sub/file' }),
    admitFile(ws, { op: 'create', path: 'sub/deep/file' }),
    admitFile(ws, { op: 'remove', path: 'sub/file' }),
    admitFile(ws, { op: 'rename', path: 'body', to: 'sub/new' }),
  ]
  fs.renameSync(parent, parent + '-original')
  fs.mkdirSync(parent)
  fs.linkSync(parent + '-original/file', path.join(parent, 'file'))
  for (const check of verify) assert.throws(check, /changed/)
  const before = admitFile(ws, { op: 'read', path: 'sub/file' })
  register(parent)
  assert.throws(before, /Separate workspace/)
})

test('live Git reviews exclude nested roots from patches, counts and project lists while blobs stay pinned', (t) => {
  const r = repo(t)
  const root = fs.realpathSync(r.cwd)
  const nested = path.join(root, 'child[1]')
  fs.mkdirSync(nested)
  fs.writeFileSync(path.join(nested, 'file'), 'committed')
  const head = r.commit(root)
  r.git(nested, 'init', '-q')
  register(nested)
  fs.writeFileSync(path.join(nested, 'file'), 'private change')
  fs.writeFileSync(path.join(nested, 'secret'), 'private')
  fs.writeFileSync(path.join(root, 'README'), 'visible change')
  fs.writeFileSync(path.join(root, 'child1'), 'visible')
  const summary = repository(root, head, undefined, { kind: 'summary' })
  assert.ok('untrackedCount' in summary)
  assert.equal(summary.untrackedCount, 1)
  assert.match(summary.diff, /visible change/)
  assert.doesNotMatch(summary.diff, /private|child\[1\]/)
  const project = repository(root, head, undefined, { kind: 'summary' }, head)
  assert.ok('untracked' in project)
  assert.deepEqual(project.untracked, ['child1'])
  assert.deepEqual(repository(root, head, undefined, { kind: 'file', head, path: 'child[1]/file' }), {
    body: 'committed',
  })
})

test('a moved nested checkout cannot appear in a tracked sibling patch', (t) => {
  const r = repo(t)
  const root = fs.realpathSync(r.cwd)
  const visible = path.join(root, 'visible')
  const hidden = path.join(root, 'private')
  fs.mkdirSync(visible)
  fs.writeFileSync(path.join(visible, 'file'), 'public')
  const head = r.commit(root)
  fs.mkdirSync(hidden)
  r.git(hidden, 'init', '-q')
  fs.writeFileSync(path.join(hidden, 'file'), 'private')
  register(hidden)
  fs.renameSync(visible, visible + '-old')
  fs.renameSync(hidden, visible)
  fs.renameSync(visible + '-old', hidden)
  assert.throws(() => repository(root, head, undefined, { kind: 'summary' }), /Nested workspace changed/)
})

test('repository review never expands a submodule patch into a nested workspace', (t) => {
  const r = testFolder(t)
  const root = fs.realpathSync(r.cwd)
  const sub = path.join(root, 'module')
  const nested = path.join(sub, 'private')
  fs.mkdirSync(nested, { recursive: true })
  register(nested)
  fs.writeFileSync(path.join(nested, 'file'), 'original')
  function commit(dir: string) {
    r.git(dir, 'init', '-q')
    r.git(dir, 'add', '.')
    r.git(dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'initial')
    return r.git(dir, 'rev-parse', 'HEAD')
  }
  commit(sub)
  const head = commit(root)
  r.git(root, 'config', 'diff.submodule', 'diff')
  fs.writeFileSync(path.join(nested, 'file'), 'private change')
  assert.match(r.git(root, 'diff', head), /private change/)
  const view = repository(root, head, undefined, { kind: 'summary' })
  assert.ok('diff' in view)
  assert.equal(view.diff, '')
})
