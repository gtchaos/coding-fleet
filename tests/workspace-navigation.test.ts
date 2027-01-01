import { botHome } from '../src/runtime/workspaces/bot-reference.ts'
import { update } from '../src/store/settings.ts'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { cli, guardClient, openScreen, repo, typesKeys } from './helpers.ts'
import { discoverWorkspace } from '../src/runtime/workspaces/discovery.ts'
import { saveWorkspace } from '../src/runtime/workspaces/catalog.ts'
import { beginCatalogEdit, createProject } from '../src/store/db/workspaces/catalog.ts'
import { workspace } from '../src/store/workspace.ts'
import { localNavigation, validateDestination } from '../src/runtime/workspaces/navigation.ts'
import { changedRun } from '../src/store/db/runs/activity.ts'

function setup(t: TestContext) {
  const r = repo(t)
  const generation = beginCatalogEdit()
  const project = createProject({ generation, id: 'project' }, 'Storefront')
  const other = path.join(r.tmp, 'sibling')
  fs.mkdirSync(other)
  for (const dir of [r.cwd, other])
    saveWorkspace({ generation, id: dir }, discoverWorkspace(dir, new Set()), new Set(), project)
  function open(cwd = r.cwd, args = '') {
    guardClient(r)
    const s = openScreen('node "' + cli + '" ' + args, 128, 28, {
      cwd,
      env: { ...r.env, TERM: 'xterm', NO_COLOR: '1' },
    })
    t.after(() => s.child.kill())
    return s
  }
  return { r, other, open }
}

test('workspace picker isolates blank drafts and keeps the input owner on Escape and failed validation', {
  skip: !typesKeys,
  timeout: 35000,
}, async (t) => {
  const { other, open } = setup(t)
  const s = open()
  await s.see('Ask Fleet anything')
  s.type('alpha draft\x18w')
  await s.see('Storefront / sibling')
  s.type('sibling\r')
  assert.doesNotMatch(await s.see('sibling · Folder mode'), /alpha draft/)
  s.type('beta draft\x18w')
  await s.see('Storefront / repo')
  s.type('\x1b')
  await s.see('beta draft')
  s.type('\x18w')
  await s.see('Storefront / repo')
  s.type('repo\r')
  assert.doesNotMatch(await s.see('alpha draft'), /beta draft/)
  s.type('\x18w')
  await s.see('Storefront / sibling')
  fs.renameSync(other, other + '-old')
  fs.mkdirSync(other)
  s.type('sibling\r')
  assert.match(await s.see('Workspace changed'), /alpha draft/)
  s.type(' still here')
  await s.see('alpha draft still here')
  s.type('\x03\x04')
  assert.equal(await s.exited, 0)
})

test('resume scopes and Activity preview a pending decision without consuming it, then open the exact Run', {
  skip: !typesKeys,
  timeout: 35000,
}, async (t) => {
  const { r, other, open } = setup(t)
  r.init()
  r.call('gates', 'create', 'api', '--message', 'Choose deployment')
  const dir = r.runDir()
  const before = changedRun(dir).positions
  const s = open(other)
  await s.see('Ask Fleet anything')
  s.type('/resume\r')
  assert.doesNotMatch(await s.see('This workspace'), /Implement api/)
  s.type('\t')
  assert.match(await s.see('· This project'), /Implement api/)
  s.type('\t')
  assert.match(await s.see('· All'), /Implement api/)
  s.type('\x1b')
  await s.see('Ask Fleet anything')
  s.type('/activity\r')
  assert.match(await s.see('Decision · demo'), /Implement api/)
  assert.deepEqual(changedRun(dir).positions, before)
  s.type('\r')
  await s.see('Choose deployment')
  s.type('pending reply\x18w')
  await s.see('Storefront / sibling')
  s.type('sibling\r')
  await s.see('Ask Fleet anything')
  s.type('/workspace\r')
  await s.see('Storefront / repo')
  s.type('repo\r')
  assert.match(await s.see('Choose deployment'), /pending reply/)
  assert.equal(r.call('gates').length, 1)
  s.type('\x03\x03\x03')
  assert.equal(await s.exited, 0)
})

test('local navigation checks the catalog generation, physical root and Run ownership at selection', (t) => {
  const { r, other } = setup(t)
  r.init()
  const index = localNavigation(workspace(r.cwd))
  const target = index.places.find((p) => p.root === index.current)!
  assert.equal(validateDestination(workspace(r.cwd), target, index.threads[0].id), r.runDir())
  assert.throws(() => validateDestination(workspace(r.cwd), { ...target, generation: 'old' }), /catalog changed/)
  assert.throws(() => validateDestination(workspace(other), target), /Workspace changed/)
  assert.throws(
    () =>
      validateDestination(workspace(other), index.places.find((p) => p.root !== index.current)!, index.threads[0].id),
    /Unknown Run/,
  )
})

