import { generateId } from '../src/store/db/generated-id.ts'
import fs from 'node:fs'
import { databaseFile, query } from '../src/store/db/orchestration-connection.ts'
import { folderHome, workspace } from '../src/store/workspace.ts'
import { runClient } from '../src/runtime/rpc/run.ts'
import { managedLeader, edit, save as saveRun } from '../src/store/store.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { visibleWidth } from '@earendil-works/pi-tui'
import { emptyRun, repo, testFolder } from './helpers.ts'
import { workspaceUsage } from '../src/store/usage.ts'
import { usageHistory } from '../src/tui/usage-history.ts'

test('/usage reads saved attempts once per visit and sees changes on reopening', (t) => {
  const tmp = fs.realpathSync(testFolder(t).tmp)
  const ws = { root: tmp, home: tmp, repository: false }
  const date = (day: number) => new Date(2026, 2, day, 0, 5).toISOString()
  const agent = { tool: 'codex' as const, provider: 'openai', vendor: 'openai', model: 'default' }
  const attempt = { agent, actual: 'gpt', startedAt: date(10), tokens: 300 }
  const state = {
    ...emptyRun(tmp, 'demo'),
    leader: {
      id: 'leader' as const,
      goal: 'Coordinate',
      state: 'idle' as const,
      agent,
      attempts: [{ id: 'turn', ...attempt }],
    },
  }
  function save(name: string, fields: object) {
    const dir = path.join(tmp, generateId('run'))
    saveRun(dir, { ...state, name, ...fields })
  }
  save('alpha', {
    tasks: [
      {
        id: 'api',
        state: 'pending',
        after: [],
        type: 'implement',
        attempts: [
          { id: 'a', ...attempt, startedAt: date(8), tokens: 0 },
          { id: 'b', ...attempt, actual: '\x1b[2Jmalicious', tokens: 100 },
          { id: 'c', ...attempt, evidence: 'mismatch' },
          { id: 'd' },
        ],
      },
    ],
    audits: [{ id: 'review', startedAt: date(9), reviewAttempt: { agent: { tool: 'native' }, tokens: 50 } }],
  })
  save('beta', {
    leader: {
      agent,
      attempts: [
        { agent, startedAt: date(3), tokens: 700 },
        { agent, startedAt: date(4), tokens: 60 },
      ],
    },
  })
  save('broken', { audits: null })
  let reads = 0
  const open = () =>
    usageHistory(
      () => {
        reads++
        return workspaceUsage(ws)
      },
      Date.parse(date(10)),
    )
  let page = open()
  function show(key: string, width = 80) {
    page.handle(key)
    const text = page.render(width)!
    assert.doesNotMatch(text, /\x1b\[2J/)
    return stripVTControlCharacters(text)
  }
  assert.equal(page.render(80), undefined)
  assert.equal(reads, 0)
  assert.doesNotMatch(page.title(80), /Models/)
  const stats = show('right')
  assert.match(stats, /7d · 510 recorded tokens/)
  assert.match(stats, /3 skipped/)
  assert.match(stats, /03-10 · 400 tokens/)
  assert.match(show('m'), /100 recorded tokens/)
  assert.match(show('m'), /300 recorded tokens/)
  assert.match(show('m'), /50 recorded tokens/)
  assert.match(show('m'), /60 recorded tokens/)
  assert.match(show('m'), /510 recorded tokens/)
  show('z')
  assert.match(show('h'), /03-09 · 50 tokens/)
  assert.match(show('l'), /03-10 · 400 tokens/)
  assert.match(show('?'), /Usage shortcuts/)
  assert.doesNotMatch(show('escape'), /Models ·/)
  assert.match(show('escape'), /Models ·/)
  assert.match(show('['), /03-09 · 50 tokens/)
  assert.match(show(']'), /03-10 · 400 tokens/)
  page.handle('left')
  assert.equal(page.render(80), undefined)
  assert.match(show('tab'), /03-10 · 400 tokens/)
  show('[')
  assert.match(show('g'), /~default/)
  assert.match(show('g'), /Review.*50/)
  assert.match(show('g'), /alpha.*450/)
  const narrow = show('r', 32)
  assert.match(narrow, /30d · 1,210 recorded tokens/)
  assert.ok(
    narrow
      .split('\n')
      .filter((l) => l.includes('│'))
      .every((l) => visibleWidth(l) <= 32),
  )
  assert.match(show('r'), /4 active days · 2 Runs/)
  assert.match(page.render(80)!, /Models ·/)
  assert.match(show('r'), /03-04 → 2026-03-10/)
  save('gamma', {})
  assert.match(show('r'), /1,210 recorded tokens/)
  assert.equal(reads, 1)
  page = open()
  assert.equal(page.render(80), undefined)
  assert.equal(reads, 1)
  assert.match(show('2'), /810 recorded tokens/)
  assert.equal(reads, 2)
  show('R')
  assert.equal(reads, 3)
})

test('/usage history failure leaves Overview available', () => {
  const page = usageHistory(() => {
    throw Error('private')
  })
  page.handle('2')
  assert.equal(page.render(60), 'Cannot read project history. Reopen /usage to retry.')
  page.handle('shift+tab')
  assert.equal(page.render(60), undefined)
})

test('project and global history isolate same-named Runs, refresh changed attempts and keep SQLite history', async (t) => {
  const { tmp, cwd } = repo(t)
  const ws = workspace(cwd)
  const other = path.join(tmp, 'other', 'repo')
  fs.mkdirSync(other, { recursive: true })
  const second = workspace(other)
  const client = runClient(ws)
  assert.deepEqual(await client.usage('global'), { samples: [], skipped: 0 })
  assert.equal(fs.existsSync(databaseFile()), false)
  const startedAt = new Date().toISOString()
  const agent = { tool: 'codex' as const, provider: 'openai', vendor: 'openai' }
  function add(home: typeof ws, tokens: number) {
    const dir = path.join(home.home, generateId('run'))
    fs.mkdirSync(home.home, { recursive: true })
    saveRun(dir, {
      ...emptyRun(home.root, 'demo'),
      leader: {
        id: 'leader',
        goal: 'Coordinate',
        state: 'idle',
        agent,
        attempts: [{ agent, startedAt, tokens, id: 'turn' }],
      },
    })
    return dir
  }
  const dir = add(ws, 120)
  add(second, 80)
  const [local, all] = await Promise.all([client.usage(), client.usage('global')])
  assert.deepEqual(
    local.samples.map((r) => r.tokens),
    [120],
  )
  assert.equal(new Set(all.samples.map((r) => r.run)).size, 2)
  assert.equal(new Set(all.samples.map((r) => r.project)).size, 2)
  assert.ok(!JSON.stringify(all).includes(tmp))
  assert.equal(
    all.samples.reduce((sum, r) => sum + r.tokens, 0),
    200,
  )
  const page = usageHistory((scope) => (scope === 'global' ? all : local))
  page.handle('2')
  assert.match(page.render(100)!, /Project · 7d · 120/)
  page.handle('s')
  assert.match(page.render(100)!, /Today 200 +Week 200 +Month 200 +Year 200/)
  assert.match(page.render(100)!, /Group by project/)
  page.handle('r')
  page.handle('r')
  assert.match(page.render(100)!, /2 Runs/)
  page.handle('s')
  assert.match(page.render(100)!, /Project · 365d · 120/)
  edit(dir, (s) => {
    assert.ok(s.leader)
    const first = s.leader.attempts[0]
    first.tokens = 130
    s.leader.attempts.push({ ...first, id: 'retry', tokens: 5 })
  })
  const fresh = await client.usage()
  assert.deepEqual(
    fresh.samples.map((r) => r.tokens),
    [135],
  )
  assert.equal(fresh.samples[0].provider, 'openai')
  assert.deepEqual(await client.usage(), fresh)
  assert.equal(
    query((db) => db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name LIKE 'usage_%'").get()?.n),
    0,
  )
  edit(dir, (s) => {
    managedLeader(s).attempts[0].evidence = 'mismatch'
  })
  assert.deepEqual(
    workspaceUsage(ws).samples.map((r) => r.tokens),
    [5],
  )
  assert.equal(workspaceUsage(ws).skipped, 1)
  fs.renameSync(dir, dir + '-gone')
  assert.equal(workspaceUsage(ws).samples.length, 0)
  assert.equal(workspaceUsage(second, 'global').samples.length, 2)
})

test('late global history cannot replace project results and scope failures stay isolated', async () => {
  let finish!: (value: ReturnType<typeof workspaceUsage>) => void
  const pending = new Promise<ReturnType<typeof workspaceUsage>>((resolve) => {
    finish = resolve
  })
  const page = usageHistory((scope) => {
    if (scope === 'global') return pending
    throw Error('private')
  })
  page.handle('2')
  page.handle('s')
  assert.match(page.render(80)!, /Loading global/)
  page.handle('s')
  finish({ samples: [], skipped: 0 })
  await pending
  assert.match(page.render(80)!, /Cannot read project/)
  page.handle('s')
  assert.match(page.render(80)!, /Global · 7d · 0/)
})

test('linked worktrees share one project while same-named folder and Git Runs stay distinct', (t) => {
  const { cwd, tmp, git } = repo(t)
  const ws = workspace(cwd)
  const nested = path.join(cwd, 'nested')
  fs.mkdirSync(nested)
  assert.deepEqual(workspace(nested), ws)
  const multiline = path.join(tmp, 'linked\nworktree')
  git(cwd, 'worktree', 'add', '-q', '--detach', multiline, 'HEAD')
  assert.equal(workspace(multiline).home, ws.home)
  const linked = path.join(tmp, 'linked')
  git(cwd, 'worktree', 'add', '-q', '--detach', linked, 'HEAD')
  const worktree = workspace(linked)
  assert.equal(worktree.home, ws.home)
  const agent = { tool: 'codex' as const, provider: 'openai', vendor: 'openai' }
  const startedAt = new Date().toISOString()
  function add(home: string, root: string, name: string) {
    fs.mkdirSync(home, { recursive: true })
    saveRun(path.join(home, generateId('run')), {
      ...emptyRun(root, name),
      leader: {
        id: 'leader',
        goal: 'Coordinate',
        state: 'idle',
        agent,
        attempts: [{ id: 'turn', agent, tokens: 10, startedAt }],
      },
    })
  }
  add(worktree.home, worktree.root, 'demo')
  add(ws.home, ws.root, 'demo')
  const global = workspaceUsage(ws, 'global')
  assert.equal(new Set(global.samples.map((s) => s.project)).size, 1)
  assert.ok(global.samples[0].project.startsWith(path.basename(cwd) + ' · '))
  add(folderHome(ws.root), ws.root, 'demo')
  const project = workspaceUsage(ws)
  assert.equal(new Set(project.samples.map((s) => s.run)).size, 3)
  const page = usageHistory(() => project)
  page.handle('2')
  assert.match(page.render(80)!, /3 Runs/)
  const foreign = workspaceUsage(workspace(tmp), 'global')
  assert.equal(new Set(foreign.samples.map((s) => s.run)).size, 3)
})

test('native totals win and cache tokens count once when only a breakdown is reported', async (t) => {
  const { observe } = await import('../src/agents/agents.ts')
  const { tmp } = testFolder(t)
  function tokens(tool: string, ...events: object[]) {
    const log = path.join(tmp, tool + '.log')
    fs.writeFileSync(log, events.map((e) => JSON.stringify(e)).join('\n'))
    const run: { log: string; tokens?: number } = { log }
    observe(tool, run)
    return run.tokens
  }
  assert.equal(
    tokens('codex', {
      type: 'turn.completed',
      usage: { input_tokens: 100, cached_input_tokens: 70, output_tokens: 30, reasoning_output_tokens: 12 },
    }),
    130,
  )
  assert.equal(
    tokens('claude', {
      type: 'result',
      usage: { input_tokens: 20, cache_read_input_tokens: 70, cache_creation_input_tokens: 10, output_tokens: 30 },
    }),
    130,
  )
  const pi = (usage: object) => ({ type: 'message_end', message: { role: 'assistant', usage } })
  assert.equal(
    tokens(
      'pi',
      pi({ input: 20, cacheRead: 70, cacheWrite: 10, output: 30 }),
      pi({ totalTokens: 15, input: 5, output: 2 }),
    ),
    145,
  )
  assert.equal(tokens('codex', { type: 'turn.completed', usage: { input_tokens: -10, output_tokens: 30 } }), undefined)
})

test('native history counts responses once across Fleet, archive copies, partial appends and cache rebuilds', async (t) => {
  const { tmp, cwd } = repo(t)
  const { zstdCompressSync } = await import('node:zlib')
  const ws = workspace(cwd),
    client = runClient(ws)
  const timestamp = new Date().toISOString()
  const sessions = path.join(tmp, '.codex', 'sessions')
  const archived = path.join(tmp, '.codex', 'archived_sessions')
  fs.mkdirSync(sessions, { recursive: true })
  fs.mkdirSync(archived)
  const file = path.join(sessions, 'rollout-1.jsonl')
  const row = (type: string, payload: object) => JSON.stringify({ timestamp, type, payload }) + '\n'
  const start = (id: string) =>
    row('session_meta', { id, cwd, model_provider: 'openai', base_instructions: 'not-in-cache' }) +
    row('turn_context', { model: 'demo', turn_id: 'turn' })
  const call = (id: string) =>
    row('token_usage_record', {
      turn_id: 'turn',
      thread_id: id === 'new' ? 'two' : 'one',
      response_id: id,
      model: 'actual',
      usage: { input_tokens: 10, cached_input_tokens: 7, output_tokens: 5, reasoning_output_tokens: 2 },
    })
  const snapshot = (total: number) =>
    row('event_msg', {
      type: 'token_count',
      info: { total_token_usage: { total_tokens: total }, last_token_usage: { total_tokens: 15 } },
    })
  fs.writeFileSync(file, start('one') + start('copied-parent') + call('resp') + snapshot(15) + snapshot(15))
  fs.writeFileSync(
    path.join(archived, 'rollout-2.jsonl.zst'),
    zstdCompressSync(start('two') + call('resp') + call('new')),
  )
  const agent = { tool: 'codex' as const, provider: 'openai', vendor: 'openai' }
  fs.mkdirSync(ws.home, { recursive: true })
  const dir = path.join(ws.home, generateId('run'))
  saveRun(dir, {
    ...emptyRun(ws.root, 'demo'),
    leader: {
      id: 'leader',
      goal: 'Coordinate',
      state: 'idle',
      agent,
      attempts: [{ agent, id: 'a', session: 'one', tokens: 500, startedAt: timestamp }],
    },
  })
  const total = async () => (await client.usage()).samples.reduce((n, r) => n + r.tokens, 0)
  assert.equal(await total(), 30)
  const first = await client.usage()
  assert.deepEqual(first.samples.map((s) => s.role).sort(), ['External', 'Leader'])
  assert.ok(first.samples.every((s) => s.model === 'actual'))
  edit(dir, (s) => {
    managedLeader(s).attempts[0].agent = { tool: 'native', provider: 'openai', vendor: 'openai' }
  })
  assert.equal(await total(), 30)
  const cache = path.join(tmp, '.coding-fleet', 'usage-v1.json')
  assert.equal(fs.statSync(cache).mode & 0o777, 0o600)
  assert.doesNotMatch(fs.readFileSync(cache, 'utf8'), /not-in-cache/)
  const extra = call('third')
  fs.appendFileSync(file, extra.slice(0, -9))
  assert.equal(await total(), 30)
  fs.appendFileSync(file, extra.slice(-9))
  assert.equal(await total(), 45)
  fs.appendFileSync(file, call('fourth'))
  assert.equal(await total(), 60)
  const corrupted = JSON.parse(fs.readFileSync(cache, 'utf8'))
  for (const source of Object.values(corrupted) as { calls?: unknown }[]) delete source.calls
  fs.writeFileSync(cache, JSON.stringify(corrupted))
  assert.equal(await total(), 60)
  fs.writeFileSync(cache, '{')
  assert.equal(await total(), 60)
  fs.writeFileSync(file, start('one') + snapshot(15) + snapshot(15) + snapshot(30))
  assert.equal(await total(), 60)
  fs.unlinkSync(path.join(archived, 'rollout-2.jsonl.zst'))
  assert.equal(await total(), 30)
  const onlyTotal = { input_tokens: 0, output_tokens: 0, total_tokens: 553 }
  const summary = { total_token_usage: onlyTotal, last_token_usage: onlyTotal }
  const resets_at = Math.floor(Date.now() / 1000) + 7200
  fs.writeFileSync(
    file,
    start('one') +
      row('event_msg', { type: 'token_count', info: summary }) +
      row('event_msg', { type: 'token_count', info: { ...summary, model_context_window: 553 } }) +
      row('event_msg', {
        type: 'token_count',
        info: null,
        rate_limits: { primary: { used_percent: 19, window_minutes: 300, resets_at } },
      }),
  )
  assert.equal(await total(), 553)
  const all = await client.usage('global')
  assert.equal(all.reports?.[0].limits[0].resetsAt, resets_at * 1000)
  const invalid = JSON.parse(fs.readFileSync(cache, 'utf8'))
  for (const source of Object.values(invalid) as { report?: unknown }[])
    source.report = { time: 1, agent: 'codex', limits: [{ name: 'primary', usedPercent: -100 }] }
  fs.writeFileSync(cache, JSON.stringify(invalid))
  assert.deepEqual((await client.usage('global')).reports, all.reports)
  const page = usageHistory(() => all)
  page.handle('2')
  page.handle('s')
  assert.match(page.render(120)!, /19% used · 81% left/)
})

test('external Claude, Pi and OpenCode data use native accounting and project boundaries without a Fleet database', async (t) => {
  const { tmp, cwd } = repo(t)
  const { DatabaseSync } = await import('node:sqlite')
  const timestamp = new Date().toISOString()
  const child = path.join(cwd, 'src')
  fs.mkdirSync(child, { recursive: true })
  const other = path.join(tmp, 'another')
  fs.mkdirSync(other)
  const client = runClient(workspace(cwd))
  const write = (dir: string, rows: object[]) => {
    const folder = path.join(tmp, dir)
    fs.mkdirSync(folder, { recursive: true })
    fs.writeFileSync(
      path.join(folder, 'history.jsonl'),
      rows.map((r) => JSON.stringify({ timestamp, ...r })).join('\n') + '\n',
    )
  }
  const claude = (output: number) => ({
    type: 'assistant',
    cwd: child,
    sessionId: 's',
    requestId: 'rid',
    message: {
      id: 'mid',
      model: 'sonnet',
      usage: { input_tokens: 5, output_tokens: output, cache_creation_input_tokens: 2, cache_read_input_tokens: 3 },
    },
  })
  write('.claude/projects/test', [claude(1), claude(7), { ...claude(999), isApiErrorMessage: true }])
  const pi = {
    type: 'message',
    id: 'm',
    message: {
      role: 'assistant',
      model: 'pi-model',
      provider: 'example',
      usage: { input: 10, output: 3, cacheRead: 8, cacheWrite: 1 },
    },
  }
  write('.pi/agent/sessions/sub', [{ type: 'session', id: 's', cwd: other }, pi, pi])
  const opendir = path.join(tmp, '.local/share/opencode')
  fs.mkdirSync(opendir, { recursive: true })
  const db = new DatabaseSync(path.join(opendir, 'opencode.db'))
  db.exec(
    'CREATE TABLE session(id TEXT,directory TEXT); CREATE TABLE message(id TEXT,session_id TEXT,time_created INTEGER,data TEXT)',
  )
  db.prepare('INSERT INTO session VALUES (?,?)').run('s', cwd)
  db.prepare('INSERT INTO message VALUES (?,?,?,?)').run(
    'm',
    's',
    Date.now(),
    JSON.stringify({
      role: 'assistant',
      modelID: 'model',
      providerID: 'example',
      tokens: { input: 4, output: 3, reasoning: 2, cache: { read: 2, write: 1 } },
    }),
  )
  db.close()
  const project = await client.usage()
  assert.deepEqual(project.samples.map((s) => [s.agent, s.tokens]).sort(), [
    ['claude', 17],
    ['opencode', 12],
  ])
  const all = await client.usage('global')
  assert.equal(
    all.samples.reduce((n, s) => n + s.tokens, 0),
    51,
  )
  assert.equal(fs.existsSync(databaseFile()), false)
})
