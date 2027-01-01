import { once } from 'node:events'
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

async function pairedGateway(t: test.TestContext, ws: ReturnType<typeof workspace>) {
  const { createServer } = await import('node:net')
  const { registry } = await import('../src/server/devices.ts')
  const { gateway } = await import('../src/server/server.ts')
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const address = probe.address()
  assert.ok(address && typeof address === 'object')
  probe.close()
  await once(probe, 'close')
  const url = new URL('http://127.0.0.1:' + address.port)
  const devices = registry(ws, url.origin)
  const { server } = gateway(ws, url, devices)
  server.listen(address.port, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  const token = await devices.exchange(devices.invite(['chat', 'stop', 'code', 'terminal']))
  assert.ok(token)
  const grant = devices.grant(devices.identify(token)!)!
  const call = (path: string, body?: object) =>
    fetch(url.origin + path, {
      method: body ? 'POST' : 'GET',
      headers: { origin: url.origin, authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    })
  async function frame(path: string) {
    const response = await call(path)
    const reader = response.body!.getReader()
    try {
      return new TextDecoder().decode((await reader.read()).value)
    } finally {
      await reader.cancel()
    }
  }
  return { call, frame, grant }
}

test('a Web pairing sees its own root across Main, sibling repositories, shared Notes and joint Run references', async (t) => {
  const { request, preview, web, service, cwd, notes } = setup(t)
  await createWorkspace(request('storefront'), preview.plan, owner)
  const { post } = await import('../src/runtime/orchestration/protocol.ts')
  const { conversations } = await import('../src/store/db/conversations.ts')
  const { requestKey, sourceOf } = await import('../src/devices/source.ts')
  const ws = workspace(web)
  const { call, frame, grant } = await pairedGateway(t, ws)
  const { terminal } = await import('../src/runtime/terminal/service.ts')
  const shell = await terminal(cwd, { op: 'create', requestId: crypto.randomUUID() }, { SHELL: '/bin/sh' })
  assert.equal(shell.status, 'ready')
  const { terminalId, daemonEpoch } = shell
  try {
    assert.deepEqual(await (await call('/terminals')).json(), { status: 'list', items: [] })
    const attach = await call('/terminals/' + terminalId + '/attach', { daemonEpoch })
    assert.ok(!attach.ok)
    const local = await terminal(cwd, { op: 'list' }, {})
    assert.equal(local.status, 'list')
    assert.equal(local.items[0].pid, shell.pid)
  } finally {
    await terminal(cwd, { op: 'stop', terminalId, daemonEpoch }, {})
  }
  function launch(root: string, name: string, joint = false) {
    const at = workspace(root)
    fs.mkdirSync(at.home, { recursive: true })
    const id = generateId('run')
    const state = emptyRun(at.root, name)
    state.title = name
    if (joint) {
      // Persist a local multi-source task at the paired Git origin.
      state.root = path.dirname(web)
      state.project = {
        parent: at.root,
        identity: 'folder',
        branch: 'fleet/' + id + '/project',
        members: [web, service].map((dir) => ({
          name: path.basename(dir),
          base: 'base',
          checkout: dir,
          identity: dir,
          source: dir,
        })),
      }
    }
    const message = post(state, 'leader', 'user', name + ' reply')
    save(path.join(at.home, id), state)
    return { id, message, at }
  }
  const visible = launch(web, 'visible')
  const hidden = [launch(cwd, 'visible'), launch(service, 'api'), launch(notes, 'notes'), launch(web, 'joint', true)]
  assert.deepEqual(selectRuns(ws).list, ['joint', 'visible'])
  const store = conversations(ws, 'owner')
  const requestId = crypto.randomUUID()
  const receipt = store.send({ body: 'paired chat', request: requestKey(grant, requestId) }, sourceOf(grant))
  const chat = '/conversations/' + receipt.conversation
  const original = store.list()[0]
  for (const { at, id } of hidden.slice(0, 3)) {
    const sibling = conversations(at, 'owner').send({ request: id, body: 'private chat' })
    const path = '/conversations/' + sibling.conversation
    assert.equal((await call(path + '/history')).status, 404)
    assert.equal((await call(path + '/stop', { attempt: 'attempt' })).status, 404)
    assert.equal((await call(path + '/read', { item: sibling.input })).status, 404)
    assert.match(await frame(path + '/events'), /event: unavailable/)
  }
  // Simulate retained references independently of admission at creation.
  transaction((db) => {
    db.prepare(`INSERT INTO automations(id,conversation_id,instruction,destination)
        VALUES('rule',?,'run','current')`).run(receipt.conversation)
    for (const { id, message } of hidden) {
      db.prepare(
        "INSERT INTO conversation_items(id,conversation_id,kind,run_id,body,caller,request_id) VALUES(?,?,'work',?,'','owner',?)",
      ).run('card-' + id, receipt.conversation, id, 'link-' + id)
      db.prepare(
        "INSERT INTO conversation_items(id,conversation_id,kind,message_id,body) VALUES(?,?,'question',?,'')",
      ).run('question-' + id, receipt.conversation, message.id)
      db.prepare("INSERT INTO conversation_items(id,conversation_id,kind,body) VALUES(?,?,'result','')").run(
        'result-' + id,
        receipt.conversation,
      )
      db.prepare(
        "INSERT INTO conversation_results(item_id,run_id,audit_id,body,passive) VALUES(?,?,'audit','private result',0)",
      ).run('result-' + id, id)
      db.prepare(`UPDATE runs SET metadata=json_set(metadata,'$.gated','audit',
        '$.audits',json_array(json_object('id','audit','state','pass'))) WHERE id=?`).run(id)
      db.prepare(`INSERT INTO conversation_attempts(id,conversation_id,input_id,controller_pid,phase,created_at)
        VALUES(?,?,?,1,'settled',datetime('now'))`).run('turn-' + id, receipt.conversation, 'question-' + id)
      db.prepare(`INSERT INTO conversation_items(id,conversation_id,kind,attempt_id,body)
        VALUES(?,?,'reply',?,'private reply')`).run('reply-' + id, receipt.conversation, 'turn-' + id)
      db.prepare("INSERT INTO conversation_items(id,conversation_id,kind,body) VALUES(?,?,'report','')").run(
        'report-' + id,
        receipt.conversation,
      )
      db.prepare("INSERT INTO automation_reports(source_id,automation_id,item_id) VALUES(?,'rule',?)").run(
        'reply-' + id,
        'report-' + id,
      )
    }
  })
  // Even locally, a valid audit cannot queue a prompt in a different root.
  transaction((db) => {
    db.prepare(`INSERT INTO conversation_attempts(id,conversation_id,input_id,controller_pid,phase,created_at)
      VALUES('done',?,?,1,'settled',datetime('now'))`).run(receipt.conversation, receipt.input)
    db.prepare("UPDATE conversation_items SET attempt_id='done' WHERE id=?").run(receipt.input)
  })
  assert.equal(store.claim(receipt.conversation), undefined)
  const list = await (await call('/conversations')).json()
  assert.deepEqual(
    list.map((c: typeof original) => c.conversation),
    [receipt.conversation],
  )
  assert.equal(list[0].unread, undefined)
  assert.equal(list[0].updatedAt, original.updatedAt)
  assert.deepEqual(await (await call('/conversations/receipts/' + requestId)).json(), receipt)
  const history = await (await call(chat + '/history')).json()
  assert.deepEqual(
    history.items.map((item: { id: string }) => item.id),
    [receipt.input],
  )
  assert.match(await frame(chat + '/events'), new RegExp(receipt.input))
  const runs = await (await call('/runs')).json()
  assert.deepEqual(
    runs.map((run: { id: string }) => run.id),
    [visible.id],
  )
  assert.equal((await call('/runs/' + visible.id)).status, 200)
  assert.equal((await call('/history/' + visible.id + '/message/' + visible.message.id)).status, 200)
  const snapshot = JSON.parse((await frame('/events/' + visible.id)).slice(6))
  assert.equal(snapshot.workspaceName, 'Checkout')
  assert.equal(snapshot.target.workspace, grant.workspace)
  assert.equal(snapshot.snapshot.unavailable, 0)
  assert.equal(snapshot.snapshot.current.id, visible.id)
  for (const { id, message } of hidden) {
    assert.equal((await call('/runs/' + id)).status, 404)
    assert.equal((await call('/history/' + id + '/message/' + message.id)).status, 404)
    assert.equal((await call('/actions/receipt', { runId: id, requestId })).status, 422)
    assert.equal((await call('/actions/stop', { runId: id, name: 'leader', attempt: 'attempt' })).status, 422)
    const events = await frame('/events/' + id)
    assert.ok(!events.includes(id))
    assert.ok(!JSON.stringify(snapshot).includes(id))
    assert.equal((await call(chat + '/read', { item: 'result-' + id })).status, 409)
  }
  // Run deletion clears foreign keys but retains replies and report text.
  transaction((db) => {
    db.prepare('UPDATE conversation_items SET message_id=NULL,run_id=NULL WHERE conversation_id=?').run(
      receipt.conversation,
    )
    db.prepare(
      'DELETE FROM conversation_results WHERE item_id IN (SELECT id FROM conversation_items WHERE conversation_id=?)',
    ).run(receipt.conversation)
  })
  assert.deepEqual((await (await call(chat + '/history')).json()).items, history.items)
})
