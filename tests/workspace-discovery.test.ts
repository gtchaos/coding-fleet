import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { discoverWorkspace } from '../src/runtime/workspaces/discovery.ts'
import { repo, testFolder } from './helpers.ts'

const discover = (dir: string) => discoverWorkspace(dir, new Set())
function checkout(dir: string) {
  const found = discover(dir)
  assert.equal(found.kind, 'git')
  return found
}

test('discovery follows aliases without saving, including before the first commit', (t) => {
  const { cwd, tmp, git } = testFolder(t)
  const alias = path.join(tmp, 'alias')
  fs.symlinkSync(cwd, alias)
  const before = fs.readdirSync(tmp, { recursive: true })
  const folder = discover(alias)
  assert.equal(folder.kind, 'folder')
  assert.equal(folder.root.path, fs.realpathSync(cwd))
  assert.deepEqual(fs.readdirSync(tmp, { recursive: true }), before)
  git(cwd, 'init', '-q')
  const sub = path.join(alias, 'sub')
  fs.mkdirSync(sub)
  const tree = fs.readdirSync(tmp, { recursive: true })
  const unborn = checkout(sub)
  assert.deepEqual(unborn.root, folder.root)
  assert.deepEqual(unborn.gitDir, unborn.commonDir)
  assert.deepEqual(fs.readdirSync(tmp, { recursive: true }), tree)
})

test('only sibling checkouts share a source and a recorded worker stays with its Run', (t) => {
  const { cwd, tmp, git } = repo(t)
  const sibling = path.join(tmp, 'sibling\ncheckout')
  const clone = path.join(tmp, 'clone')
  const worker = path.join(tmp, 'repo-fleet', 'fix', 'api')
  git(cwd, 'worktree', 'add', '--detach', sibling)
  git(cwd, 'clone', '--local', cwd, clone)
  git(cwd, 'worktree', 'add', '-b', 'fleet/fix/api', worker)
  const main = checkout(cwd)
  const other = checkout(sibling)
  assert.deepEqual(other.commonDir, main.commonDir)
  assert.notEqual(other.gitDir.identity, main.gitDir.identity)
  assert.notEqual(other.root.identity, main.root.identity)
  assert.notEqual(checkout(clone).commonDir.identity, main.commonDir.identity)
  git(sibling, 'switch', '-c', 'fleet/other/api')
  assert.deepEqual(checkout(sibling), other)
  git(worker, 'switch', '--detach')
  const sub = path.join(worker, 'nested')
  fs.mkdirSync(sub)
  const recorded = new Set([fs.realpathSync(worker)])
  const reserved = discoverWorkspace(sub, recorded)
  assert.equal(reserved.kind, 'git')
  assert.equal(reserved.excluded, true)
  fs.renameSync(worker, worker + '-old')
  fs.mkdirSync(worker)
  const replacement = discoverWorkspace(worker, recorded)
  assert.equal(replacement.kind, 'folder')
  assert.equal(replacement.excluded, true)
  assert.notEqual(replacement.root.identity, reserved.root.identity)
  assert.deepEqual(discoverWorkspace(sibling, recorded), other)
})

test('missing Git, inaccessible paths and broken checkouts cannot prove a folder', (t) => {
  const { cwd, bin } = testFolder(t)
  assert.throws(() => discover(path.join(cwd, 'missing')), { code: 'ENOENT' })
  const previous = process.env.PATH!
  try {
    process.env.PATH = bin
    assert.throws(() => discover(cwd), { code: 'ENOENT' })
  } finally {
    process.env.PATH = previous
  }
  fs.writeFileSync(path.join(cwd, '.git'), 'gitdir: gone\n')
  assert.throws(() => discover(cwd), /git repository|Git checkout|gitfile does not point to a valid repository/)
})

test('discovery ignores inherited Git routing and detects replacement at the same path', (t) => {
  const { cwd, tmp } = repo(t)
  const folder = path.join(tmp, 'notes')
  fs.mkdirSync(folder)
  const previous = process.env.GIT_DIR
  try {
    process.env.GIT_DIR = path.join(cwd, '.git')
    const first = discover(folder)
    assert.equal(first.kind, 'folder')
    fs.renameSync(folder, folder + '-old')
    fs.mkdirSync(folder)
    assert.notEqual(discover(folder).root.identity, first.root.identity)
  } finally {
    if (previous === undefined) delete process.env.GIT_DIR
    else process.env.GIT_DIR = previous
  }
})
