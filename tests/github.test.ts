import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import { edit, read } from '../src/store/store.ts'
import { beginLeaderTurn, startWork, leaderPrompt } from '../src/runtime/orchestration/leader.ts'
import { execFile, execFileSync } from 'node:child_process'
import { repo, cli, sid, openScreen, typesKeys, task, until } from './helpers.ts'
import { reviewAction, unwatched } from '../src/runtime/orchestration/follow-pr.ts'
import { pollView, view } from '../src/store/view.ts'
import { callRuntime } from '../src/runtime/rpc/client.ts'
import { conversations, linkWork } from '../src/store/db/conversations.ts'
import { workspace } from '../src/store/workspace.ts'
import { transaction } from '../src/store/db/orchestration-connection.ts'
import { runId } from '../src/store/db/runs/run-store.ts'
import { checks, publicationRepo } from '../src/integrations/github.ts'
import { launchWork } from '../src/runtime/automations/automation.ts'
import { update } from '../src/store/settings.ts'

const url = 'https://github.com/Acme/Example/pull/42'
function githubRepo(t: Pick<import('node:test').TestContext, 'after'>, initialize = true) {
  const r = repo(t)
  const bare = path.join(r.tmp, 'remote.git')
  r.git(r.cwd, 'init', '--bare', '-b', 'main', bare)
  r.git(r.cwd, 'remote', 'add', 'origin', bare)
  r.git(r.cwd, 'push', 'origin', 'HEAD:main')
  Object.assign(r.env, { BASE: r.base, PR: path.join(r.tmp, 'pr'), CALLS: path.join(r.tmp, 'calls') })
  // Keep real git pushes and refs local. Only remote URL discovery is simulated.
  const git = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
  fs.writeFileSync(
    path.join(r.bin, 'git'),
    [
      '#!/bin/sh',
      'case " $* " in',
      '  *" remote get-url --push "*) echo "git@github.com:$PUSH.git";;',
      '  *" remote get-url "*) echo https://github.com/Acme/Example.git;;',
      '  *) exec "' + git + '" "$@";;',
      'esac',
    ].join('\n'),
    { mode: 0o755 },
  )
  r.env.PUSH = 'Acme/Example'
  r.stub(
    'gh',
    [
      "const fs=require('fs'),a=process.argv.slice(2),file=process.env.PR",
      "fs.appendFileSync(process.env.CALLS,JSON.stringify(a)+'\\n')",
      'const print=x=>console.log(JSON.stringify(x)), get=k=>a[a.indexOf(k)+1]',
      'const p=fs.existsSync(file)?JSON.parse(fs.readFileSync(file)):null',
      "if(p&&process.env.TRACK_PUSH&&a[1]==='view'){",
      "p.headRefOid=require('child_process').execFileSync('git',['ls-remote','--refs','origin','refs/heads/'+p.headRefName],{encoding:'utf8'}).split('\\t')[0]",
      'fs.writeFileSync(file,JSON.stringify(p))}',
      "if(a[1]==='graphql')return print({data:{repository:{pullRequest:{...p,...JSON.parse(process.env.REVIEW_DATA||'{}')}}}})",
      "if(get('--method')==='PUT'){",
      "if(!a.includes('sha='+p.headRefOid)||!a.includes('merge_method=squash'))process.exit(1)",
      "fs.writeFileSync(file,JSON.stringify({...p,state:'MERGED'}))",
      'if(process.env.LOSTMERGE)process.exit(1);return print({merged:true})}',
      "if(get('--method')==='POST')return print({ok:true})",
      "if(a[0]==='repo')print({defaultBranchRef:{name:'main'}})",
      "else if(a[0]==='api') console.log(process.env.BASE)",
      "else if(get('--repo')!=='github.com/acme/example')process.exit(9)",
      "else if(a[1]==='list')print(p?[p]:[])",
      "else if(a[1]==='view' && a[2]==='42')print(p)",
      "else if(a[1]==='create'){",
      "const sha=require('child_process').execFileSync('git',['ls-remote','--refs','origin','refs/heads/'+get('--head')],{encoding:'utf8'}).split('\\t')[0]",
      "fs.writeFileSync(file,JSON.stringify({number:42,url:'" +
        url +
        "',headRefName:get('--head'),baseRefName:get('--base'),isCrossRepository:false,state:'OPEN',headRefOid:sha,isDraft:a.includes('--draft'),statusCheckRollup:[]}))",
      "if(process.env.LOST)process.exit(1);console.log('" + url + "')",
      '}else process.exit(7)',
    ].join('\n'),
  )
  if (initialize) r.init()
  const patch = (fields: object) =>
    fs.writeFileSync(r.env.PR!, JSON.stringify({ ...JSON.parse(fs.readFileSync(r.env.PR!, 'utf8')), ...fields }))
  const calls = () =>
    fs
      .readFileSync(r.env.CALLS!, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
  return { ...r, bare, patch, calls }
}

function fixture(t: Pick<import('node:test').TestContext, 'after'>) {
  const r = githubRepo(t)
  const head = r.develop()
  const audit = () => r.call('audit', '--review', r.review(head))
  return { ...r, head, audit }
}

function mockFeishu(r: ReturnType<typeof repo>) {
  const mock = path.join(r.bin, 'fetch.cjs'),
    log = path.join(r.tmp, 'messages')
  fs.writeFileSync(
    mock,
    `
    global.fetch=async (hook,options)=>{
      require('fs').appendFileSync(process.env.MESSAGES,options.body+'\\n')
      if (process.env.LOST_REPLY) throw Error(hook)
      return Response.json({code:0})
    }
  `,
  )
  Object.assign(r.env, {
    NODE_OPTIONS: '--require "' + mock + '"',
    MESSAGES: log,
    FLEET_FEISHU_WEBHOOK: 'https://open.feishu.cn/open-apis/bot/v2/hook/private-token',
  })
  return () =>
    fs.existsSync(log)
      ? fs
          .readFileSync(log, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
      : []
}

function existingPr(t: Pick<import('node:test').TestContext, 'after'>) {
  const r = githubRepo(t),
    messages = mockFeishu(r)
  r.env.FLEET_FEISHU_MEMBERS = JSON.stringify({ 小李: 'ou_1' })
  fs.writeFileSync(
    r.env.PR!,
    JSON.stringify({
      url,
      number: 42,
      title: '修复缓存',
      state: 'OPEN',
      isDraft: false,
      headRefOid: r.base,
      headRefName: 'integration',
      baseRefName: 'main',
    }),
  )
  return { ...r, messages }
}

test('Feishu existing PR requests need an unambiguous open PR and named recipients', (t) => {
  const r = existingPr(t)
  const args = ['pr', 'notify', '--channel=feishu', '--mention=小李']
  assert.match(r.fail(...args).message, /no linked PR/)
  r.fail(...args, url.replace('Example', 'Other'))
  r.fail(...args, '42', '--request=approve')
  for (const name of ['all', 'default', 'unknown'])
    r.fail('pr', 'notify', '42', '--channel=feishu', '--mention=' + name)
  r.patch({ state: 'CLOSED' })
  r.fail(...args, '42')
  r.patch({ state: 'OPEN', isDraft: true })
  r.fail(...args, '42', '--request=merge')
  assert.deepEqual(r.messages(), [])
  assert.equal(r.call(...args, url).notification, 'sent')
  assert.equal(r.messages()[0].content.text, '<at user_id="ou_1">Reviewer</at>\nPR review requested: 修复缓存\n' + url)
  assert.ok(r.calls().every((a) => a[1] === 'view' && a.includes('42')))
})

test('saved PR group works without exports and records no webhook or aliases in receipts', async (t) => {
  const r = existingPr(t)
  const { configure, notificationDetails } = await import('../src/runtime/orchestration/notification-settings.ts')
  await configure(['feishu', r.env.FLEET_FEISHU_WEBHOOK!])
  await configure(['save-member', 'feishu', '小李', 'ou_2'])
  delete r.env.FLEET_FEISHU_MEMBERS
  delete r.env.FLEET_FEISHU_WEBHOOK
  assert.equal(r.call('pr', 'notify', '42', '--channel=feishu', '--mention=小李').notification, 'sent')
  assert.match(r.messages()[0].content.text, /user_id="ou_2"/)
  const { history } = notificationDetails()
  assert.equal(history[0].kind, 'PR #42 review')
  assert.equal(history[0].outcome, 'sent')
  assert.doesNotMatch(JSON.stringify(history), /private-token|ou_2|小李/)
})

for (const choice of ['Send', 'Cancel', 'changed', 'stopped'])
  test('Feishu leader asks a colleague to merge · ' + choice, async (t) => {
    const r = existingPr(t),
      state = r.history()
    state.permissions = 'auto'
    state.pr = { url, number: 42, head: r.base, repo: 'acme/example', base: 'main', branch: 'integration' }
    const run = {
      id: 'turn',
      log: path.join(r.tmp, 'turn.log'),
      live: choice === 'Cancel' ? undefined : 'session',
      owner: process.pid,
      startedAt: new Date().toISOString(),
    }
    state.leader = { state: 'running', id: 'leader', agent: { tool: 'codex', vendor: 'openai' }, attempts: [run] }
    r.replaceState(state)
    assert.match(leaderPrompt(state, [], ''), /pr notify .*--channel=CHANNEL --mention=aliases --request=review\|merge/)
    assert.doesNotMatch(leaderPrompt(state, [], '', true), /pr notify/)
    const args = ['pr', 'notify', '--channel=feishu', '--mention=小李', '--request=merge', '--json']
    const env = {
      ...r.env,
      FLEET_ROLE: 'leader',
      FLEET_TURN: run.live ?? run.id,
      FLEET_RUN: runId(r.runDir()),
    }
    const request = () =>
      promisify(execFile)(process.execPath, [cli, ...args], { cwd: r.cwd, env, timeout: 30000 }).then(
        ({ stdout }) => JSON.parse(stdout),
        (error) => ({ error: error.stdout || error.message }),
      )
    let earlyResult: unknown
    const pending = request().then((result) => (earlyResult = result))
    const [gate] = await until(
      () => {
        assert.equal(earlyResult, undefined, JSON.stringify(earlyResult))
        return r.call('gates')
      },
      'Feishu confirmation',
      (g) => g.length,
      20000,
    )
    assert.match(gate.body, /@小李.*pull\/42.*merge.*修复缓存/)
    assert.doesNotMatch(gate.body, /ou_1|private-token/)
    assert.deepEqual(gate.options, ['Cancel', 'Send'])
    assert.deepEqual(r.messages(), [])
    if (choice === 'stopped') fs.writeFileSync(run.log + '.stop', '')
    if (choice === 'changed') r.patch({ headRefOid: 'new' })
    r.call('gates', 'resolve', gate.id, '--message', choice === 'Cancel' ? 'Cancel' : 'Send')
    const result = await pending
    if (choice === 'changed') assert.match(result.error, /PR changed/)
    else if (choice === 'stopped') assert.match(result.error, /Request expired/)
    else assert.equal(result.notification, choice === 'Send' ? 'sent' : 'cancelled', JSON.stringify(result))
    if (choice === 'Send') {
      assert.match((await request()).error, /Already requested/)
      assert.match(r.messages()[0].content.text, /Please merge this PR if ready: 修复缓存/)
    }
    assert.equal(r.messages().length, choice === 'Send' ? 1 : 0)
    assert.ok(r.calls().every((a) => a[0] === 'pr' && a[1] === 'view'))
  })

test('PR local reminders use only a saved script or the desktop, without group mentions', (t) => {
  const r = existingPr(t)
  const args = ['pr', 'notify', '42']
  r.fail(...args, '--channel=command')
  r.env.NOTICE_FILE = path.join(r.tmp, 'reminder')
  r.stub(
    process.platform === 'darwin' ? 'osascript' : 'notify-send',
    "require('fs').writeFileSync(process.env.NOTICE_FILE,process.env.FLEET_NOTIFY_BODY)",
  )
  assert.equal(r.call(...args, '--channel=desktop').notification, 'sent')
  assert.equal(fs.readFileSync(r.env.NOTICE_FILE, 'utf8'), url)
  r.invoke('notify', '--channel=command', 'printf "%s" "$FLEET_NOTIFY_TITLE" > "$NOTICE_FILE"')
  r.invoke('notify', 'enable', 'command')
  assert.equal(r.call(...args, '--channel=command').notification, 'sent')
  assert.match(fs.readFileSync(r.env.NOTICE_FILE, 'utf8'), /PR review requested: 修复缓存/)
  assert.deepEqual(r.messages(), [])
})

test('PR notification flags belong only to pr notify and invalid options never reach GitHub', (t) => {
  const r = githubRepo(t)
  for (const cmd of ['notify', 'create']) assert.match(r.fail('pr', cmd, '--notify=feishu').message, /Unknown option/)
  for (const flag of ['--channel=feishu', '--mention=Ada', '--request=merge'])
    assert.match(r.fail('pr', 'create', flag).message, /Unsupported/)
  for (const args of [
    [],
    ['--channel=unknown'],
    ['--channel=off'],
    ['--channel=desktop', '--mention=Ada'],
    ['--channel=slack'],
    ['--channel=wecom', '--mention=all'],
  ])
    r.fail('pr', 'notify', ...args)
  assert.ok(!fs.existsSync(r.env.CALLS!))
})

test('PR creation never notifies, and asking separately does not republish or retry', (t) => {
  const r = fixture(t),
    messages = mockFeishu(r)
  r.env.FLEET_FEISHU_MEMBERS = JSON.stringify({ Ada: 'ou_1', Lin: 'ou_2' })
  r.audit()
  assert.equal(r.call('pr', 'create', '--title', 'Requested title').url, url)
  assert.deepEqual(messages(), [])
  r.patch({ title: 'Verified <at user_id="all">@everyone</at>' })
  r.env.LOST_REPLY = '1'
  const result = r.call('pr', 'notify', '--channel=feishu', '--mention=Ada,Lin')
  assert.equal(result.notification, 'unconfirmed')
  assert.ok(!JSON.stringify(result).includes('private-token'))
  assert.equal(r.call('pr', 'create').url, url)
  assert.equal(messages().length, 1)
  assert.equal(
    messages()[0].content.text,
    '<at user_id="ou_1">Reviewer</at> <at user_id="ou_2">Reviewer</at>\nPR review requested: Verified ＜at user_id="all"＞＠everyone＜/at＞\n' +
      url,
  )
  assert.equal(r.calls().filter((a) => a[1] === 'create').length, 1)
})

test('gate → exact Git push → draft PR → reuse → clickable URL → checks and repair', (t) => {
  const r = fixture(t)
  r.fail('pr', 'create')
  assert.ok(!fs.existsSync(r.env.CALLS!))
  r.audit()
  const messages = mockFeishu(r)
  r.env.LOST = '1'
  const p = r.call('pr', 'create', '--draft', '--title', 'My change')
  assert.deepEqual(messages(), [])
  assert.equal(p.url, url)
  assert.equal(p.draft, true)
  assert.equal(p.ci, 'none')
  assert.equal(r.call('pr', 'checks').ci, 'none')
  assert.equal(r.git(r.bare, 'rev-parse', 'integration'), r.head)
  assert.equal(r.call('pr', 'create').number, 42)
  assert.equal(r.calls().filter((a) => a[1] === 'create').length, 1)
  // With no body of its own, the PR opens with the evidence for the exact commit and says who published it.
  const created = r.calls().find((a) => a[1] === 'create')
  const body = created[created.indexOf('--body') + 1]
  assert.match(body, /^## Delivery report\n/)
  assert.ok(body.includes('| Commit | `' + r.head + '` on `integration` |'), body)
  assert.match(body, /\| Status \| Ready · gate passed for this commit \|/)
  assert.match(body, /\| Checks \| unit passed \|\n\| Review \| pass by /)
  assert.match(body, /\| Publication \| Direct · fleet pr create outside a managed leader \|/)
  assert.equal(r.invoke('pr').stdout.trim().split('\n').at(-1), url)
  assert.equal(r.invoke('status').stdout.trim().split('\n').at(-1), url)
  r.call('pr', 'open')
  assert.ok(r.calls().at(-1).includes('--web'))
  r.fail('pr', 'fix')
  r.patch({ statusCheckRollup: [{ name: 'unit', conclusion: 'FAILURE' }] })
  assert.equal(r.fail('pr', 'checks').ci, 'failed')
  assert.equal(r.call('status').progress.nextAction, 'ci_failed')
  r.patch({ statusCheckRollup: [{ name: 'unit', status: 'QUEUED' }] })
  assert.equal(r.invoke('pr', 'checks').status, 8)
  r.patch({ statusCheckRollup: null })
  assert.equal(r.invoke('pr', 'checks').status, 2)
  r.patch({ statusCheckRollup: [{ name: 'unit', conclusion: 'FAILURE' }] })
  assert.match(r.call('pr', 'fix').action, /original host/)
  r.patch({ statusCheckRollup: [], reviewDecision: 'CHANGES_REQUESTED' })
  assert.match(r.call('pr', 'fix').action, /repair/)
  assert.equal(r.call('status').progress.nextAction, 'changes_requested')
  assert.equal(r.call('status').pr.review, 'CHANGES_REQUESTED')
  r.patch({ headRefOid: r.base })
  assert.equal(r.call('pr').stale, true)
  assert.equal(r.invoke('pr', 'checks').status, 2)
  r.fail('pr', 'fix')
  r.fail('pr', 'create')
  assert.ok(!r.calls().some((a) => a.includes('merge')))
})

test('wrong target, mismatched remote and changed integration block publication', (t) => {
  const r = fixture(t)
  r.audit()
  r.fail('pr', 'create', '--base', 'integration')
  r.env.PUSH = 'Acme/Elsewhere'
  assert.match(r.fail('pr', 'create').message, /destination/)
  assert.equal(r.git(r.cwd, 'ls-remote', '--refs', 'origin', 'refs/heads/integration'), '')
  r.env.PUSH = 'Acme/Example'
  fs.writeFileSync(path.join(r.cwd, 'api'), 'after audit')
  r.commit(r.cwd)
  r.fail('pr', 'create')
  assert.equal(r.git(r.cwd, 'ls-remote', '--refs', 'origin', 'refs/heads/integration'), '')
})

test('only a GitHub origin prompts the leader to publish a gated commit', async (t) => {
  const r = repo(t)
  r.init()
  const head = r.develop()
  r.call('audit', '--review', r.review(head))
  r.call('gate')
  const dir = r.runDir()
  const state = r.history()
  state.leader = { id: 'leader', state: 'idle', agent: { tool: 'codex', vendor: 'openai' }, attempts: [] }
  r.replaceState(state)
  const check = async (expected?: string) => {
    for (const snapshot of [view(dir), (await pollView(dir)).next]) {
      assert.equal(snapshot.progress.nextAction, 'ready')
      assert.equal(snapshot.tasks.find((row) => row.task === 'leader')?.attention, expected)
    }
  }
  await check()
  r.git(r.cwd, 'remote', 'add', 'origin', 'https://github.com/Acme/Example.git')
  await check('PR ready · fleet pr allow if publishing')
  r.git(r.cwd, 'remote', 'set-url', '--push', 'origin', 'git@github.com:Acme/Other.git')
  await check()
  r.git(r.cwd, 'remote', 'set-url', 'origin', r.tmp)
  await check()
})

test('missing gh does not block the local gate, and worker cannot publish', (t) => {
  const r = fixture(t)
  r.audit()
  r.env.FLEET_ROLE = 'api'
  r.env.FLEET_RUN = 'demo'
  r.fail('pr', 'create')
  delete r.env.FLEET_ROLE
  fs.unlinkSync(path.join(r.bin, 'gh'))
  r.env.PATH = r.bin
  assert.equal(r.call('gate').state, 'pass')
  assert.match(r.fail('pr').message, /gh auth login/)
})

test('CI distinguishes absent, unknown, pending and failing contexts', () => {
  assert.equal(checks([]).ci, 'none')
  assert.equal(checks(null).ci, 'unknown')
  assert.equal(checks([{ status: 'COMPLETED' }]).ci, 'unknown')
  assert.equal(checks([{ state: 'SUCCESS' }, { conclusion: 'SKIPPED' }]).ci, 'passed')
  assert.equal(checks([{ status: 'IN_PROGRESS' }]).ci, 'pending')
  assert.equal(checks([{ state: 'PENDING' }, { conclusion: 'CANCELLED' }]).ci, 'failed')
})

test('TUI renders a verified OSC 8 link, refreshes with u and opens it with p', {
  skip: !typesKeys,
  timeout: 60000,
}, async (t) => {
  const r = fixture(t)
  r.audit()
  r.call('pr', 'create')
  r.patch({ reviewDecision: 'APPROVED' })
  const s = openScreen('node "' + cli + '" tui', 120, 26, {
    cwd: r.cwd,
    env: { ...r.env, TERM: 'xterm-256color' },
  })
  t.after(() => s.child.kill())
  await s.see('PR #42')
  assert.ok(s.raw().includes('\x1b]8;;' + url + '\x1b\\PR #42'))
  s.type('m\x18a')
  await s.see('enter open · → back')
  s.type('u')
  await s.see('PR refreshed')
  s.type('?')
  assert.match(await s.see('Review APPROVED'), /Open PR[\s\S]*Refresh PR/)
  s.type('\x1b')
  await s.see('enter open · → back')
  s.type('p')
  await s.see('Opening ' + url)
  s.type('\x1b')
  await s.see('← for agents')
  s.type('\x04')
  assert.equal(await s.exited, 0)
  assert.ok(s.raw().split('\x1b[?1049l').at(-1)?.includes(url))
  for (let n = 0; n < 60 && !r.calls().some((a) => a.includes('--web')); n++)
    await new Promise((resolve) => setTimeout(resolve, 100))
  assert.ok(r.calls().some((a) => a.includes('--web')))
})

function managed(r: ReturnType<typeof repo>, code = '') {
  r.stub(
    'codex',
    "console.log(JSON.stringify({type:'thread.started',thread_id:'" +
      sid +
      "'}))\n" +
      code +
      "\nconsole.log(JSON.stringify({type:'turn.completed'}))",
  )
  const state = r.history()
  state.leader = {
    id: 'leader',
    state: 'idle',
    timeout: 35,
    agent: { tool: 'codex', vendor: 'openai', binary: path.join(r.bin, 'codex') },
    attempts: [{ state: 'passed', id: 'prior', session: sid, evidence: 'observed' }],
  }
  state.mail = []
  r.replaceState(state)
}

test('grant wakes the original leader to publish one draft on the exact head', async (t) => {
  const r = fixture(t)
  r.audit()
  managed(
    r,
    "require('child_process').execFileSync(process.execPath,[" + JSON.stringify(cli) + ",'pr','create','--draft'])",
  )
  assert.equal(r.call('pr', 'allow', '--draft').allowed.head, r.head)
  let s
  const deadline = Date.now() + 45000
  while (Date.now() < deadline) {
    s = r.history()
    if (s.leader.attempts.length === 2 && s.leader.state !== 'running') break
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  assert.equal(s.leader.state, 'idle')
  assert.equal(s.publication, undefined)
  assert.equal(s.pr.url, url)
  assert.equal(s.pr.draft, true)
  assert.equal(r.git(r.bare, 'rev-parse', 'integration'), r.head)
  assert.equal(r.calls().filter((a) => a[1] === 'create').length, 1)
})

for (const first of ['CLI', 'Conversation'] as const)
  test(first + ' fix wakes the original managed session once per PR head and does not publish', async (t) => {
    const r = fixture(t)
    r.audit()
    r.call('pr', 'create')
    r.patch({ reviewDecision: 'CHANGES_REQUESTED' })
    managed(r)
    const ws = workspace(r.cwd)
    const dir = r.runDir()
    const run = runId(dir)
    const store = conversations(ws, 'owner')
    const { conversation } = store.send({ request: 'message', body: 'test' })
    const origin = store.origin(conversation, 'work', r.base)
    transaction((db) => linkWork(db, origin, run))
    let other
    if (first === 'Conversation') {
      const previous = process.env.PATH
      process.env.PATH = r.env.PATH
      try {
        const b = await startWork(r.cwd, 'owner', {
          conversation,
          request: 'second',
          base: r.head,
          goal: 'Other work',
          agent: 'codex',
        })
        const name = store.linked(conversation).runs!.find((row) => row.run === b.run)!.name
        const dir = r.runDir(name)
        edit(dir, (s) => beginLeaderTurn(s, { id: 'busy', state: 'running' }, s.mail, 'rules'))
        other = { dir, before: read(dir) }
      } finally {
        process.env.PATH = previous
      }
    }
    const fix = async () => {
      const { value } = await callRuntime({
        method: 'operation',
        cwd: r.cwd,
        env: r.env,
        op: 'pr',
        dir,
        runId: run,
        sub: 'fix',
        args: { linked: { conversation, run, head: r.head, number: 42, transferId: null } },
      })
      return (value as { action: string }).action
    }
    assert.equal(first === 'CLI' ? r.call('pr', 'fix', '-f', 'demo').action : await fix(), 'queued')
    assert.equal(await fix(), 'already requested')
    assert.equal(r.call('pr', 'fix', '-f', 'demo').action, 'already requested')
    const idleAfter = (count: number) =>
      until(
        () => r.history().leader,
        'leader idle after run ' + count,
        (c) => c.attempts.length === count && c.state === 'idle',
      )
    const c = await idleAfter(2)
    assert.equal(c.attempts[1].evidence, 'confirmed')
    if (first === 'CLI') {
      assert.equal(r.call('pr', 'fix', '-f', 'demo', '--retry').action, 'queued')
      await idleAfter(3)
      assert.equal(r.call('pr', 'fix', '-f', 'demo', '--retry').action, 'already requested')
      assert.equal(r.history().leader.attempts.length, 3)
    }
    if (other) assert.deepEqual(read(other.dir), other.before)
    assert.equal(r.calls().filter((a) => a[1] === 'create').length, 1)
  })

test('leader needs a human one-shot grant bound to audit, head and draft', (t) => {
  const r = fixture(t)
  r.audit()
  const s = r.history()
  s.leader = { state: 'running', id: 'leader', agent: { tool: 'codex', vendor: 'openai' }, attempts: [{ id: 'turn' }] }
  r.replaceState(s)
  Object.assign(r.env, {
    FLEET_ROLE: 'leader',
    FLEET_TURN: 'turn',
    FLEET_RUN: runId(r.runDir()),
  })
  const messages = mockFeishu(r)
  r.fail('pr', 'create')
  r.fail('pr', 'allow')
  delete r.env.FLEET_ROLE
  r.call('pr', 'allow', '--draft')
  r.audit()
  r.env.FLEET_ROLE = 'leader'
  r.fail('pr', 'create', '--draft')
  delete r.env.FLEET_ROLE
  r.call('pr', 'allow', '--draft')
  r.env.FLEET_ROLE = 'leader'
  r.fail('pr', 'create')
  assert.equal(r.git(r.cwd, 'ls-remote', 'origin', 'refs/heads/integration'), '')
  assert.equal(r.call('pr', 'create', '--draft').url, url)
  assert.deepEqual(messages(), [])
  r.fail('pr', 'create', '--draft')
})

test('a reverted out-of-scope file in a merged side branch blocks publication', (t) => {
  const r = fixture(t)
  r.git(r.cwd, 'switch', '-c', 'side')
  const f = path.join(r.cwd, 'outside')
  fs.writeFileSync(f, 'private')
  r.commit(r.cwd)
  fs.unlinkSync(f)
  r.commit(r.cwd)
  r.git(r.cwd, 'switch', 'integration')
  r.git(r.cwd, 'merge', '--no-ff', 'side', '-m', 'merge')
  const head = r.git(r.cwd, 'rev-parse', 'HEAD')
  assert.match(r.fail('audit', '--review', r.review(head)).error, /history/)
  r.fail('pr', 'create')
  assert.equal(r.git(r.cwd, 'ls-remote', 'origin', 'refs/heads/integration'), '')
})

test('PR refresh distinguishes pending review, closed and merged on the same commit', async (t) => {
  const r = fixture(t)
  r.audit()
  r.call('pr', 'create')
  for (const [state, expected] of [
    ['OPEN', 'awaiting_review'],
    ['CLOSED', 'pr_closed'],
    ['MERGED', 'merged'],
  ]) {
    r.patch({ state, reviewDecision: '', statusCheckRollup: [] })
    if (state === 'CLOSED') {
      const dir = r.runDir()
      await callRuntime({ method: 'job', dir, job: { kind: 'view' }, env: r.env })
    } else r.call('pr')
    assert.equal(r.call('status').progress.nextAction, expected)
  }
})

async function ruleRun(t: import('node:test').TestContext, mode: 'draft' | 'ready' | 'merge') {
  const r = githubRepo(t, false)
  const { PATH, PUSH } = process.env
  Object.assign(process.env, { PATH: r.env.PATH, PUSH: r.env.PUSH })
  t.after(() => {
    process.env.PATH = PATH
    if (PUSH === undefined) delete process.env.PUSH
    else process.env.PUSH = PUSH
  })
  r.stub('claude', "throw Error('No model in publication tests')")
  const ws = workspace(r.cwd)
  const provider = 'anthropic'
  const owner = conversations(ws, 'owner', {
    route: JSON.stringify(['claude', null, provider, provider]),
    storage: 'local',
  })
  update((p) => {
    p.workMode = 'workers'
  })
  const { conversation } = owner.send({
    request: 'opening',
    body: 'Hello',
    options: { workMode: 'workers', permissions: 'ask' },
  })
  const base = r.base
  const publication = { repo: publicationRepo(r.cwd), mode }
  const id = owner.saveAutomation(conversation, 'Implement', 'current', undefined, { base, publication })
  const rule = owner.automations(conversation)[0]
  assert.deepEqual(rule.work?.publication, publication)
  const start = () => launchWork(owner, ws, 'owner', conversation, rule, 'once')
  process.env.PUSH = 'other/other'
  await assert.rejects(start(), /Push destination/)
  process.env.PUSH = r.env.PUSH
  const receipt = await start()
  const { name } = receipt
  assert.deepEqual(await start(), receipt)
  const dir = r.runDir(name)
  const current = () => read(dir)
  assert.equal(current().autoPublish, mode)
  const reviewer = { tool: 'native', provider }
  r.init({ name, reviewer, tasks: [task('api', reviewer)], singleVendorReason: 'Independent offline sessions' })
  const head = r.develop()
  assert.match(r.fail('pr', 'create').message, /audit|gate/i)
  r.call('audit', '--review', r.review(head))
  return { r, head, dir, current, revoke: () => owner.revokeAutomation(conversation, id) }
}

test('a matching PR without a creation receipt never starts an automatic merge', async (t) => {
  const { r, current } = await ruleRun(t, 'merge')
  r.env.LOST = '1'
  assert.match(r.fail('pr', 'create').message, /PR creation unconfirmed/)
  assert.equal(current().follow, undefined)
  assert.match(r.fail('pr', 'create').message, /only follows a PR created by this Run/)
  assert.equal(r.calls().filter((args) => args.includes('PUT')).length, 0)
})

test('revocation between a monitor snapshot and its merge claim wins', async (t) => {
  const { dir, revoke, current, head } = await ruleRun(t, 'merge')
  assert.throws(
    () =>
      edit(dir, (s) => {
        assert.equal(s.startRequest?.automation?.active, true)
        revoke()
        s.follow = {
          number: 42,
          url,
          repo: 'acme/example',
          branch: 'integration',
          base: 'main',
          head,
          audit: s.audits.at(-1)!.id,
          rounds: [],
          startRepairs: 0,
          phase: 'merging',
        }
      }),
    /merge authorization changed/,
  )
  assert.equal(current().follow, undefined)
})

test('a draft automation binds its publication to the audited head and cannot turn ready on retry', async (t) => {
  const { r, dir, head, current, revoke } = await ruleRun(t, 'draft')
  edit(dir, (s) => {
    s.leader!.state = 'running'
    s.leader!.attempts.push({
      id: 'turn',
      session: sid,
      evidence: 'observed',
      argv: [],
      log: '',
      state: 'running',
      startedAt: new Date().toISOString(),
    })
  })
  Object.assign(r.env, { FLEET_ROLE: 'leader', FLEET_TURN: 'turn', FLEET_RUN: runId(dir) })
  assert.match(r.invoke('pr', 'create').stderr, /draft PRs only/)
  assert.equal(r.git(r.cwd, 'ls-remote', 'origin', 'refs/heads/integration'), '')
  assert.equal(r.call('pr', 'create', '--draft').url, url)
  assert.equal(current().pr?.head, head)
  assert.equal(current().follow, undefined)
  edit(dir, (s) => {
    s.autoPublish = 'ready'
  })
  assert.match(r.invoke('pr', 'create').stderr, /publication policy changed/)
  edit(dir, (s) => {
    s.autoPublish = 'draft'
  })
  revoke()
  assert.match(r.invoke('pr', 'create', '--draft').stderr, /publication revoked/)
})

for (const [mode, ready] of [
  ['draft', false],
  ['ready', true],
] as const)
  test('--publish ' + mode + ' at startup lets the leader publish without a separate grant', (t) => {
    const r = fixture(t)
    r.audit()
    const s = r.history()
    s.leader = {
      state: 'running',
      id: 'leader',
      agent: { tool: 'codex', vendor: 'openai' },
      attempts: [{ id: 'turn' }],
    }
    s.autoPublish = mode
    r.replaceState(s)
    Object.assign(r.env, {
      FLEET_ROLE: 'leader',
      FLEET_TURN: 'turn',
      FLEET_RUN: runId(r.runDir()),
    })
    if (ready) assert.equal(r.call('pr', 'create').url, url)
    else {
      assert.match(r.invoke('pr', 'create').stderr, /draft PRs only/)
      assert.equal(r.git(r.cwd, 'ls-remote', 'origin', 'refs/heads/integration'), '')
      assert.equal(r.call('pr', 'create', '--draft').url, url)
    }
  })

test('edits outside Fleet revoke the audit before a push even when the integration SHA is unchanged', (t) => {
  const r = fixture(t)
  r.audit()
  const worker = r.history().tasks[0]
  const file = path.join(worker.worktree, 'api')
  const source = fs.readFileSync(file)
  fs.writeFileSync(file, 'manual edit')
  assert.match(r.fail('pr', 'create').message, /Worker checkout changed/)
  assert.equal(fs.existsSync(r.env.CALLS!), false)
  fs.writeFileSync(file, source)
  assert.equal(r.history().audits.at(-1).state, 'superseded')
  assert.match(r.fail('gate').message, /stale or failed audit/)
  r.audit()
  assert.equal(r.call('gate').state, 'pass')
  fs.writeFileSync(path.join(r.cwd, 'api'), 'another edit')
  assert.match(r.fail('pr', 'create').message, /Integration checkout changed/)
  assert.equal(fs.existsSync(r.env.CALLS!), false)
})

const page = (...nodes: object[]) => ({ nodes, pageInfo: { hasNextPage: false } })
function reviewed(oid: string, ci = 'SUCCESS') {
  return {
    author: { login: 'author' },
    assignees: page({ login: 'owner' }),
    reviewDecision: 'APPROVED',
    latestOpinionatedReviews: page({ state: 'APPROVED', commit: { oid }, author: { login: 'peer' } }),
    reviewRequests: { totalCount: 0 },
    reviewThreads: page(),
    mergeStateStatus: 'CLEAN',
    commits: page({ commit: { oid, statusCheckRollup: { state: ci } } }),
  }
}

test('merge needs current independent approval, complete discussions and positive checks', () => {
  const p = { headRefOid: 'new', isDraft: false, ...reviewed('new') }
  const decide = (patch: object) => reviewAction({ ...p, ...patch }, 'new')
  assert.equal(decide({}), 'merge')
  assert.equal(decide({ latestOpinionatedReviews: reviewed('old').latestOpinionatedReviews }), 'review')
  assert.equal(decide({ author: { login: 'peer' } }), 'review')
  assert.equal(decide({ author: { login: 'Peer' } }), 'review')
  assert.equal(decide({ reviewRequests: { totalCount: 1 } }), 'review')
  assert.equal(decide({ mergeStateStatus: 'BLOCKED' }), 'blocked')
  assert.equal(decide({ isDraft: true }), 'blocked')
  assert.equal(decide({ ...reviewed('new', 'FAILURE'), mergeStateStatus: 'DIRTY' }), 'conflict')
  for (const ci of ['PENDING', 'EXPECTED', '']) assert.equal(decide(reviewed('new', ci)), 'checks')
  assert.equal(decide(reviewed('new', 'FAILURE')), 'repair')
  for (const oid of ['old', 'new']) {
    const action = oid === 'new' ? 'repair' : 'unresolved'
    assert.equal(decide({ latestOpinionatedReviews: page({ state: 'CHANGES_REQUESTED', commit: { oid } }) }), action)
    assert.equal(
      decide({ reviewThreads: page({ isResolved: false, comments: page({ originalCommit: { oid } }) }) }),
      action,
    )
  }
  assert.throws(() => decide({ reviewThreads: { nodes: [], pageInfo: { hasNextPage: true } } }), /Incomplete/)
  assert.throws(() => decide({ headRefOid: 'unexpected' }), /head changed/)
})

function automated(r: ReturnType<typeof fixture>, rounds?: string[]) {
  managed(r)
  const dir = r.runDir()
  const read = () => r.history()
  const s = read()
  s.autoPublish = 'merge'
  if (rounds) s.follow = { ...s.pr, audit: s.gated, startRepairs: 0, rounds, phase: 'review' }
  r.replaceState(s)
  const mod = new URL('../src/runtime/orchestration/follow-pr.ts', import.meta.url).href
  const poll = () =>
    execFileSync(
      process.execPath,
      ['--input-type=module', '-e', 'import {pollPR} from ' + JSON.stringify(mod) + '; pollPR(process.argv[1])', dir],
      // A repair poll runs the full publication gate and a Git push. Use the same limit as a CLI invocation.
      { env: r.env, cwd: r.cwd, stdio: 'pipe', timeout: 30000 },
    )
  return { read, poll }
}

for (const ci of ['SUCCESS', 'FAILURE']) {
  test(
    'automation merge checks the exact reviewed commit and never takes instructions from PR feedback · ' + ci,
    async (t) => {
      const { r, dir, current, head } = await ruleRun(t, 'merge')
      edit(dir, (s) => {
        s.leader!.state = 'idle'
        s.leader!.attempts.push({
          id: 'leader',
          session: sid,
          state: 'passed',
          startedAt: new Date().toISOString(),
          argv: [],
          log: '',
        })
        for (const item of s.mail) if (item.to === 'leader') item.status = 'processed'
      })
      r.env.REVIEW_DATA = JSON.stringify(reviewed(head, ci))
      r.call('pr', 'create')
      await until(
        current,
        'the monitor to settle',
        (s) => ['merged', 'paused', 'failed'].includes(s.follow?.phase ?? ''),
        18000,
      )
      const state = current()
      assert.equal(state.follow?.phase, ci === 'SUCCESS' ? 'merged' : 'paused', state.follow?.error)
      assert.equal(
        state.mail.some((m) => m.kind === 'pr_feedback'),
        false,
      )
      assert.equal(r.calls().filter((args) => args.includes('PUT')).length, ci === 'SUCCESS' ? 1 : 0)
    },
  )
}

test('opt-in publication starts a monitor, reconciles a lost merge reply and mentions the owner once', async (t) => {
  const r = fixture(t)
  r.audit()
  const { read, poll } = automated(r)
  r.env.REVIEW_DATA = JSON.stringify(reviewed(r.head))
  r.env.LOSTMERGE = '1'
  r.fail('pr', 'create', '--draft')
  r.call('pr', 'create')
  await until(read, 'the follow-up to finish', (s) => s.follow.phase === 'failed' || s.follow.notification)
  const f = read().follow
  assert.equal(f.phase, 'merged', JSON.stringify(f))
  assert.equal(f.notification, 'sent')
  assert.equal(read().pr.ci, 'passed')
  poll()
  const writes = r.calls().filter((a) => a.includes('--method'))
  assert.equal(writes.length, 2)
  assert.ok(writes[0].includes('sha=' + r.head))
  assert.ok(writes[1].includes('POST') && writes[1].at(-1).includes('@owner'))
})

test('follow-up outlasts a GitHub outage and a killed monitor, and reports a conflict', async (t) => {
  const r = fixture(t)
  r.audit()
  const { read } = automated(r)
  const down = path.join(r.tmp, 'down')
  const gh = path.join(r.bin, 'gh')
  fs.writeFileSync(
    gh,
    fs
      .readFileSync(gh, 'utf8')
      .replace(
        'const print=',
        "if(a[1]==='graphql'&&fs.existsSync(" +
          JSON.stringify(down) +
          ")){console.error('gh: Bad gateway (HTTP 502)');process.exit(1)}\nconst print=",
      ),
  )
  fs.writeFileSync(down, '')
  r.env.REVIEW_DATA = JSON.stringify({ ...reviewed(r.head), mergeStateStatus: 'DIRTY' })
  r.call('pr', 'create')
  const asked = () => r.calls().filter((a) => a[1] === 'graphql').length
  await until(asked, 'the monitor to ask GitHub')
  const { pid } = read().follow
  assert.equal(read().follow.phase, 'review')
  fs.unlinkSync(down)
  await until(read, 'the conflict', (s) => s.follow.phase === 'conflict')
  assert.equal(read().follow.pid, pid)
  const [leader] = r.call('status').tasks
  assert.match(leader.attention, /PR #42 · Merge conflict with main/)
  // Opening the Run again finds the dead monitor before the minute is over.
  process.kill(pid, 'SIGKILL')
  await until(read, 'the monitor to be gone', unwatched)
  const dir = r.runDir()
  const { sessionChannel } = await import('../src/runtime/rpc/session.ts')
  async function reopen(previous: number) {
    const channel = sessionChannel({ method: 'leaderStream', dir, env: r.env }, () => {})
    channel.done.catch(() => {})
    try {
      const restarted = await until(read, 'a new monitor', (s) => s.follow.pid && s.follow.pid !== previous)
      return restarted.follow.pid
    } finally {
      channel.detach()
    }
  }
  const replacement = await reopen(pid)
  process.kill(replacement, 'SIGKILL')
  await until(read, 'the replacement to be gone', unwatched)
  // Reopen from the state a crash before the first claim would have left.
  const unclaimed = read()
  delete unclaimed.follow.pid
  delete unclaimed.follow.startedAt
  unclaimed.follow.phase = 'review'
  r.replaceState(unclaimed)
  await reopen(replacement)
  r.call('pr', 'pause')
})

test('third repair wakes once per head and never merges with outstanding feedback', async (t) => {
  const r = fixture(t)
  r.audit()
  r.call('pr', 'create')
  const { poll, read } = automated(r, ['one', 'two'])
  r.patch(reviewed(r.head, 'FAILURE'))
  poll()
  await until(
    read,
    'the second leader turn to finish',
    (s) => s.leader.attempts.length >= 2 && s.leader.state !== 'running',
  )
  poll()
  assert.equal(read().leader.attempts.length, 2)
  assert.equal(read().follow.phase, 'repairing')
  assert.equal(read().pr.ci, 'failed')
  assert.deepEqual(read().follow.rounds, ['one', 'two', r.head])
  assert.equal(read().mail.filter((m: { kind: string }) => m.kind === 'pr_feedback').length, 1)
  assert.ok(!r.calls().some((a) => a.includes('--method')))
  // A new gate publishes on the same branch. Approval on the old commit cannot authorize the fix.
  r.env.TRACK_PUSH = '1'
  r.call(
    'repair',
    '--plan',
    r.file({ tasks: [{ ...task('fix'), paths: ['api'] }] }),
    '--reason',
    'boundary',
    '--commit',
    r.head,
  )
  const { worktree, brief } = r.call('claim', 'fix')
  r.call('bind', 'fix', '--brief', brief.id, '--session', 'fix-session')
  fs.writeFileSync(path.join(worktree, 'api'), 'fixed\n')
  r.commit(worktree)
  const next = r.integrate('fix', '--session', 'fix-session')
  r.call('audit', '--review', r.review(next))
  r.call('gate')
  const deliveryModule = new URL('../src/runtime/orchestration/delivery.ts', import.meta.url).href
  assert.throws(
    () =>
      execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          'import {delivery} from ' +
            JSON.stringify(deliveryModule) +
            '; delivery(process.argv[1], "create", {}, {pid: process.pid, startedAt: "stale"})',
          r.runDir(),
        ],
        { env: r.env, cwd: r.cwd, stdio: 'pipe' },
      ),
    /PR monitor changed/,
  )
  assert.equal(r.git(r.bare, 'rev-parse', 'integration'), r.head)
  // GitHub takes the push and then stops answering. The next look finds a head this Run pushed itself.
  const gh = path.join(r.bin, 'gh')
  const working = fs.readFileSync(gh, 'utf8')
  const pushed =
    "require('child_process').execFileSync('git',['--git-dir'," +
    JSON.stringify(r.bare) +
    ",'rev-parse','integration'],{encoding:'utf8'}).trim()"
  fs.writeFileSync(
    gh,
    working.replace(
      'const print=',
      'if(' +
        pushed +
        '===' +
        JSON.stringify(next) +
        "){console.error('gh: Bad gateway (HTTP 502)');process.exit(1)}\nconst print=",
    ),
  )
  assert.throws(poll, /Bad gateway/)
  assert.deepEqual([read().follow.head, read().follow.pushing], [r.head, next])
  fs.writeFileSync(gh, working)
  poll()
  assert.equal(read().follow.pushing, undefined)
  assert.equal(read().follow.head, next)
  assert.equal(r.git(r.bare, 'rev-parse', 'integration'), next)
  r.patch({ ...reviewed(next), latestOpinionatedReviews: reviewed(r.head).latestOpinionatedReviews })
  poll()
  assert.equal(read().follow.phase, 'review')
  r.patch(reviewed(next))
  poll()
  assert.equal(read().follow.phase, 'merged')
  assert.equal(r.calls().filter((a) => a[1] === 'create').length, 1)
})

test('a fourth repair is refused and the author is notified once when no assignee exists', {
  timeout: 90000,
}, async (t) => {
  const r = fixture(t)
  r.audit()
  r.call('pr', 'create')
  const { poll, read } = automated(r, ['one', 'two', 'three'])
  r.patch({ ...reviewed(r.head, 'FAILURE'), assignees: page() })
  poll()
  poll()
  assert.equal(read().follow.phase, 'exhausted')
  const pending = () => r.call('status').tasks.filter((row: { attention?: string }) => row.attention)
  const [leader, ...others] = pending()
  assert.equal(leader?.task, 'leader')
  assert.match(leader.attention, /PR #42.*repair limit/i)
  assert.equal(others.length, 0)
  if (typesKeys) {
    const screen = openScreen('node "' + cli + '" --resume demo', 130, 24, {
      cwd: r.cwd,
      env: { ...r.env, TERM: 'xterm-256color' },
    })
    t.after(() => {
      if (screen.child.exitCode === null) screen.child.kill()
    })
    await screen.see('Needs You 1 · F2 to view')
    screen.type('\x1bOQ')
    await screen.see(/Needs you 1[\s\S]*leader[\s\S]*PR #42 · Review manually/)
    screen.type('\x1b[C\x04')
    assert.equal(await screen.exited, 0)
  }
  const writes = r.calls().filter((a) => a.includes('--method'))
  assert.equal(writes.length, 1)
  assert.ok(writes[0].includes('POST') && writes[0].at(-1).includes('@author'))
  r.fail('pr', 'follow', '--retry')
  r.patch({ state: 'CLOSED' })
  r.call('pr')
  assert.deepEqual(pending(), [])
})

test('follow-up rejects a replaced PR head and invalidated local evidence, and respects pause', (t) => {
  const r = fixture(t)
  r.audit()
  r.call('pr', 'create')
  const { poll, read } = automated(r, [])
  r.patch({ ...reviewed(r.head), headRefOid: r.base })
  assert.throws(poll, /changed outside Fleet/)
  r.patch({ headRefOid: r.head })
  fs.writeFileSync(path.join(r.cwd, 'api'), 'changed')
  assert.throws(poll, /checkout changed/)
  r.call('pr', 'pause')
  poll()
  assert.equal(read().follow.phase, 'paused')
  assert.ok(!r.calls().some((a) => a.includes('--method')))
})

test('revoking a phone during a blocked publication grant leaves no permission or wake', async (t) => {
  const r = fixture(t)
  r.audit()
  managed(r)
  r.call('gate')
  const { DatabaseSync } = await import('node:sqlite')
  const { databaseFile } = await import('../src/store/db/orchestration-connection.ts')
  const { registry } = await import('../src/server/devices.ts')
  const ws = workspace(r.cwd)
  const origin = 'https://phone.example'
  const devices = registry(ws, origin)
  await devices.exchange(devices.invite(['code', 'publish']))
  const device = devices.list()[0].id
  const dir = r.runDir()
  const request = { device, origin, ws, input: { runId: runId(dir), kind: 'summary' } }
  const mod = new URL('../src/runtime/orchestration/remote-code.ts', import.meta.url).href
  const script = `import {remoteCode} from ${JSON.stringify(mod)}
    const req = JSON.parse(process.argv[1])
    const {target} = remoteCode({...req, action:'repository'})
    remoteCode({...req, action:'publish', input:{runId:req.input.runId, target}})`
  const writer = new DatabaseSync(databaseFile())
  writer.exec('BEGIN IMMEDIATE')
  const pending = promisify(execFile)(
    process.execPath,
    ['--input-type=module', '-e', script, JSON.stringify(request)],
    { env: r.env, cwd: r.cwd },
  )
  const denied = assert.rejects(pending, /Access revoked/)
  try {
    await until(() => fs.existsSync(path.join(dir, 'writing')), 'publication writer', Boolean, 8000)
    devices.revoke(device)
  } finally {
    writer.exec('ROLLBACK')
    writer.close()
  }
  await denied
  const state = r.history()
  assert.equal(state.publication, undefined)
  assert.equal(
    state.mail.some((item: { type: string }) => item.type === 'publication_allowed'),
    false,
  )
})

test('phone merge rechecks publication grant, commit, independent review and CI on the bound PR', async (t) => {
  const r = fixture(t)
  r.audit()
  r.call('pr', 'create')
  const { remoteDirectory } = await import('../src/devices/scope.ts')
  const { registry } = await import('../src/server/devices.ts')
  const { workspace } = await import('../src/store/workspace.ts')
  const { runId } = await import('../src/store/db/runs/run-store.ts')
  const ws = workspace(r.cwd)
  const id = runId(r.runDir())
  const origin = 'https://phone.example'
  fs.mkdirSync(remoteDirectory(), { recursive: true, mode: 0o700 })
  const devices = registry(ws, origin)
  await devices.exchange(devices.invite(['code', 'publish']))
  const device = devices.list()[0].id
  const mod = new URL('../src/runtime/orchestration/remote-code.ts', import.meta.url).href
  const invoke = (action: string, input: object) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          'import {remoteCode} from ' +
            JSON.stringify(mod) +
            '; console.log(JSON.stringify(remoteCode(JSON.parse(process.argv[1]))))',
          JSON.stringify({ device, origin, ws, action, input: { ...input, runId: id } }),
        ],
        { env: r.env, cwd: r.cwd, encoding: 'utf8', stdio: 'pipe' },
      ),
    )
  // A stale sibling sorts first in the workspace. It must not mask demo.
  r.init({ name: 'abandoned', branch: 'unused' })
  fs.renameSync(r.runDir('abandoned'), path.join(r.tmp, 'moved'))
  const { target } = invoke('repository', { kind: 'summary' })
  assert.equal(target.head, r.head)
  r.env.REVIEW_DATA = JSON.stringify(reviewed(r.head, 'PENDING'))
  assert.throws(() => invoke('merge', { target }), /PR not ready/)
  r.env.REVIEW_DATA = JSON.stringify(reviewed(r.head))
  assert.throws(() => invoke('merge', { target: { ...target, head: r.base } }), /Delivery changed/)
  // Queue a message while the final gate is walking the integration checkout.
  // The two PR reads are complete, but Fleet must still observe the new work.
  const original = r.bin + '/git'
  const saved = fs.readFileSync(original, 'utf8')
  const queue = r.tmp + '/queue.mjs'
  const store = new URL('../src/store/store.ts', import.meta.url).href
  const protocol = new URL('../src/runtime/orchestration/protocol.ts', import.meta.url).href
  fs.writeFileSync(
    queue,
    `import {edit} from ${JSON.stringify(store)}
    import {post} from ${JSON.stringify(protocol)}
    edit(${JSON.stringify(r.runDir())},s=>post(s,'user','leader','Wait for my review'))`,
  )
  fs.writeFileSync(r.env.CALLS!, '')
  fs.writeFileSync(
    original,
    [
      '#!/bin/sh',
      'case " $* " in *" diff "*)',
      'if [ -f "$QUEUE" ] && [ "$(grep -c graphql "$CALLS")" = 2 ]; then',
      'node "$QUEUE" && rm "$QUEUE" || exit 1',
      'fi;; esac',
      saved,
    ].join('\n'),
  )
  r.env.QUEUE = queue
  assert.throws(() => invoke('merge', { target }), /Delivery changed/)
  assert.equal(r.history().mail.at(-1).body, 'Wait for my review')
  const state = r.history()
  state.mail.at(-1).status = 'processed'
  r.replaceState(state)
  fs.writeFileSync(r.env.CALLS!, '')
  fs.writeFileSync(
    queue,
    `import {edit} from ${JSON.stringify(store)}
    edit(${JSON.stringify(r.runDir())},s=>{s.tasks[0].attachment={pid:${process.pid}}})`,
  )
  assert.throws(() => invoke('merge', { target }), /Release attached sessions/)
  assert.equal(
    r.calls().some((a) => a.includes('PUT')),
    false,
  )
  fs.writeFileSync(original, saved)
  r.replaceState(state)
  assert.equal(invoke('merge', { target }).status, 'merged')
  assert.equal(r.history().pr.state, 'MERGED')
  devices.revoke(device)
  assert.throws(() => invoke('merge', { target }), /Access revoked/)
  assert.equal(r.calls().filter((a) => a.includes('PUT')).length, 1)
})
