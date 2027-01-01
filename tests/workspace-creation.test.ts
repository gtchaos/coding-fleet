import { workspace } from '../src/store/workspace.ts'
import { save, selectRuns, lookupLaunch } from '../src/store/store.ts'
import { generateId } from '../src/store/db/generated-id.ts'
import { checkNewRunName } from '../src/store/db/runs/run-store.ts'
import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import { repo, emptyRun } from './helpers.ts'
import { discoverWorkspace } from '../src/runtime/workspaces/discovery.ts'
import { addSource, saveWorkspace, selectWorkspace } from '../src/runtime/workspaces/catalog.ts'
import { createWorkspace, openMain, openLast, previewCreation } from '../src/runtime/workspaces/creation.ts'
import { beginCatalogEdit, catalog, createProject, updateProject } from '../src/store/db/workspaces/catalog.ts'
import { inspectCreation, rememberVisit } from '../src/store/db/workspaces/creation.ts'
import { restore, snapshot } from '../src/store/db/backups.ts'
import { transaction } from '../src/store/db/orchestration-connection.ts'

const none = new Set<string>()
const owner = { runCheckouts: none, inUse: () => false }
const discover = (dir: string) => discoverWorkspace(dir, none)
function setup(t: test.TestContext) {
  const { tmp, cwd, git, bin } = repo(t)
  // Discovery clears inherited GIT_* settings. Isolate the system filters at
  // the Git executable so repository and worktree filters still apply.
  const previous = process.env.PATH!
  fs.writeFileSync(
    path.join(bin, 'git'),
    `#!/bin/sh
export GIT_CONFIG_NOSYSTEM=1
PATH="\${PATH#*:}" exec git "$@"
`,
    { mode: 0o755 },
  )
  process.env.PATH = bin + path.delimiter + previous
  t.after(() => {
    process.env.PATH = previous
  })
  const request = (id: string) => ({ id, generation: beginCatalogEdit() })
  const project = createProject(request('project'), 'Store')
  const api = path.join(tmp, 'API')
  const notes = path.join(tmp, 'Notes')
  const parent = path.join(tmp, 'Checkout')
  for (const dir of [notes, parent]) fs.mkdirSync(dir)
  git(cwd, 'clone', '--local', cwd, api)
  const webBase = git(cwd, 'rev-parse', 'HEAD')
  git(api, '-c', 'user.name=Fleet', '-c', 'user.email=test@example.org', 'commit', '--allow-empty', '-m', 'api')
  const apiBase = git(api, 'rev-parse', 'HEAD')
  const ids = [cwd, api, notes].map((dir, index) => addSource(request('source' + index), discover(dir), none, project))
  updateProject(request('default'), project, 3, 'Store', ids[0])
  const options = { project, parent, name: 'Checkout', selected: ids, bases: { [ids[0]]: webBase, [ids[1]]: 'HEAD' } }
  const preview = previewCreation(options, none)
  const [web, service] = preview.plan.repositories.map((r) => r.destination)
  return { tmp, cwd, api, notes, git, request, project, options, ids, preview, web, service, webBase, apiBase }
}

test('two detached checkouts pin different commits, reuse a shared folder and open Main and Last without allocation', async (t) => {
  const { tmp, cwd, notes, git, request, project, options, ids, preview, web, service, webBase, apiBase } = setup(t)
  assert.equal(preview.warning, 'Shared edits')
  assert.equal(preview.total, 2)
  const hook = path.join(cwd, '.git', 'hooks', 'post-checkout')
  fs.writeFileSync(hook, '#!/bin/sh\ntouch "' + tmp + '/unexpected"\n', { mode: 0o755 })
  const req = request('checkout')
  const id = await createWorkspace(req, preview.plan, owner)
  assert.equal(await createWorkspace(req, preview.plan, owner), id)
  assert.equal(fs.existsSync(path.join(tmp, 'unexpected')), false)
  assert.equal(git(web, 'rev-parse', 'HEAD'), webBase)
  assert.equal(git(service, 'rev-parse', 'HEAD'), apiBase)
  assert.equal(git(web, 'branch', '--show-current'), '')
  const root = selectWorkspace(req.generation, id, discover(service), none)
  assert.notEqual(root, catalog()!.workspaces.find((row) => row.id === id)!.primary_root)
  const secondParent = path.join(tmp, 'Investigate')
  fs.mkdirSync(secondParent)
  const second = previewCreation(
    { ...options, parent: secondParent, name: 'Investigate', selected: ids.slice(1) },
    none,
  )
  assert.equal(second.plan.repositories.length, 1)
  await createWorkspace(request('other'), second.plan, owner)
  const state = catalog()!
  assert.equal(state.roots.length, 4)
  assert.equal(state.workspaces.length, 3)
  assert.equal(state.folders.length, 2)
  assert.equal(state.folders[0].root_id, state.folders[1].root_id)
  assert.equal(state.roots.find((r) => r.id === state.folders[0].root_id)!.path, fs.realpathSync(notes))
  const before = git(cwd, 'worktree', 'list')
  rememberVisit(req.generation, project, 'local', id)
  assert.equal(openMain(req.generation, project, none).root.path, fs.realpathSync(cwd))
  assert.equal(openLast(req.generation, project, 'local', none).id, id)
  assert.throws(() => openLast(req.generation, project, 'other', none), /unavailable/)
  assert.equal(git(cwd, 'worktree', 'list'), before)
  const saved = await snapshot('manual')
  await restore(saved!.id, new AbortController().signal)
  const generation = beginCatalogEdit()
  assert.deepEqual(catalog()!.roots, state.roots)
  assert.equal(openLast(generation, project, 'local', none).id, id)
  assert.equal(git(cwd, 'worktree', 'list'), before)
  fs.renameSync(notes, notes + '-old')
  fs.mkdirSync(notes)
  assert.throws(() => openLast(generation, project, 'local', none), /changed/)
})