test('switching releases the native viewer and returns to the same terminal by reservation', {
  skip: !typesKeys,
  timeout: 35000,
}, async (t) => {
  const { r, other, open } = setup(t)
  r.stub(
    'codex',
    `
    process.stdin.setRawMode(true)
    require('fs').appendFileSync('launches',process.pid+'\\n')
    process.stdout.write('native pid '+process.pid+'\\r\\n')
    process.stdin.on('data',b=>b.toString().includes('!')?process.exit(0):process.stdout.write(b))
    setTimeout(()=>process.exit(),30000).unref()
  `,
  )
  const s = open(other)
  await s.see('Ask Fleet anything')
  s.type('@codex\r')
  const pid = (await s.see(/native pid \d+/)).match(/native pid (\d+)/)![1]
  s.type('\x18f')
  await s.see('Ask Fleet anything')
  s.type('/workspace\r')
  await s.see('Workspaces')
  s.type('repo\r')
  await s.see('repo · integration')
  r.git(other, 'init', '-q')
  s.type('/workspace\r')
  await s.see('Workspaces')
  s.type('\t')
  await s.see('codex · @codex')
  s.type('\r')
  await s.see('native pid ' + pid)
  s.type('roundtrip')
  await s.see('roundtrip')
  assert.equal(fs.readFileSync(path.join(other, 'launches'), 'utf8'), pid + '\n')
  s.type('!')
  await s.see('Ask Fleet anything')
  s.type('\x04')
  assert.equal(await s.exited, 0)
})

test('independent and Project-linked Bot references keep the same Home until rebinding', (t) => {
  const { r, other } = setup(t)
  const index = localNavigation(workspace(r.cwd))
  const binding = { root: index.current, generation: 3, home: 'conversation-A' }
  const grant = { bot: 'Mina', root: index.current, generation: 3 }
  const independent = { bot: 'Mina', binding }
  const project = localNavigation(workspace(other)).places[0].project
  assert.ok(project)
  const linked = { ...independent, project }
  assert.deepEqual(botHome(linked, grant), botHome(independent, grant))
  assert.throws(() => botHome(linked, { ...grant, bot: 'Lin' }), /unavailable/)
  assert.throws(() => botHome(linked, { ...grant, root: localNavigation(workspace(other)).current }), /unavailable/)
  assert.throws(() => botHome(linked, { ...grant, generation: 2 }), /unavailable/)
})

test('return to the chosen project repositories still asks for permissions and rejects replaced members', {
  skip: !typesKeys,
  timeout: 35000,
}, async (t) => {
  const { r, other, open } = setup(t)
  r.stub('codex', 'process.exit(9)')
  update((settings) => {
    settings.chatPermissions = 'auto'
  })
  const web = path.join(other, 'web')
  r.git(other, 'clone', '-q', r.cwd, web)
  const s = open(other)
  await s.see('Ask Fleet anything')
  s.type('/project web\r')
  await s.see('Task repositories · web')
  s.type('/permissions\r')
  await s.see('Choose permissions when')
  s.type('project draft\x18w')
  await s.see('Storefront / repo')
  s.type('repo\r')
  await s.see('repo · integration')
  fs.renameSync(web, web + '-old')
  r.git(other, 'clone', '-q', r.cwd, web)
  s.type('/workspace\r')
  await s.see('Storefront / sibling')
  s.type('sibling\r')
  await s.see('Project repositories changed')
  fs.renameSync(web, web + '-new')
  fs.renameSync(web + '-old', web)
  s.type('/workspace\r')
  await s.see('Storefront / sibling')
  s.type('sibling\r')
  assert.match(await s.see('project draft'), /Task · web/)
  s.type('\r')
  await s.see('Agent permissions for new chats')
  s.type('\x03\x03\x04')
  assert.equal(await s.exited, 0)
})

test('a launch permission override stays in effect after switching to a workspace with automatic approvals', {
  skip: !typesKeys,
  timeout: 25000,
}, async (t) => {
  const { r, open } = setup(t)
  update((settings) => {
    settings.chatPermissions = 'auto'
  })
  const screen = open(r.cwd, '--permissions ask')
  await screen.see('Ask Fleet anything')
  screen.type('/workspace\r')
  await screen.see('Storefront / sibling')
  screen.type('sibling\r')
  await screen.see('sibling · Folder mode')
  screen.type('/permissions\r')
  await screen.see('Restart without --permissions')
  screen.type('\x04')
  assert.equal(await screen.exited, 0)
})