test('an interrupted allocation stays reserved, resumes once with edits and restores for inspection only', async (t) => {
  const { git, cwd, request, preview, web, service } = setup(t)
  const req = request('checkout')
  // Lose the process (and its filesystem lock) at the first durable allocation boundary.
  const runtime = new URL('../src/runtime/workspaces/creation.ts', import.meta.url)
  const child = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import {createWorkspace} from '${runtime}'
    createWorkspace(${JSON.stringify(req)},${JSON.stringify(preview.plan)},{runCheckouts:new Set(),inUse:()=>false})
    process.exit(42)
  `,
    ],
    { encoding: 'utf8', timeout: 30000 },
  )
  assert.equal(child.status, 42, child.stderr)
  assert.equal(inspectCreation(req.id)!.receipt.state, 'pending')
  assert.equal(catalog()!.roots.length, 0)
  assert.equal(fs.existsSync(service), false)
  const first = discover(web)
  assert.throws(() => saveWorkspace(request('bypass'), first, none), /Reserved/)
  const edit = path.join(web, 'draft')
  fs.writeFileSync(edit, 'external')
  const saved = await snapshot('manual')
  const result = await createWorkspace(req, preview.plan, owner)
  assert.equal(await createWorkspace(req, preview.plan, owner), result)
  assert.deepEqual(first, discover(web))
  assert.equal(catalog()!.roots.length, 3)
  const before = git(cwd, 'worktree', 'list')
  await restore(saved!.id, new AbortController().signal)
  assert.equal(catalog()!.roots.length, 0)
  await assert.rejects(createWorkspace(req, preview.plan, owner), /catalog changed/)
  const fresh = request(req.id)
  await assert.rejects(createWorkspace(fresh, { ...preview.plan, generation: fresh.generation }, owner), /already used/)
  assert.equal(git(cwd, 'worktree', 'list'), before)
  assert.equal(fs.readFileSync(edit, 'utf8'), 'external')
})

for (const mode of ['clean', 'ignored', 'busy'] as const)
  test('failed publication rolls back only proven idle clean checkouts · ' + mode, async (t) => {
    const { web, service, notes, preview, request, cwd } = setup(t)
    transaction((db) =>
      db.exec("CREATE TRIGGER refuse BEFORE INSERT ON workspace_folders BEGIN SELECT RAISE(ABORT,'refused'); END"),
    )
    const pending = createWorkspace(request('fail'), preview.plan, {
      ...owner,
      inUse: (dir) => mode === 'busy' && dir === web && fs.existsSync(web),
    })
    if (mode === 'ignored') {
      fs.appendFileSync(path.join(cwd, '.git/info/exclude'), '\ndraft\n')
      fs.writeFileSync(path.join(web, 'draft'), 'keep')
    }
    await assert.rejects(pending, mode === 'clean' ? /refused/ : /retained/)
    assert.equal(catalog()!.roots.length, 0)
    assert.equal(fs.existsSync(web), mode !== 'clean')
    assert.equal(fs.existsSync(service), false)
    assert.equal(fs.existsSync(notes), true)
    if (mode === 'ignored') assert.equal(fs.readFileSync(path.join(web, 'draft'), 'utf8'), 'keep')
  })

test('all bases and destinations are checked before the first allocation', async (t) => {
  const { ids, options, preview, request, web, service, api, git } = setup(t)
  assert.throws(() => previewCreation({ ...options, bases: { [ids[1]]: 'missing-ref' } }, none))
  fs.symlinkSync('missing', service)
  await assert.rejects(createWorkspace(request('bad'), preview.plan, owner), /retained|occupied/)
  assert.equal(fs.existsSync(web), false)
  assert.equal(fs.readlinkSync(service), 'missing')
  fs.unlinkSync(service)
  await assert.rejects(
    createWorkspace(request('reserved'), preview.plan, { ...owner, runCheckouts: new Set([service]) }),
    /Reserved Run/,
  )
  assert.equal(fs.existsSync(web), false)
  git(api, 'config', 'filter.test.smudge', 'exit 1')
  assert.throws(() => previewCreation(options, none), /filters/)
})

test('a stale preview after interruption cannot remove a hidden edit or block the unused destination', async (t) => {
  const { git, request, preview, web, service, project, options, ids } = setup(t)
  const req = request('stale')
  const stop = new AbortController()
  const pending = createWorkspace(req, preview.plan, owner, stop.signal)
  await assert.rejects(createWorkspace(req, preview.plan, owner), /in progress/)
  stop.abort()
  await assert.rejects(pending, /aborted/)
  git(web, 'update-index', '--assume-unchanged', 'README')
  fs.writeFileSync(path.join(web, 'README'), 'private draft')
  assert.equal(git(web, 'status', '--porcelain'), '')
  updateProject(request('rename'), project, preview.plan.revision, 'Another name', ids[0])
  await assert.rejects(createWorkspace(req, preview.plan, owner), /retained/)
  assert.equal(fs.readFileSync(path.join(web, 'README'), 'utf8'), 'private draft')
  assert.equal(catalog()!.workspaces.length, 0)
  const other = previewCreation({ ...options, selected: [ids[1]] }, none)
  await createWorkspace(request('api-only'), other.plan, owner)
  assert.ok(fs.existsSync(path.join(service, 'README')))
})

test('worktree-specific filter configuration is checked before writing any tracked file', async (t) => {
  const { cwd, web, git, tmp, request, preview } = setup(t)
  const conf = path.join(tmp, 'linked.config')
  fs.writeFileSync(conf, '[filter "unsafe"]\n smudge = touch "' + tmp + '/ran"\n')
  fs.writeFileSync(path.join(cwd, '.git/info/attributes'), 'README filter=unsafe\n')
  git(cwd, 'config', 'includeIf.gitdir:**/worktrees/**.path', conf)
  await assert.rejects(createWorkspace(request('filter'), preview.plan, owner), /retained/)
  assert.equal(fs.existsSync(path.join(tmp, 'ran')), false)
  assert.equal(fs.existsSync(path.join(web, 'README')), false)
  assert.equal(catalog()!.workspaces.length, 0)
})

test('restore frees unused destinations and preserves the interrupted checkout for inspection', async (t) => {
  const { request, preview, options, ids, web, service } = setup(t)
  const req = request('interrupted')
  const stop = new AbortController()
  const promise = createWorkspace(req, preview.plan, owner, stop.signal)
  stop.abort()
  await assert.rejects(promise, /aborted/)
  const saved = await snapshot('manual')
  await restore(saved!.id, new AbortController().signal)
  assert.equal(inspectCreation(req.id)!.receipt.state, 'retained')
  assert.throws(() => saveWorkspace(request('other'), discover(web), none), /Reserved/)
  const next = previewCreation({ ...options, selected: [ids[1]] }, none)
  await createWorkspace(request('only-api'), next.plan, owner)
  assert.equal(catalog()!.roots.length, 1)
  assert.equal(catalog()!.roots[0].path, service)
  assert.ok(fs.existsSync(path.join(web, 'README')))
})

test('member repositories share Run names and launch keys without sharing access', async (t) => {
  const { request, preview, web, service } = setup(t)
  const id = await createWorkspace(request('joint'), preview.plan, owner)
  const first = workspace(web),
    other = workspace(service)
  function launch(ws: typeof first, name: string, key: string) {
    const dir = path.join(ws.home, generateId('run'))
    fs.mkdirSync(ws.home, { recursive: true })
    save(dir, { ...emptyRun(ws.root, name), startRequest: { key, request: 'launch' } })
    return dir
  }
  const dir = launch(first, 'demo', 'first')
  assert.equal(lookupLaunch(first, 'first')?.dir, dir)
  assert.throws(() => lookupLaunch(other, 'first'), /receipt unavailable/)
  assert.deepEqual(selectRuns(other).list, [])
  assert.throws(() => checkNewRunName(other, 'demo'), /name unavailable/)
  assert.throws(() => launch(other, 'demo', 'second'), /UNIQUE/)
  assert.throws(() => launch(other, 'second', 'first'), /UNIQUE/)
  launch(other, 'second', 'second')
  assert.deepEqual(selectRuns(other).list, ['second'])
  assert.equal(catalog()!.roots.filter((row) => row.workspace_id === id).length, 2)
})
