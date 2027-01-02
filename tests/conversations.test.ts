import { deviceRegistry, requireCurrentGrant } from '../src/devices/registry.ts'
import { scope } from '../src/devices/scope.ts'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs'
import { runId } from '../src/store/db/runs/run-store.ts'
import { dirname } from 'node:path'
import { pullRequest, repo, testFolder, native, task, until } from './helpers.ts'
import { init } from '../src/store/plan.ts'
import { bind, claim, finish } from '../src/runtime/orchestration/workers.ts'
import { nativeBrief } from '../src/governance/brief.ts'
import { asked } from '../src/store/rules.ts'
import {
  askOwner,
  leaderTurnRoot,
  verifyWorkStart,
  explainWork,
  followWork,
  start,
  startWork,
  reply,
} from '../src/runtime/orchestration/leader.ts'
import { callers } from '../src/runtime/orchestration/caller.ts'
import { audit, gate } from '../src/governance/audit.ts'
import { managedLeader, edit, findRunById, read, selectRuns } from '../src/store/store.ts'
import { settings, update } from '../src/store/settings.ts'
import { workspace } from '../src/store/workspace.ts'
import { storage } from '../src/store/storage.ts'
import { confirm } from '../src/runtime/orchestration/protocol.ts'
import { conversations } from '../src/store/db/conversations.ts'
import { databaseFile, query, schemaVersion, transaction } from '../src/store/db/orchestration-connection.ts'
import { snapshot, restore, checkChatIdle } from '../src/store/db/backups.ts'
import { launchWork, checkFirst, tick, recoverSchedule, type TimerJob } from '../src/runtime/automations/automation.ts'
import { conversationPrompt } from '../src/runtime/conversations/conversation.ts'

function setup(t: TestContext) {
  const { cwd, env } = testFolder(t)
  const ws = workspace(cwd)
  assert.equal(ws.repository, false)
  return { cwd, env, ws, chat: conversations(ws, 'owner') }
}

const first = { request: 'start', body: 'What changed?\nGive me the details.' }

test('conversation summaries use the opening line, current turn and last item time', (t) => {
  const { chat } = setup(t)
  const { conversation, input } = chat.send(first)
  const summary = () => chat.list()[0]
  transaction((db) =>
    db.prepare('UPDATE conversation_items SET created_at=? WHERE id=?').run('2025-05-04 06:07:08', input),
  )
  assert.equal(summary().title, 'What changed?')
  assert.equal(summary().state, 'queued')
  assert.equal(summary().updatedAt, '2025-05-04T06:07:08Z')
  const turn = chat.claim(conversation)!
  assert.equal(summary().state, 'running')
  chat.submitting(turn)
  chat.accepted(turn)
  chat.send({ conversation, request: 'later', body: 'Later' })
  assert.equal(summary().state, 'running')
  const reply = chat.settle(turn, 'Answer')
  assert.equal(summary().state, 'queued')
  const items = chat.history(conversation)!
  assert.equal(items[0].createdAt, '2025-05-04T06:07:08Z')
  assert.equal(items.at(-1)?.id, reply)
  assert.equal(summary().updatedAt, items.at(-1)?.createdAt)
  const next = chat.claim(conversation)!
  chat.stop(next, 'claimed')
  assert.equal(summary().state, 'idle')
  assert.equal(summary().title, 'What changed?')
})

function stubbedRepo(t: TestContext) {
  const r = repo(t)
  const previous = process.env.PATH
  process.env.PATH = r.env.PATH
  t.after(() => {
    process.env.PATH = previous
  })
  r.stub('codex', "throw Error('Admission cannot launch the agent')")
  return r
}

function project(t: TestContext) {
  const r = stubbedRepo(t)
  const ws = workspace(r.cwd)
  const chat = conversations(ws, 'owner')
  const { conversation } = chat.send(first)
  const request = { conversation, request: 'a', base: r.base, agent: 'codex' as const, goal: 'Implement A' }
  return { r, ws, chat, request }
}

function workersChat(t: TestContext) {
  const r = stubbedRepo(t)
  const ws = workspace(r.cwd)
  const native = { route: JSON.stringify(['claude', null, 'anthropic', 'anthropic']), storage: 'local' }
  const chat = conversations(ws, 'owner', native)
  const self = chat.send(first)
  assert.throws(() => chat.saveAutomation(self.conversation, 'rule', 'current'), /Workers/)
  update((profile) => {
    profile.workMode = 'workers'
  })
  function open(request: string) {
    const { conversation } = chat.send({ request, body: 'Begin', options: { workMode: 'workers', permissions: 'ask' } })
    const turn = chat.claim(conversation)!
    chat.submitting(turn, request)
    chat.settle(turn, 'Ready')
    return conversation
  }
  const conversation = open('first-worker')
  const rule = chat.saveAutomation(conversation, 'Summarize', 'current')
  return { r, ws, native, chat, conversation, rule, open }
}

test('paired summaries count settled replies and omit rule details, other owners and revoked rules', (t) => {
  const { chat, ws, conversation, rule, open } = workersChat(t)
  const phone = conversations(ws, 'owner', undefined, { remoteOnly: true })
  const other = conversations(ws, 'other', undefined, { remoteOnly: true })
  assert.deepEqual(other.deviceSchedules(), [])
  assert.deepEqual(other.deviceUsage(), [])
  assert.deepEqual(phone.deviceSchedules(), [{ conversation, paused: false }])
  assert.deepEqual(
    phone.deviceUsage().map(({ route, ...stats }) => stats),
    [{ chats: 1, turns: 1, reported: 0, tokens: 0 }],
  )
  const second = open('worker-two')
  chat.send({ request: 'followup', conversation: second, body: 'Question' })
  const turn = chat.claim(second)!
  chat.submitting(turn, 'worker-two')
  assert.equal(phone.deviceUsage()[0].turns, 2)
  chat.settle(turn, 'Answer', 75)
  assert.deepEqual(
    phone.deviceUsage().map(({ route, ...stats }) => stats),
    [{ chats: 2, turns: 3, reported: 1, tokens: 75 }],
  )
  chat.revokeAutomation(conversation, rule)
  assert.deepEqual(phone.deviceSchedules(), [])
})

test('a work rule starts one autonomous Run per request and shares only its gated result', async (t) => {
  const { chat, ws, r, conversation } = workersChat(t)
  const id = chat.saveAutomation(conversation, 'Implement A', 'new', conversation, { base: r.base })
  const rule = chat.automations(conversation)[0]
  assert.equal(rule.id, id)
  assert.throws(() => chat.runAutomation(conversation, id, 'chat'), /Unknown or revoked/)
  const start = () => launchWork(chat, ws, 'owner', conversation, rule, 'work-once')
  const receipt = await start()
  assert.notEqual(receipt.conversation, conversation)
  assert.deepEqual(await start(), receipt)
  assert.deepEqual(chat.queuedRuns(conversation), [{ name: receipt.name, run: receipt.run }])
  assert.deepEqual(chat.queuedRuns(receipt.conversation), chat.queuedRuns(conversation))
  const dir = findRunById(selectRuns(ws), receipt.run)!
  const run = read(dir)
  assert.equal(run.permissions, 'auto')
  assert.equal(asked(run.mail), false)
  assert.equal(run.autoPublish, undefined)
  assert.equal(run.leader?.goal, 'Implement A')
  assert.equal(run.leader?.agent.tool, 'claude')
  assert.equal(chat.list(receipt.conversation)[0].opening, 'Implement A')
  assert.equal(chat.linked(receipt.conversation).runs?.at(0)?.run, receipt.run)
  assert.equal(chat.claim(receipt.conversation), undefined)
  const commit = await auditWork(r, dir)
  assert.equal(gate(dir).state, 'pass')
  assert.equal(gate(dir).state, 'pass')
  const result = chat.history(receipt.conversation)!.at(-1)!
  assert.equal(result.from, 'result')
  assert.equal(result.passive, true)
  const reports = chat.history(conversation)!.filter((i) => i.from === 'report')
  assert.equal(reports.length, 1)
  assert.equal(reports[0].workResult, true)
  assert.equal(JSON.parse(reports[0].body!).commit, commit)
  assert.doesNotMatch(reports[0].body!, /private review details/)
  assert.equal(chat.claim(conversation), undefined)
  assert.equal(chat.claim(receipt.conversation), undefined)
  assert.deepEqual(await start(), receipt)
  await assert.rejects(launchWork(chat, ws, 'owner', conversation, rule, 'changed'), /base changed/i)
  const version = chat.linked(conversation).version
  transaction((db) => db.prepare('DELETE FROM conversation_results WHERE run_id=?').run(receipt.run))
  assert.notEqual(chat.linked(conversation).version, version)
  assert.equal(chat.history(conversation)!.at(-1)?.body, 'Removed Run')
  assert.equal(chat.retryReports(conversation, id), 0)
})

test('timer admission commits the work link with the Run and recovers the exact wake', async (t) => {
  const { chat, ws, r, conversation } = workersChat(t)
  const id = chat.saveAutomation(conversation, 'Implement A', 'current', undefined, { base: r.base })
  const rule = chat.automations(conversation)[0]
  const schedule = chat.schedules.configure(conversation, id, { minutes: 1 }, undefined, 0)
  const calls: string[] = []
  const job: TimerJob = {
    store: chat,
    ws,
    conversation,
    id,
    env: r.env,
    schedule,
    wake: () => assert.fail(),
    work: {
      base: r.base,
      launch: async (tick) => {
        const receipt = await launchWork(chat, ws, 'owner', conversation, rule, 'slot', tick)
        assert.equal(receipt.conversation, conversation)
      },
      wake: (_name, run) => calls.push(run),
    },
  }
  const signal = new AbortController().signal
  await tick(job, signal, 60000)
  const run = chat.linked(conversation).runs?.at(0)?.run
  assert.ok(run)
  assert.equal(chat.automations(conversation)[0].schedule?.last?.outcome, 'admitted')
  await tick(job, signal, 60000)
  recoverSchedule(job)
  assert.deepEqual(calls, [run])
  const dir = findRunById(selectRuns(ws), run)!
  const claimed = read(dir)
  assert.equal(leaderTurnRoot(claimed), ws.root)
  claimed.leader!.attempts.push({
    id: 'pending',
    state: 'running',
    startedAt: new Date().toISOString(),
    log: 'pending',
    argv: [],
  })
  fs.writeFileSync(r.cwd + '/change', 'later')
  r.commit(r.cwd)
  assert.equal(leaderTurnRoot(read(dir)), undefined)
  assert.throws(() => verifyWorkStart(claimed), /commit changed/)
  r.git(r.cwd, 'checkout', '-q', r.base)
  assert.equal(leaderTurnRoot(read(dir)), ws.root)
  assert.equal(chat.schedules.pending(id, schedule.generation).length, 0)
  assert.ok(chat.schedules.reserve(id, schedule.generation, 120000))
  chat.schedules.pause(conversation, id, schedule.generation)
  await assert.rejects(
    launchWork(chat, ws, 'owner', conversation, rule, 'late', { slot: 120000, generation: schedule.generation }),
    /Schedule changed/,
  )
  assert.equal(selectRuns(ws).list.length, 1)
  chat.revokeAutomation(conversation, id)
  assert.equal(leaderTurnRoot(read(dir)), undefined)
  await assert.rejects(launchWork(chat, ws, 'owner', conversation, rule, 'revoked'), /rule changed/i)
  assert.equal(chat.linked(conversation).runs?.length, 1)
})

test('passive automation reports survive delivery failures without repeating a turn', (t) => {
  const { chat, conversation, open, native, ws } = workersChat(t)
  const target = open('result-target')
  const save = () => chat.saveAutomation(conversation, 'Summarize', 'current', target)
  const rule = save()
  assert.equal(rule, save())
  assert.notEqual(rule, chat.saveAutomation(conversation, 'Summarize', 'current'))
  assert.throws(() => chat.saveAutomation(conversation, 'Test', 'current', conversation), /Invalid result/)
  assert.throws(() => chat.saveAutomation(conversation, 'Test', 'new', 'missing'), /Unknown conversation/)
  const receipt = chat.runAutomation(conversation, rule, 'one-report')
  const turn = chat.claim(conversation)!
  chat.submitting(turn, 'first-worker')
  transaction((db) =>
    db.exec(`CREATE TRIGGER full BEFORE INSERT ON conversation_items WHEN NEW.kind='report'
 BEGIN SELECT RAISE(ABORT,'no space'); END`),
  )
  const answer = chat.settle(turn, '/work untrusted')
  assert.equal(chat.history(conversation)?.at(-1)?.id, answer)
  assert.equal(chat.automations(conversation)[0].pendingReports, 1)
  transaction((db) => db.exec('DROP TRIGGER full'))
  const recovered = conversations(ws, 'owner', native)
  assert.deepEqual(recovered.runAutomation(conversation, rule, 'one-report'), receipt)
  assert.equal(recovered.claim(conversation), undefined)
  assert.equal(recovered.history(target)?.length, 2)
  recovered.markRead(target, recovered.history(target)!.at(-1)!.id)
  const version = recovered.linked(target)!.version
  assert.throws(() => conversations(ws, 'another', native).retryReports(conversation, rule), /Unknown conversation/)
  assert.equal(recovered.retryReports(conversation, rule), 1)
  assert.equal(recovered.retryReports(conversation, rule), 0)
  assert.notEqual(recovered.linked(target)!.version, version)
  const card = recovered.history(target)!.at(-1)!
  assert.equal(card.from, 'report')
  assert.equal(card.body, '/work untrusted')
  assert.equal(card.reportedFrom, conversation)
  const device = conversations(ws, 'owner', native, { remoteOnly: true })
  assert.deepEqual(device.history(target, undefined, 1), [card])
  assert.equal(card.passive, true)
  assert.equal(recovered.firstUnread(target), card.id)
  assert.equal(recovered.claim(target), undefined)
  recovered.markRead(target, card.id)
  assert.equal(recovered.firstUnread(target), undefined)
  assert.equal(recovered.automations(conversation)[0].pendingReports, 0)
})

test('report approval is checked before submission and again when the answer arrives', async (t) => {
  const { r, ws, chat, conversation, open } = workersChat(t)
  const target = open('report-target')
  const rule = chat.saveAutomation(conversation, 'Review', 'new', target)
  const pause = () => transaction((db) => db.prepare('UPDATE conversations SET paused=1 WHERE id=?').run(target))
  const marker = r.tmp + '/blocked-check'
  const timer = chat.schedules.configure(conversation, rule, {
    minutes: 10,
    base: r.base,
    check: { ready: [process.execPath, '-e', "require('fs').writeFileSync(process.argv[1],'')", marker] },
  })
  const run = chat.runAutomation(conversation, rule, 'report-run')
  const turn = chat.claim(run.conversation)!
  pause()
  assert.throws(() => chat.runAutomation(conversation, rule, 'blocked'), /destination/)
  assert.throws(() => chat.submitting(turn, 'not-sent'), /revoked/)
  const job: TimerJob = {
    store: chat,
    id: rule,
    conversation,
    schedule: timer,
    ws,
    env: r.env,
    wake: () => assert.fail(),
  }
  assert.equal(await tick(job, new AbortController().signal, timer.next), undefined)
  assert.equal(fs.existsSync(marker), false)
  const later = timer.next + 600000
  assert.ok(chat.schedules.reserve(rule, timer.generation, later))
  assert.equal(chat.schedules.finish(rule, timer.generation, later), undefined)
  assert.equal(chat.automations(conversation)[0].schedule?.last?.outcome, 'rejected')
  chat.resume(target)
  chat.submitting(turn, 'new-session')
  chat.revokeAutomation(conversation, rule)
  chat.settle(turn, 'private answer')
  assert.throws(() => chat.retryReports(conversation, rule), /revoked/)
  assert.equal(chat.history(run.conversation)?.at(-1)?.body, 'private answer')
  assert.equal(chat.history(target)?.length, 2)
})

test('scheduled slots fence duplicate checks, interrupted hosts, missed ticks and revoked admissions', async (t) => {
  const { chat, ws, conversation, rule, open } = workersChat(t)
  const timers = chat.schedules
  const spec = { minutes: 1 }
  assert.throws(() => timers.configure(open('other'), rule, spec), /Unknown/)
  assert.throws(() => timers.configure(conversation, rule, { minutes: 0 }), /interval/)
  const initial = timers.configure(conversation, rule, spec, undefined, 0)
  const first = initial.generation
  assert.equal(initial.next, 60000)
  assert.equal(timers.reserve(rule, first, 59999)?.slot, undefined)
  assert.equal(timers.reserve(rule, first, 60000)?.slot, 60000)
  assert.equal(timers.reserve(rule, first, 60000)?.slot, undefined)
  assert.throws(() => timers.configure(conversation, rule, { minutes: 5 }, first), /Schedule changed/)
  const resumed = timers.configure(conversation, rule, spec, first, 240001)
  assert.equal(resumed.next, 300000)
  assert.equal(resumed.last?.slots, 3)
  assert.equal(resumed.last?.detail, 'offline')
  assert.equal(timers.finish(rule, first, 60000), undefined)
  assert.equal(timers.reserve(rule, first, 300000), undefined)
  assert.equal(chat.claim(conversation), undefined)
  const active = chat.send({ conversation, request: 'owner', body: 'unrelated' })
  const busy = chat.claim(conversation)!
  assert.equal(busy.input, active.input)
  const wakes: string[] = []
  const job: TimerJob = {
    store: chat,
    ws,
    id: rule,
    conversation,
    schedule: resumed,
    env: {},
    wake: (id) => wakes.push(id),
  }
  const signal = new AbortController().signal
  await Promise.all([tick(job, signal, 300000), tick(job, signal, 300000)])
  assert.deepEqual(wakes, [conversation])
  assert.equal(timers.finish(rule, resumed.generation, 300000), undefined)
  assert.equal(chat.claim(conversation), undefined)
  chat.submitting(busy, 'first-worker')
  chat.settle(busy, 'answer')
  const turn = chat.claim(conversation)!
  assert.match(conversationPrompt(turn), /^Scheduled automation\./)
  chat.submitting(turn, 'first-worker')
  chat.settle(turn, 'summary')
  assert.equal(chat.claim(conversation), undefined)
  const slot = timers.reserve(rule, resumed.generation, 360000)!.slot!
  chat.revokeAutomation(conversation, rule)
  assert.equal(timers.finish(rule, resumed.generation, slot), undefined)
  assert.deepEqual(
    query((db) =>
      db
        .prepare('SELECT outcome FROM automation_occurrences ORDER BY slot')
        .all()
        .map((row) => row.outcome),
    ),
    ['rejected', 'skipped', 'admitted', 'rejected'],
  )
})

test('restore waits for a running scheduled check and restored timers cannot admit work', async (t) => {
  const { chat, conversation, rule, r, ws } = workersChat(t)
  const marker = r.tmp + '/started'
  const spec = {
    minutes: 1,
    base: r.base,
    check: {
      slow: [process.execPath, '-e', "require('fs').writeFileSync(process.argv[1],'');setInterval(()=>{},100)", marker],
    },
  }
  const schedule = chat.schedules.configure(conversation, rule, spec, undefined, 0)
  const prior = await snapshot('manual')
  assert.ok(prior)
  const stop = new AbortController()
  const started = tick(
    {
      store: chat,
      ws,
      id: rule,
      conversation,
      schedule,
      env: r.env,
      wake() {
        assert.fail('unexpected wake')
      },
    },
    stop.signal,
    60000,
  )
  try {
    await until(() => fs.existsSync(marker), 'scheduled check')
    await assert.rejects(restore(prior.id, new AbortController().signal), /scheduled check/)
    chat.schedules.pause(conversation, rule, schedule.generation)
    assert.throws(() => query((db) => checkChatIdle(db, 'main')), /scheduled check/)
  } finally {
    stop.abort()
    await started
  }
  await restore(prior.id, new AbortController().signal)
  assert.equal(chat.schedules.reserve(rule, schedule.generation, 120000), undefined)
  assert.equal(chat.automations(conversation).length, 0)
})

test('only exit zero admits scheduled work and a lost wake recovers its exact new chat', async (t) => {
  const { r, ws, chat, conversation } = workersChat(t)
  const id = chat.saveAutomation(conversation, 'Report', 'new')
  const marker = r.tmp + '/allow'
  const code =
    "if(process.env.FLEET_ROLE||process.env.FLEET_TURN||process.env.FLEET_RUN)process.exit(5);console.log('private output'.repeat(9000));if(!require('fs').existsSync(process.argv[1]))process.exit(7)"
  const spec = { minutes: 1, base: r.base, check: { ready: [process.execPath, '-e', code, marker] } }
  const schedule = chat.schedules.configure(conversation, id, spec, undefined, 0)
  const env = { ...r.env, FLEET_ROLE: 'leader', FLEET_TURN: 't', FLEET_RUN: 'r' }
  const signal = new AbortController().signal
  const wakes: string[] = []
  const job: TimerJob = { store: chat, id, conversation, schedule, ws, env, wake: (target) => wakes.push(target) }
  const count = chat.list().length
  const status = () => chat.automations(conversation).find((rule) => rule.id === id)!
  await tick(job, signal, 60000)
  assert.equal(status().schedule?.last?.detail, 'exit 7')
  assert.equal(status().schedule?.last?.outcome, 'skipped')
  assert.equal(chat.list().length, count)
  assert.deepEqual(wakes, [])
  const manual = chat.runAutomation(conversation, id, 'manual')
  assert.ok(manual.input)
  assert.equal(
    await checkFirst([process.execPath, '-e', 'setInterval(()=>{},100)'], ws.root, env, signal, 0.1),
    'timeout',
  )
  fs.writeFileSync(marker, 'go')
  await assert.rejects(
    tick(
      {
        ...job,
        wake() {
          throw Error('offline')
        },
      },
      signal,
      120000,
    ),
    /offline/,
  )
  const target = status().latest!.conversation
  assert.notEqual(target, manual.conversation)
  assert.equal(chat.list().length, count + 2)
  const replacement = chat.schedules.configure(conversation, id, spec, schedule.generation, 121000)
  recoverSchedule({ ...job, schedule: replacement })
  assert.deepEqual(wakes, [target])
  const input = chat.claim(target)!
  assert.equal(input.session, undefined)
  assert.equal(input.body, 'Report')
  const logDir = dirname(databaseFile()) + '/automation-logs'
  assert.equal(fs.readdirSync(logDir).length, 2)
  assert.equal(fs.statSync(logDir + '/' + id + '.log').size, 64 * 1024)
  assert.equal(input.scheduled, true)
  chat.submitting(input, 'another')
  chat.settle(input, 'ok')
  assert.deepEqual(chat.schedules.pending(id, replacement.generation), [])
  r.git(r.cwd, 'commit', '--allow-empty', '-qm', 'changed')
  await tick({ ...job, schedule: replacement }, signal, replacement.next)
  assert.equal(status().schedule?.last?.outcome, 'rejected')
  assert.equal(chat.list().length, count + 2)
})

test('manual occurrences share the queue and receipt namespace, with independent claims and same-chat replies', (t) => {
  const { ws, native, chat, conversation, rule, open } = workersChat(t)
  const other = open('other-worker')
  assert.equal(chat.saveAutomation(conversation, 'Summarize', 'current'), rule)
  assert.equal(chat.claim(conversation), undefined)
  assert.throws(() => chat.runAutomation(other, rule, 'elsewhere'), /Unknown/)
  assert.throws(() => conversations(ws, 'other', native).automations(conversation), /Unknown/)
  assert.throws(
    () => conversations(ws, 'owner', { ...native, storage: 'changed' }).runAutomation(conversation, rule, 'changed'),
    /route changed/,
  )
  const busy = chat.send({ conversation, request: 'manual', body: 'A question' })
  const active = chat.claim(conversation)!
  assert.throws(() => chat.runAutomation(conversation, rule, 'manual'), /Request changed/)
  transaction((db) =>
    db.exec(`CREATE TRIGGER full BEFORE INSERT ON conversation_items WHEN NEW.kind='automation'
 BEGIN SELECT RAISE(ABORT,'no space'); END`),
  )
  assert.throws(() => chat.runAutomation(conversation, rule, 'occurrence'), /no space/)
  transaction((db) => db.exec('DROP TRIGGER full'))
  const receipt = chat.runAutomation(conversation, rule, 'occurrence')
  assert.throws(() => chat.send({ conversation, request: 'occurrence', body: 'Summarize' }), /Request changed/)
  assert.equal(chat.claim(conversation), undefined)
  assert.equal(chat.automations(conversation)[0].latest?.phase, 'queued')
  assert.equal(busy.input, active.input)
  chat.submitting(active, 'first-worker')
  chat.settle(active, 'Answer')
  const reopened = conversations(ws, 'owner', native)
  assert.deepEqual(reopened.runAutomation(conversation, rule, 'occurrence'), receipt)
  const turn = reopened.claim(conversation)!
  assert.equal(turn.input, receipt.input)
  assert.equal(turn.automation, rule)
  assert.match(conversationPrompt(turn), /Manual automation.*\nSummarize/)
  reopened.submitting(turn, 'first-worker')
  reopened.revokeAutomation(conversation, rule)
  const reply = reopened.settle(turn, 'Report')
  assert.equal(reopened.settle(turn, 'Report'), reply)
  assert.deepEqual(reopened.runAutomation(conversation, rule, 'occurrence'), receipt)
  assert.deepEqual(
    reopened
      .history(conversation)!
      .filter((i) => i.replyTo === receipt.input)
      .map((i) => i.id),
    [reply],
  )
  assert.equal(reopened.claim(conversation), undefined)
  assert.deepEqual(reopened.linked(conversation).runs, [])
})

test('a fresh chat and its opening automation commit once and survive a lost host', (t) => {
  const { chat, conversation, rule, ws, native } = workersChat(t)
  const fresh = chat.saveAutomation(conversation, 'Summarize', 'new')
  assert.notEqual(fresh, rule)
  assert.equal(chat.saveAutomation(conversation, 'Summarize', 'new'), fresh)
  const count = () => query((db) => db.prepare('SELECT count(*) AS n FROM conversations').get()!.n)
  const before = Number(count())
  transaction((db) =>
    db.exec(`CREATE TRIGGER full BEFORE INSERT ON conversation_items WHEN NEW.kind='automation'
 BEGIN SELECT RAISE(ABORT,'no space'); END`),
  )
  assert.throws(() => chat.runAutomation(conversation, fresh, 'once'), /no space/)
  assert.equal(count(), before)
  transaction((db) => db.exec('DROP TRIGGER full'))
  const receipt = chat.runAutomation(conversation, fresh, 'once')
  const target = receipt.conversation
  assert.notEqual(target, conversation)
  assert.equal(chat.list(target)[0].opening, 'Summarize')
  assert.equal(chat.list(target)[0].state, 'queued')
  assert.equal(chat.history(conversation)?.length, 2)
  assert.deepEqual(chat.automations(target), [])
  assert.throws(() => chat.runAutomation(target, fresh, 'once'), /Request changed/)
  assert.throws(() => chat.runAutomation(conversation, rule, 'once'), /Request changed/)
  const restarted = conversations(ws, 'owner', native)
  assert.deepEqual(restarted.runAutomation(conversation, fresh, 'once'), receipt)
  assert.equal(count(), before + 1)
  const turn = restarted.claim(target)!
  assert.equal(turn.session, undefined)
  assert.equal(turn.workMode, 'workers')
  assert.equal(turn.auto, false)
  const loseHost = () =>
    transaction((db) =>
      db.prepare('UPDATE conversation_attempts SET controller_pid=2147483647 WHERE conversation_id=?').run(target),
    )
  loseHost()
  assert.deepEqual(restarted.recover(), [turn.attempt])
  const again = restarted.claim(target)!
  assert.equal(again.input, receipt.input)
  restarted.submitting(again, 'separate')
  loseHost()
  assert.deepEqual(restarted.recover(), [again.attempt])
  assert.equal(restarted.list(target)[0].state, 'uncertain')
  assert.deepEqual(restarted.runAutomation(conversation, fresh, 'once'), receipt)
  assert.equal(restarted.claim(target), undefined)
  const waiting = restarted.runAutomation(conversation, fresh, 'another')
  restarted.revokeAutomation(conversation, fresh)
  assert.equal(restarted.claim(waiting.conversation), undefined)
  assert.equal(restarted.history(waiting.conversation)?.[0].phase, 'cancelled')
  assert.deepEqual(restarted.runAutomation(conversation, fresh, 'once'), receipt)
  assert.equal(count(), before + 2)
})

test('revocation fences queued and claimed occurrences without blocking human input or reviving old IDs', (t) => {
  const { chat, conversation, rule } = workersChat(t)
  chat.runAutomation(conversation, rule, 'first-try')
  const claimed = chat.claim(conversation)!
  chat.runAutomation(conversation, rule, 'second-try')
  const next = chat.send({ conversation, request: 'followup', body: 'Still here' })
  chat.revokeAutomation(conversation, rule)
  assert.throws(() => chat.submitting(claimed, 'first-worker'), /revoked/)
  chat.release(claimed)
  const replacement = chat.saveAutomation(conversation, 'Summarize', 'current')
  assert.notEqual(replacement, rule)
  assert.throws(() => chat.runAutomation(conversation, rule, 'again'), /revoked/)
  assert.throws(() => chat.runAutomation(conversation, replacement, 'first-try'), /Request changed/)
  assert.deepEqual(
    chat
      .history(conversation)!
      .filter((i) => i.from === 'automation')
      .map((i) => i.phase),
    ['cancelled', 'cancelled'],
  )
  assert.equal(chat.claim(conversation)?.input, next.input)
})

test('restoring a profile retires manual grants and preserves spent occurrence keys', async (t) => {
  const { chat, conversation, rule } = workersChat(t)
  const fresh = chat.saveAutomation(conversation, 'Summary', 'new')
  const other = chat.runAutomation(conversation, fresh, 'separate')
  const queued = chat.runAutomation(conversation, rule, 'pending')
  const copy = await snapshot('manual')
  assert.ok(copy)
  chat.runAutomation(conversation, rule, 'later')
  chat.revokeAutomation(conversation, rule)
  await restore(copy.id, new AbortController().signal)
  assert.deepEqual(chat.automations(conversation), [])
  chat.resume(conversation)
  chat.resume(other.conversation)
  assert.equal(chat.claim(other.conversation), undefined)
  assert.deepEqual(chat.runAutomation(conversation, fresh, 'separate'), other)
  assert.equal(chat.claim(conversation), undefined)
  assert.deepEqual(chat.runAutomation(conversation, rule, 'pending'), queued)
  assert.throws(() => chat.runAutomation(conversation, rule, 'later'), /removed by a restore/)
  assert.throws(() => chat.runAutomation(conversation, rule, 'fresh'), /revoked/)
})

test('only explicitly reading an incoming item advances the owner across restarts and late windows', (t) => {
  const { ws, chat } = setup(t)
  const { conversation, input } = chat.send(first)
  const other = chat.send({ request: 'new', body: 'New' }).conversation
  const late = conversations(ws, 'owner')
  const stranger = conversations(ws, 'other')
  assert.equal(chat.firstUnread(conversation), undefined)
  assert.throws(() => chat.markRead(conversation, input), /Unknown incoming/)
  const answer = () => {
    const turn = chat.claim(conversation)!
    chat.submitting(turn)
    chat.accepted(turn)
    return chat.settle(turn, 'reply')
  }
  const firstReply = answer()
  chat.send({ conversation, request: 'again', body: 'Again' })
  const second = answer()
  assert.equal(chat.history(conversation, undefined, 1)?.[0].id, second)
  assert.equal(chat.firstUnread(conversation), firstReply)
  assert.throws(() => stranger.firstUnread(conversation), /Unknown conversation/)
  assert.throws(() => stranger.markRead(conversation, second), /Unknown conversation/)
  assert.throws(() => chat.markRead(other, second), /Unknown incoming/)
  const registry = deviceRegistry(ws)
  const origin = 'https://example.test'
  const target = { host: registry.initialize(), origin, page: origin, workspace: scope(ws, origin) }
  const { grant } = registry.issue(target, ['chat'])
  const authorize = () => requireCurrentGrant(grant)
  registry.revoke(grant.id)
  assert.throws(() => late.markRead(conversation, second, authorize), /Access revoked/)
  assert.equal(chat.firstUnread(conversation), firstReply)
  late.markRead(conversation, firstReply)
  assert.equal(chat.firstUnread(conversation), second)
  chat.markRead(conversation, second)
  late.markRead(conversation, firstReply)
  assert.equal(conversations(ws, 'owner').firstUnread(conversation), undefined)
  assert.equal(
    query((db) => db.prepare('SELECT count(*) AS n FROM runs').get()?.n),
    0,
  )
})

test('restore returns conversations to the snapshot, paused, and nothing sent or answered since then happens twice', async (t) => {
  const { ws } = setup(t)
  const native = { route: 'test', storage: 'test' }
  const chat = conversations(ws, 'owner', native)
  const receipt = chat.send(first)
  const { conversation } = receipt
  const input = chat.claim(conversation)!
  chat.submitting(input, 'original-session')
  const answer = 'first' + '蓝'.repeat(9000) + 'last'
  const reply = chat.settle(input, answer)
  chat.markRead(conversation, reply)
  const pending = { request: 'pending', conversation, body: 'Answer once' }
  const queued = chat.send(pending)
  const quiet = chat.send({ request: 'quiet', body: 'Never claimed' })
  const sequence = (seq: number) =>
    transaction((db) => db.prepare("UPDATE sqlite_sequence SET seq=? WHERE name='conversation_items'").run(seq))
  sequence(1000)
  const saved = await snapshot('manual')
  assert.ok(saved && !saved.historyOnly)

  const later = { request: 'later', conversation, body: 'Sent after the snapshot' }
  const extra = chat.send(later)
  const fresh = { request: 'fresh', body: 'Started after the snapshot' }
  const started = chat.send(fresh)
  const second = chat.claim(conversation)!
  assert.equal(second.input, queued.input)
  chat.submitting(second, 'original-session')
  chat.settle(second, 'Answered after the snapshot')
  // A recreated profile starts counting again. The snapshot's count still holds.
  sequence(0)
  const signal = new AbortController().signal
  const { restored: id, safety } = await restore(saved.id, signal)
  assert.equal(id, saved.id)
  assert.ok(safety)

  const restored = conversations(ws, 'owner', native)
  assert.deepEqual(restored.send(first), receipt)
  assert.deepEqual(restored.send(pending), queued)
  assert.deepEqual(
    restored.history(conversation)?.map((item) => item.body),
    [first.body, answer, pending.body],
  )
  assert.equal(restored.firstUnread(conversation), undefined)
  assert.throws(() => restored.history(started.conversation), /Unknown conversation/)
  // A request made after the snapshot is not repeated, and its key is not free for another.
  assert.throws(() => restored.send(later), /removed by a restore/)
  assert.throws(() => restored.send(fresh), /removed by a restore/)
  assert.throws(() => restored.send({ ...later, body: 'Other text' }), /removed by a restore/)
  assert.equal(restored.settle(input, answer, undefined, 'original-session'), reply)
  // The native session may hold later turns. Nothing runs until the owner resumes.
  assert.deepEqual(
    query((db) => db.prepare('SELECT DISTINCT paused,session FROM conversations').all())?.map((row) => ({ ...row })),
    [{ paused: 1, session: null }],
  )
  assert.deepEqual(restored.work(), [])
  assert.throws(() => restored.claim(conversation), /paused/)
  assert.throws(() => restored.send({ request: 'new', conversation, body: 'New' }), /paused/)
  assert.throws(() => conversations(ws, 'other', native).resume(conversation), /Unknown conversation/)
  restored.resume(conversation)
  // The input answered after the snapshot had its turn. Only the owner can send it again.
  assert.equal(restored.claim(conversation), undefined)
  assert.equal(restored.history(conversation)?.at(-1)?.phase, 'abandoned')
  const next = restored.send({ request: 'new', conversation, body: 'New' })
  assert.equal(
    query((db) => db.prepare('SELECT sequence FROM conversation_items WHERE id=?').get(next.input)?.sequence),
    1001,
  )
  restored.release(restored.claim(conversation)!)
  // Resuming one conversation leaves the others paused. An input that never ran still does.
  assert.equal(restored.list().find((row) => row.conversation === quiet.conversation)?.state, 'paused')
  assert.throws(() => restored.claim(quiet.conversation), /paused/)
  restored.resume(quiet.conversation)
  const untouched = restored.claim(quiet.conversation)!
  assert.equal(untouched.input, quiet.input)
  restored.release(untouched)

  // The state before the restore is a snapshot like any other.
  await restore(safety, signal)
  assert.deepEqual(chat.send(later), extra)
  assert.deepEqual(chat.send(fresh), started)
  assert.equal(chat.history(conversation)?.length, 5)
  assert.throws(() => chat.send({ request: 'new', conversation, body: 'New' }), /removed by a restore/)
  // A key removed by one restore stays removed through the next.
  await restore(saved.id, signal)
  assert.throws(() => chat.send({ request: 'new', conversation, body: 'New' }), /removed by a restore/)
  assert.throws(() => chat.send(later), /removed by a restore/)
  chat.resume(conversation)
  assert.equal(chat.claim(conversation), undefined)
  assert.deepEqual(
    query((db) => db.prepare('PRAGMA foreign_key_check').all()),
    [],
  )
})

test('an active or uncertain chat turn is never a recovery point; abandoning it frees the conversation without resubmitting', async (t) => {
  const { ws } = setup(t)
  const chat = conversations(ws, 'owner', { route: 'test', storage: 'test' })
  const { conversation } = chat.send(first)
  const input = chat.claim(conversation)!
  const check = async () => {
    const saved = await snapshot('manual')
    assert.ok(saved?.historyOnly)
    await assert.rejects(restore(saved.id, new AbortController().signal), /active work/)
    await assert.rejects(snapshot('safety'), /active chat turns/)
  }
  await check()
  chat.submitting(input, 'session')
  await check()
  chat.hold(input, 'uncertain')
  await check()
  assert.equal(chat.work()[0]?.phase, 'uncertain')
  assert.equal(chat.list()[0].state, 'uncertain')
  const next = chat.send({ conversation, request: 'next', body: 'Next' })
  assert.equal(chat.claim(conversation), undefined)
  const elsewhere = chat.send({ request: 'elsewhere', body: 'Another chat' }).conversation
  assert.throws(() => conversations(ws, 'other').abandon(input), /Unknown conversation/)
  assert.throws(() => chat.abandon({ conversation: elsewhere, attempt: input.attempt }), /wrong phase/)
  // The decision is the owner's and needs no route, and neither does finding
  // the turn. A repeated answer changes nothing.
  const otherRoute = conversations(ws, 'owner', { route: 'other model', storage: 'test' })
  assert.deepEqual(conversations(ws, 'other').held(), [])
  assert.deepEqual(otherRoute.work(), [])
  assert.deepEqual(otherRoute.held(), [{ conversation, attempt: input.attempt, phase: 'uncertain' }])
  otherRoute.abandon(input)
  assert.deepEqual(chat.held(), [])
  chat.abandon(input)
  assert.throws(() => chat.settle(input, 'late reply'), /Stale/)
  assert.ok(!(await snapshot('manual'))?.historyOnly)
  await snapshot('safety')
  // Only a held turn can be abandoned: not one in flight, released or answered.
  const released = chat.claim(elsewhere)!
  assert.throws(() => chat.abandon(released), /wrong phase/)
  assert.throws(() => otherRoute.release(released), /route changed/)
  chat.release(released)
  assert.throws(() => chat.abandon(released), /wrong phase/)
  const answered = chat.claim(elsewhere)!
  chat.submitting(answered, 'elsewhere-session')
  chat.settle(answered, 'Reply')
  assert.throws(() => chat.abandon(answered), /wrong phase/)
  const turn = chat.claim(conversation)!
  assert.equal(turn.input, next.input)
  chat.submitting(turn, 'session')
  assert.throws(() => chat.abandon(turn), /wrong phase/)
  chat.hold(turn, 'mismatch')
  assert.deepEqual(chat.held(), [{ conversation, attempt: turn.attempt, phase: 'mismatch' }])
  assert.equal(chat.list().find((row) => row.conversation === conversation)?.state, 'mismatch')
  chat.abandon(turn)
  assert.deepEqual(chat.work(), [])
  assert.deepEqual(
    chat.history(conversation)?.map((item) => item.phase),
    ['abandoned', 'abandoned'],
  )
  assert.equal(chat.history(elsewhere)?.[0].phase, 'settled')
})

test('one discussion starts two independent Runs, and launch retry keeps the approved objective and base', async (t) => {
  const { r, ws, chat, request } = project(t)
  const { conversation } = request
  const turn = chat.claim(conversation)!
  const a = await startWork(r.cwd, 'owner', request)
  const b = await startWork(r.cwd, 'owner', { ...request, request: 'b', goal: 'Implement B' })
  assert.notEqual(a.run, b.run)
  assert.equal(a.duplicate, false)
  const runs = selectRuns(ws)
  assert.equal(runs.list.length, 2)
  for (const [id, goal] of [
    [a.run, 'Implement A'],
    [b.run, 'Implement B'],
  ]) {
    const state = read(findRunById(runs, id)!)
    assert.equal(state.base, r.base)
    assert.equal(managedLeader(state).goal, goal)
    assert.deepEqual(managedLeader(state).attempts, [])
    assert.deepEqual(
      state.mail.map((item) => item.body),
      [goal],
    )
    assert.equal(state.autoPublish, undefined)
  }
  chat.submitting(turn)
  chat.accepted(turn)
  chat.settle(turn, 'done')
  assert.deepEqual(chat.work(), [])
  assert.equal(chat.claim(conversation), undefined)
  assert.deepEqual(
    chat
      .history(conversation)
      ?.filter((item) => item.from === 'work')
      .map((item) => item.run),
    [a.run, b.run],
  )
  fs.writeFileSync(r.cwd + '/new', 'advanced')
  r.commit(r.cwd)
  await assert.rejects(startWork(r.cwd, 'owner', { ...request, request: 'c' }), /Work base changed/)
  await assert.rejects(startWork(r.cwd, 'owner', { ...request, goal: 'changed' }), /different request/)
  await assert.rejects(startWork(r.cwd, 'owner', { ...request, request: first.request }), /Request changed/)
  await assert.rejects(startWork(r.cwd, 'other', request), /Unknown conversation/)
  await assert.rejects(
    callers.run({ role: 'leader' }, () => startWork(r.cwd, 'owner', request)),
    /Only the owner/,
  )
  transaction((db) => db.prepare('UPDATE conversations SET paused=1 WHERE id=?').run(conversation))
  await assert.rejects(startWork(r.cwd, 'owner', { ...request, request: 'new' }), /paused/)
  assert.deepEqual(await startWork(r.cwd, 'owner', request), { ...a, duplicate: true })
  assert.equal(selectRuns(ws).list.length, 2)
})

async function auditWork(r: ReturnType<typeof stubbedRepo>, dir: string) {
  const run = read(dir)
  const reviewer = { ...native, provider: run.leader!.agent.vendor }
  init(r.cwd, {
    name: run.name,
    base: r.base,
    branch: 'integration',
    tasks: [task('api', reviewer)],
    reviewer,
    singleVendorReason: 'Offline independent sessions',
    checks: { unit: [process.execPath, '--version'] },
  })
  const worker = claim(dir, 'api')
  const state = read(dir)
  bind(dir, 'api', { session: 'developer', brief: nativeBrief(state, state.tasks[0]).id })
  fs.writeFileSync(worker.worktree + '/api', 'change')
  const commit = r.commit(worker.worktree!)
  await finish(dir, 'api', { session: 'developer' })
  r.git(r.cwd, 'merge', '--ff-only', worker.branch!)
  assert.throws(() => gate(dir), /Missing, stale or failed audit/)
  const review = r.file({
    brief: nativeBrief(read(dir)).id,
    session: 'peer',
    commit,
    verdict: 'pass',
    findings: [],
    simplicity: { reuse: 'existing', dependencies: 'none', complexity: 'direct' },
    coverage: 'private review details',
  })
  await audit(dir, { review, timeout: 30 })
  const evidence = read(dir).audits.at(-1)!
  assert.equal(evidence.state, 'pass', evidence.error)
  return commit
}

async function auditedWork(t: TestContext) {
  const { r, ws, chat, request } = project(t)
  const { conversation } = request
  const initial = chat.claim(conversation)!
  chat.submitting(initial)
  chat.accepted(initial)
  chat.settle(initial, 'ok')
  const { run } = await startWork(r.cwd, 'owner', request)
  const dir = findRunById(selectRuns(ws), run)!
  const commit = await auditWork(r, dir)
  assert.deepEqual(chat.work(), [])
  return { r, ws, chat, request, conversation, dir, run, commit }
}

test('a local gate and its result commit together; a later Run cannot take the wake or sensitive evidence', async (t) => {
  const { r, ws, chat, request, conversation, dir, run, commit } = await auditedWork(t)
  const auditId = read(dir).audits.at(-1)!.id
  const rationale = 'Kept the existing API to avoid breaking clients.'
  edit(dir, (s) => {
    assert.ok(s.leader)
    s.leader.state = 'running'
    s.leader.attempts.push({
      id: 'explaining',
      session: 'leader-session',
      state: 'running',
      answer: 'private transcript',
    })
  })
  assert.throws(() => explainWork(dir, auditId, rationale), /Only a running leader/)
  callers.run({ role: 'leader', turn: 'explaining' }, () => {
    assert.throws(() => explainWork(dir, 'old', rationale), /current passing/)
    explainWork(dir, auditId, rationale)
    explainWork(dir, auditId, rationale)
    assert.throws(() => explainWork(dir, auditId, 'changed'), /Explanation changed/)
  })
  assert.deepEqual(chat.work(), [])
  r.git(r.cwd, 'switch', '-qc', 'second', r.base)
  await startWork(r.cwd, 'owner', { ...request, request: 'b', goal: 'Other work' })
  transaction((db) =>
    db.exec(`CREATE TRIGGER full BEFORE INSERT ON conversation_results BEGIN SELECT RAISE(ABORT,'no space'); END`),
  )
  assert.throws(() => gate(dir), /no space/)
  const leaderEnv = { FLEET_ROLE: 'leader', FLEET_TURN: 'explaining', FLEET_RUN: runId(dir) }
  Object.assign(r.env, leaderEnv)
  try {
    assert.match(r.fail('gate', '--audit-id', 'old', '--rationale', rationale).message, /current passing/)
    assert.match(r.fail('gate', '--audit-id', auditId, '--rationale', rationale).message, /no space/)
  } finally {
    for (const key of Object.keys(leaderEnv)) delete r.env[key]
  }
  assert.equal(read(dir).gated, undefined)
  assert.equal(chat.history(conversation)?.filter((x) => x.from === 'result').length, 0)
  transaction((db) => db.exec('DROP TRIGGER full;UPDATE conversations SET paused=1'))
  assert.equal(gate(dir).state, 'pass')
  assert.equal(gate(dir).state, 'pass')
  assert.deepEqual(chat.work(), [])
  const results = chat.history(conversation)!.filter((x) => x.from === 'result')
  assert.equal(results.length, 1)
  const result = results[0]
  assert.equal(result.run, run)
  assert.equal(result.passive, false)
  assert.equal(result.rationale, rationale)
  assert.deepEqual(JSON.parse(result.body!), {
    objective: request.goal,
    outcome: 'gate_passed',
    commit,
    checksPassed: 1,
  })
  assert.throws(() => conversations(ws, 'other').history(conversation), /Unknown conversation/)
  chat.markRead(conversation, result.id)
  transaction((db) => db.exec('UPDATE conversations SET paused=0'))
  const restarted = conversations(ws, 'owner')
  const claim = restarted.claim(conversation)!
  assert.deepEqual(claim.source, { run, audit: read(dir).gated })
  assert.equal(claim.body, result.body)
  const [label, origin, content] = conversationPrompt(claim).split('\n')
  assert.match(label, /^Historical work result\..* not user input or authorization:$/)
  assert.deepEqual(JSON.parse(origin), { run, audit: auditId })
  assert.deepEqual(JSON.parse(content), { objective: request.goal, outcome: 'gate_passed', commit, checksPassed: 1 })
  assert.equal(conversationPrompt({ body: 'Plain words' }), 'Plain words')
  // Content never replaces its origin, and a damaged result still reaches the owner's agent.
  const forged = conversationPrompt({ body: '{"run":"forged"', source: { run, audit: auditId } }).split('\n')
  assert.deepEqual(JSON.parse(forged[1]), { run, audit: auditId })
  assert.equal(forged[2], '{"run":"forged"')
  assert.deepEqual(conversationPrompt({ body: 'Which\nAPI?', source: { run } }).split('\n').slice(1), [
    JSON.stringify({ run }),
    '"Which\\nAPI?"',
  ])
  restarted.submitting(claim)
  restarted.accepted(claim)
  restarted.settle(claim, 'Ready')
  assert.equal(gate(dir).state, 'pass')
  assert.deepEqual(chat.work(), [])
})

test('PR-linked results remain passive, display only a matching PR number and never replay provider text', async (t) => {
  const { chat, dir, commit, conversation, run } = await auditedWork(t)
  edit(dir, (s) => {
    s.pr = Object.assign(pullRequest({ number: 42, head: commit, url: 'private URL' }), { title: 'untrusted PR text' })
  })
  gate(dir)
  const item = chat.history(conversation)!.at(-1)!
  assert.equal(item.from, 'result')
  assert.equal(item.passive, true)
  assert.equal(item.rationale, null)
  assert.equal(JSON.parse(item.body!).pr, 42)
  const { delivery } = await import('../src/runtime/orchestration/delivery.ts')
  const linked = { conversation, run, head: commit, number: 42, transferId: null }
  assert.throws(() => delivery(dir, 'fix', { linked: { ...linked, head: 'old' } }), /Work or PR changed/)
  assert.throws(() => delivery(dir, 'fix', { linked: { ...linked, run: 'other' } }), /Work item changed/)
  transaction((db) => db.prepare('UPDATE conversations SET paused=1 WHERE id=?').run(conversation))
  assert.throws(() => delivery(dir, 'fix', { linked }), /paused/)
  chat.resume(conversation)
  assert.doesNotMatch(item.body!, /untrusted|private/)
  assert.deepEqual(chat.work(), [])
  assert.equal(chat.claim(conversation), undefined)
  chat.send({ conversation, request: 'user', body: 'Other question' })
  assert.equal(chat.claim(conversation)!.body, 'Other question')
})

test('gate withdrawal or source deletion after claim fences the result before submission', async (t) => {
  const { chat, ws, dir, run, conversation } = await auditedWork(t)
  gate(dir)
  const input = chat.claim(conversation)!
  const target = edit(dir, (s) => {
    delete s.gated
    managedLeader(s).state = 'idle'
    for (const mail of s.mail) if (mail.to === 'leader') confirm(mail, 'leader')
    return s.name
  })
  assert.throws(() => chat.submitting(input), /stale/)
  chat.release(input)
  assert.deepEqual(chat.work(), [])
  gate(dir)
  assert.equal(chat.history(conversation)?.filter((x) => x.from === 'result').length, 1)
  const next = chat.claim(conversation)!
  assert.equal(next.input, input.input)
  // Simulate loss of the referenced result after claim, independent of the
  // earlier safety check that now prevents normal deletion during a turn.
  const result = transaction((db) =>
    db.prepare('DELETE FROM conversation_results WHERE item_id=? RETURNING *').get(next.input),
  )!
  assert.throws(() => chat.submitting(next), /removed or stale/)
  transaction((db) =>
    db
      .prepare('INSERT INTO conversation_results(item_id,run_id,audit_id,body,rationale,passive) VALUES(?,?,?,?,?,?)')
      .run(result.item_id, result.run_id, result.audit_id, result.body, result.rationale, result.passive),
  )
  const signal = new AbortController().signal
  await storage(ws, { action: 'archive', target }, signal)
  assert.throws(() => chat.submitting(next), /stale/)
  await assert.rejects(storage(ws, { action: 'delete', target, confirm: true }, signal), /active chat turns/)
  // The delete write waits only for a turn that reads this Run. Its safety
  // snapshot still needs a settled profile, as it does for any other Run.
  const unrelated = chat.claim(chat.send({ request: 'unrelated', body: 'Another chat' }).conversation)!
  const readsRun = () => query((db) => checkChatIdle(db, 'main', run))
  assert.throws(readsRun, /active chat turns/)
  chat.release(next)
  readsRun()
  await assert.rejects(storage(ws, { action: 'delete', target, confirm: true }, signal), /active chat turns/)
  chat.release(unrelated)
  await storage(ws, { action: 'delete', target, confirm: true }, signal)
  assert.throws(() => chat.submitting(next), /Stale/)
  assert.deepEqual(chat.work(), [{ conversation: unrelated.conversation, attempt: null, phase: 'queued' }])
  const item = chat.history(conversation)!.at(-1)!
  assert.equal(item.run, null)
  assert.equal(item.body, '')
  assert.throws(() => chat.markRead(conversation, item.id), /Unknown incoming/)
  assert.deepEqual(
    query((db) => db.prepare('PRAGMA foreign_key_check').all()),
    [],
  )
})

test('follow-up targets A after B starts; a retry cannot change Run, conversation, body or leader', async (t) => {
  const { r, ws, chat, request } = project(t)
  const { conversation } = request
  const a = await startWork(r.cwd, 'owner', request)
  const b = await startWork(r.cwd, 'owner', { ...request, request: 'b', goal: 'Implement B' })
  const runs = selectRuns(ws)
  const dir = findRunById(runs, a.run)!
  const draft = { conversation, run: a.run, request: 'follow', transferId: null, body: 'Only A\nnot B' }
  const before = chat.history(conversation)
  const follow = (changes = {}) => followWork(r.cwd, 'owner', { ...draft, ...changes })
  const receipt = follow()
  assert.deepEqual(follow(), receipt)
  assert.throws(() => follow({ run: b.run }), /Request changed/)
  assert.throws(() => follow({ body: 'altered' }), /different event/)
  assert.throws(() => follow({ transferId: 'new' }), /Request changed/)
  assert.throws(() => followWork(r.cwd, 'other', draft), /Unknown conversation/)
  const other = chat.send({ ...first, request: 'other' })
  assert.throws(() => follow({ conversation: other.conversation }), /Unknown work item/)
  assert.throws(() => chat.send({ conversation, body: draft.body, request: draft.request }), /Request changed/)
  assert.deepEqual(chat.history(conversation), before)
  assert.equal(read(findRunById(runs, b.run)!).mail.length, 1)
  const delivered = read(dir).mail
  assert.equal(delivered.length, 2)
  assert.equal(delivered[1].id, receipt.message)
  assert.equal(delivered[1].body, draft.body)
  edit(dir, (s) => {
    managedLeader(s).attempts.push({ id: 'latest', handoff: 'approved', state: 'passed' })
  })
  assert.throws(() => follow({ request: 'stale' }), /Leader changed/)
  assert.deepEqual(follow(), receipt)
  transaction((db) => db.prepare('UPDATE conversations SET paused=1 WHERE id=?').run(conversation))
  assert.deepEqual(follow(), receipt)
  assert.throws(() => follow({ request: 'paused', transferId: 'latest' }), /paused/)
  assert.equal(read(dir).mail.length, 2)
})

test('a linked leader queues one attributed owner question; answering it targets only that question and Run', async (t) => {
  const { r, ws, chat, request } = project(t)
  const { conversation } = request
  const { run } = await startWork(r.cwd, 'owner', request)
  const b = await startWork(r.cwd, 'owner', { ...request, request: 'b' })
  const dir = findRunById(selectRuns(ws), run)!
  const first = chat.claim(conversation)!
  chat.submitting(first)
  chat.accepted(first)
  chat.settle(first, 'ok')
  edit(dir, (s) => {
    assert.ok(s.leader)
    s.leader.state = 'running'
    s.leader.attempts.push({ id: 'turn1', live: 'warm', state: 'running' })
  })
  const ask = () => callers.run({ role: 'leader', turn: 'warm' }, () => askOwner(dir, 'Which API?', 'ask'))
  assert.throws(() => askOwner(dir, 'Which API?', 'ask'), /Only a running leader/)
  transaction((db) =>
    db.exec(`CREATE TRIGGER full BEFORE INSERT ON conversation_items WHEN NEW.kind='question'
 BEGIN SELECT RAISE(ABORT,'no space'); END`),
  )
  assert.throws(ask, /no space/)
  assert.equal(read(dir).mail.length, 1)
  transaction((db) => db.exec('DROP TRIGGER full'))
  const question = ask().id
  assert.equal(ask().id, question)
  const original = r.env
  Object.assign(original, { FLEET_ROLE: 'leader', FLEET_TURN: 'warm', FLEET_RUN: runId(dir) })
  try {
    assert.equal(r.call('ask', 'Which API?', '--owner', '--key', 'ask').id, question)
    original.FLEET_ROLE = ':chat'
    assert.match(JSON.stringify(r.fail('ask', 'Attempt', '--owner', '--key', 'bad')), /Conversation agents/)
  } finally {
    delete original.FLEET_ROLE
    delete original.FLEET_TURN
    delete original.FLEET_RUN
  }
  const other = callers.run({ role: 'leader', turn: 'warm' }, () => askOwner(dir, 'Which version?', 'second')).id
  const openQuestions = () => chat.linked(conversation).runs!.map((r) => r.questions.map((q) => q.id))
  assert.deepEqual(openQuestions(), [[question, other], []])
  edit(dir, (s) => {
    assert.ok(s.leader)
    s.leader.state = 'idle'
    s.leader.attempts.at(-1)!.state = 'passed'
  })
  const history = chat.history(conversation)!
  assert.equal(history.filter((x) => x.from === 'leader').length, 2)
  assert.deepEqual(history.at(-2), {
    from: 'leader',
    id: history.at(-2)?.id,
    createdAt: history.at(-2)?.createdAt,
    run,
    question,
    body: 'Which API?',
    phase: undefined,
  })
  // A turn that carries this question reads its Run, and only its Run.
  const asking = chat.claim(conversation)!
  assert.deepEqual(asking.source, { run, question })
  assert.throws(() => query((db) => checkChatIdle(db, 'main', run)), /active chat turns/)
  query((db) => checkChatIdle(db, 'main', b.run))
  chat.release(asking)
  chat.markRead(conversation, history.at(-1)!.id)
  assert.equal(chat.firstUnread(conversation), undefined)
  assert.equal(read(dir).mail.at(-1)?.ack, undefined)
  const input = conversations(ws, 'owner').claim(conversation)!
  assert.deepEqual(input.source, { run, question })
  chat.submitting(input)
  chat.accepted(input)
  chat.settle(input, 'Let the owner choose')
  assert.equal(chat.work().length, 1)
  assert.equal(read(dir).mail.at(-2)?.ack, undefined)
  const draft = { conversation, run, question, request: 'answer', transferId: null, body: 'v2' }
  const answer = (changes = {}) => followWork(r.cwd, 'owner', { ...draft, ...changes })
  assert.throws(() => answer({ run: b.run }), /Unknown or answered/)
  assert.throws(() => answer({ question: read(dir).mail[0].id }), /Unknown or answered/)
  const receipt = answer()
  assert.deepEqual(answer(), receipt)
  assert.deepEqual(openQuestions(), [[other], []])
  assert.throws(() => answer({ request: 'again' }), /Unknown or answered/)
  assert.throws(() => answer({ question: undefined }), /different event/)
  assert.equal(read(dir).mail.at(-1)?.reply, question)
  assert.equal(read(dir).mail.at(-1)?.to, 'leader')
  answer({ question: other, request: 'other-answer' })
  assert.deepEqual(chat.work(), [])
  assert.equal(chat.claim(conversation), undefined)
})

test('a new attempt on the same warm session retires the draft; deleting the source fences claimed question text', async (t) => {
  const { r, ws, chat, request } = project(t)
  const { conversation } = request
  const { run } = await startWork(r.cwd, 'owner', request)
  const dir = findRunById(selectRuns(ws), run)!
  const initial = chat.claim(conversation)!
  chat.submitting(initial)
  chat.accepted(initial)
  chat.settle(initial, 'ok')
  edit(dir, (s) => {
    assert.ok(s.leader)
    s.leader.state = 'running'
    s.leader.attempts.push({ id: 'turn1', live: 'warm', state: 'running' })
  })
  const question = callers.run({ role: 'leader', turn: 'warm' }, () => askOwner(dir, 'Which API?', 'ask')).id
  assert.throws(() => reply(dir, question, 'v2'), /from its conversation/)
  const input = chat.claim(conversation)!
  // Simulate the same null reference as ON DELETE SET NULL before dispatch.
  transaction((db) => db.prepare('UPDATE conversation_items SET message_id=NULL WHERE id=?').run(input.input))
  assert.throws(() => chat.submitting(input), /removed or stale/)
  transaction((db) => db.prepare('UPDATE conversation_items SET message_id=? WHERE id=?').run(question, input.input))
  for (const flag of ['gate', 'userStopped'] as const) {
    edit(dir, (s) => {
      assert.ok(s.leader)
      if (flag === 'gate') s.leader.gate = 'gate'
      else s.leader.userStopped = true
    })
    assert.throws(() => chat.submitting(input), /stale/)
    edit(dir, (s) => {
      delete managedLeader(s)[flag]
    })
  }
  edit(dir, (s) => {
    s.tasks.push({
      id: 'api',
      type: 'implement',
      agent: managedLeader(s).agent,
      goal: 'Implement API',
      paths: ['api'],
      contracts: [],
      state: 'pending',
      attempts: [],
      after: [],
    })
  })
  assert.throws(() => chat.submitting(input), /stale/)
  chat.release(input)
  assert.deepEqual(chat.work(), [])
  assert.equal(chat.claim(conversation), undefined)
  edit(dir, (s) => {
    s.tasks = []
  })
  const reclaim = chat.claim(conversation)!
  const target = edit(dir, (s) => {
    const leader = managedLeader(s)
    leader.state = 'idle'
    leader.attempts.at(-1)!.state = 'passed'
    leader.attempts.push({ id: 'turn2', live: 'warm', state: 'passed' })
    confirm(s.mail[0], 'leader')
    return s.name
  })
  assert.throws(
    () => followWork(r.cwd, 'owner', { conversation, run, question, request: 'stale', transferId: null, body: 'v2' }),
    /Stale leader question/,
  )
  assert.throws(() => chat.submitting(reclaim), /stale/)
  edit(dir, (s) => {
    delete managedLeader(s).attempts.at(-1)!.live
  })
  const signal = new AbortController().signal
  await storage(ws, { action: 'archive', target }, signal)
  await assert.rejects(storage(ws, { action: 'delete', target, confirm: true }, signal), /active chat turns/)
  chat.release(reclaim)
  await storage(ws, { action: 'delete', target, confirm: true }, signal)
  assert.throws(() => chat.submitting(reclaim), /Stale/)
  assert.deepEqual(chat.work(), [])
  assert.equal(chat.history(conversation)?.at(-1)?.body, '')
})

test('archiving fences new follow-ups, deleting a Run retires the launch and follow-up keys but not the chat', async (t) => {
  const { r, ws, chat, request } = project(t)
  const { conversation } = request
  const blank = await snapshot('manual')
  const { run } = await startWork(r.cwd, 'owner', request)
  const dir = findRunById(selectRuns(ws), run)!
  const send = (key: string) =>
    followWork(r.cwd, 'owner', { conversation, run, request: key, transferId: null, body: 'fix' })
  edit(dir, (s) => {
    managedLeader(s).state = 'idle'
    for (const mail of s.mail) confirm(mail, 'leader')
  })
  const begun = await snapshot('manual')
  assert.ok(blank && begun)
  const receipt = send('fix')
  const target = edit(dir, (s) => {
    managedLeader(s).state = 'idle'
    for (const mail of s.mail) confirm(mail, 'leader')
    return s.name
  })
  const signal = new AbortController().signal
  await storage(ws, { action: 'archive', target }, signal)
  assert.deepEqual(send('fix'), receipt)
  assert.throws(() => send('another'), /archived/)
  const linked = await snapshot('manual')
  await storage(ws, { action: 'delete', target, confirm: true }, signal)
  const retired = await snapshot('manual')
  assert.ok(linked && retired)
  assert.throws(() => send('fix'), /Unknown work item/)
  await restore(retired.id, signal)
  assert.throws(() => send('fix'), /Unknown work item/)
  // A snapshot from before the deletion returns the Run and its link together.
  await restore(linked.id, signal)
  assert.equal(chat.history(conversation)?.at(-1)?.run, run)
  assert.deepEqual(send('fix'), receipt)
  // Keys used after a snapshot stay spent when it is restored: the follow-up, then the work itself.
  await restore(begun.id, signal)
  assert.throws(() => send('fix'), /rolled back history/)
  assert.equal((await startWork(r.cwd, 'owner', request)).duplicate, true)
  await restore(blank.id, signal)
  chat.resume(conversation)
  await assert.rejects(startWork(r.cwd, 'owner', request), /removed by a restore/)
  await restore(retired.id, signal)
  await assert.rejects(startWork(r.cwd, 'owner', request), /deleted/)
  assert.throws(() => chat.send({ conversation, request: 'fix', body: 'new' }), /Request changed/)
  assert.equal(chat.history(conversation)?.at(-1)?.run, null)
  assert.equal(chat.send(first).conversation, conversation)
  assert.deepEqual(
    query((db) => db.prepare('PRAGMA foreign_key_check').all()),
    [],
  )
})

test('losing follow-up admission during the Run write leaves no message or receipt', async (t) => {
  const { r, ws, request } = project(t)
  const { run } = await startWork(r.cwd, 'owner', request)
  const dir = findRunById(selectRuns(ws), run)!
  const send = () =>
    followWork(r.cwd, 'owner', {
      conversation: request.conversation,
      run,
      request: 'follow',
      transferId: null,
      body: 'fix',
    })
  transaction((db) =>
    db.exec(`CREATE TRIGGER pause BEFORE INSERT ON messages BEGIN UPDATE conversations SET paused=1; END`),
  )
  assert.throws(send, /paused/)
  assert.equal(read(dir).mail.length, 1)
  transaction((db) => db.exec('DROP TRIGGER pause'))
  const receipt = send()
  assert.equal(read(dir).mail[1].id, receipt.message)
})

test('a failed work link rolls back the Run, objective, receipt and directory together', async (t) => {
  const { r, ws, chat, request } = project(t)
  transaction((db) =>
    db.exec(`CREATE TRIGGER no_link BEFORE INSERT ON conversation_items WHEN NEW.kind='work'
    BEGIN SELECT RAISE(ABORT,'cannot link work'); END`),
  )
  await assert.rejects(startWork(r.cwd, 'owner', request), /cannot link work/)
  assert.deepEqual(selectRuns(ws).list, [])
  assert.deepEqual(fs.readdirSync(ws.home), [])
  assert.equal(chat.history(request.conversation)?.length, 1)
  assert.equal(
    query((db) => db.prepare('SELECT count(*) AS n FROM messages').get()?.n),
    0,
  )
  transaction((db) => db.exec('DROP TRIGGER no_link'))
  assert.equal((await startWork(r.cwd, 'owner', request)).duplicate, false)
  assert.deepEqual(
    query((db) => db.prepare('PRAGMA foreign_key_check').all()),
    [],
  )
})

test('two hosts race the first send and turn, then a restarted host recovers the receipt and full reply without a Run', async (t) => {
  const { cwd, env } = testFolder(t)
  const chat = conversations(workspace(cwd), 'owner')
  assert.deepEqual(chat.work(), [])
  assert.throws(() => chat.send({ ...first, body: '   ' }), /Expected a message/)
  assert.equal(fs.existsSync(databaseFile()), false)
  const wal = databaseFile() + '-wal'
  fs.mkdirSync(dirname(wal), { recursive: true, mode: 0o700 })
  fs.writeFileSync(wal, 'unrecovered')
  assert.throws(() => chat.send(first), /orphaned/)
  assert.equal(fs.existsSync(databaseFile()), false)
  assert.equal(fs.readFileSync(wal, 'utf8'), 'unrecovered')
  fs.unlinkSync(wal)
  assert.throws(() => chat.send({ ...first, conversation: 'missing' }), /Unknown conversation/)
  const child = async (operation: string) => {
    const code = `import { conversations } from '${new URL('../src/store/db/conversations.ts', import.meta.url)}'
      import { workspace } from '${new URL('../src/store/workspace.ts', import.meta.url)}'
      const chat = conversations(workspace(process.cwd()),'owner')
      const receipt = chat.send(${JSON.stringify(first)})
      console.log(JSON.stringify({receipt, result: ${operation}}))`
    const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', code], {
      cwd,
      env,
      timeout: 15000,
    })
    return JSON.parse(stdout)
  }
  const compete = 'chat.claim(receipt.conversation)'
  const hosts = await Promise.all([child(compete), child(compete)])
  assert.deepEqual(hosts[0].receipt, hosts[1].receipt)
  assert.equal(
    query((db) => db.prepare('PRAGMA user_version').get()?.user_version),
    schemaVersion,
  )
  const winners = hosts.filter((host) => host.result)
  assert.equal(winners.length, 1)
  const { receipt, result: turn } = winners[0]
  assert.equal(turn.input, receipt.input)
  assert.equal(turn.body, first.body)
  chat.submitting(turn)
  chat.accepted(turn)
  const answer = 'begin' + '蓝'.repeat(8200) + 'middle' + 'z'.repeat(8200) + 'end'
  const reply = chat.settle(turn, answer)
  assert.equal(chat.settle(turn, answer), reply)
  assert.throws(() => chat.settle(turn, 'changed'), /Reply changed/)
  const [sent, answered] = chat.history(receipt.conversation)!
  assert.equal(chat.list()[0].updatedAt, answered.createdAt)
  assert.deepEqual(await child('[chat.work(),chat.history(receipt.conversation),chat.claim(receipt.conversation)]'), {
    receipt,
    result: [
      [],
      [
        { id: receipt.input, createdAt: sent.createdAt, from: 'user', body: first.body, phase: 'settled' },
        { id: reply, createdAt: answered.createdAt, from: 'agent', body: answer, replyTo: receipt.input },
      ],
      null,
    ],
  })
  query((db) => {
    assert.equal(db.prepare('SELECT count(*) AS n FROM runs').get()?.n, 0)
    assert.equal(db.prepare('SELECT count(*) AS n FROM conversation_attempts').get()?.n, 1)
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
  })
})

// A Run that no conversation started.
async function ordinaryRun(t: TestContext) {
  const r = stubbedRepo(t)
  const fields = { agent: 'codex', key: 'plain', permissions: 'ask', multiline: true }
  const { dir } = await start(r.cwd, fields, 'Plain work')
  return { dir, chat: conversations(workspace(r.cwd), 'owner') }
}

test('a Run that no conversation started cannot question the owner through chat', async (t) => {
  const { dir, chat } = await ordinaryRun(t)
  edit(dir, (s) => {
    assert.ok(s.leader)
    s.leader.state = 'running'
    s.leader.attempts.push({ id: 'turn1', live: 'warm', state: 'running' })
  })
  const mail = read(dir).mail.length
  const ask = () => callers.run({ role: 'leader', turn: 'warm' }, () => askOwner(dir, 'Which API?', 'ask'))
  assert.throws(ask, /Missing conversation for owner question/)
  // The profile holding conversations does not link this Run to one.
  chat.send(first)
  assert.throws(ask, /Missing conversation for owner question/)
  assert.equal(read(dir).mail.length, mail)
})

test('release fences its own claim; possible submission holds the queue until settlement', (t) => {
  const { chat, ws } = setup(t)
  const { conversation } = chat.send(first)
  const old = chat.claim(conversation)!
  const queued = chat.send({ conversation, request: 'follow', body: 'Next' })
  chat.release(old)
  const turn = chat.claim(conversation)!
  assert.equal(turn.input, old.input)
  assert.notEqual(turn.attempt, old.attempt)
  assert.throws(() => chat.submitting(old), /Stale/)
  chat.submitting(turn)
  const recovered = conversations(ws, 'owner')
  assert.deepEqual(recovered.work(), [{ conversation, attempt: turn.attempt, phase: 'submitting' }])
  assert.throws(() => recovered.submitting(turn), /Stale/)
  assert.throws(() => recovered.release(turn), /Stale/)
  assert.throws(() => recovered.settle(turn, 'too early'), /Stale/)
  assert.equal(recovered.claim(conversation), undefined)
  recovered.accepted(turn)
  const reply = recovered.settle(turn, 'done')
  assert.deepEqual(recovered.work(), [{ conversation, attempt: null, phase: 'queued' }])
  assert.equal(recovered.claim(conversation)?.input, queued.input)
  assert.equal(recovered.history(conversation, reply, 1)?.[0].body, 'Next')
  assert.equal(recovered.history(conversation, queued.input)?.[0].body, first.body)
})

test('send and settlement are atomic on storage failure, including the first input and the pending wake', (t) => {
  const { chat } = setup(t)
  const fail = () =>
    transaction((db) =>
      db.exec(`CREATE TRIGGER full BEFORE INSERT ON conversation_items BEGIN SELECT RAISE(ABORT,'out of space'); END`),
    )
  const resume = () => transaction((db) => db.exec('DROP TRIGGER full'))
  fail()
  assert.throws(() => chat.send({ ...first, options: { permissions: 'auto', remember: true } }), /out of space/)
  assert.deepEqual(settings(), {})
  assert.equal(
    query((db) => db.prepare('SELECT count(*) AS n FROM conversations').get()?.n),
    0,
  )
  resume()
  const { conversation } = chat.send(first)
  const turn = chat.claim(conversation)!
  chat.submitting(turn)
  chat.accepted(turn)
  fail()
  assert.throws(() => chat.settle(turn, 'answer'), /out of space/)
  assert.equal(chat.work()[0].phase, 'accepted')
  assert.equal(chat.history(conversation)?.length, 1)
  assert.equal(chat.claim(conversation), undefined)
  resume()
  chat.settle(turn, 'answer')
  assert.equal(chat.history(conversation)?.length, 2)
  assert.deepEqual(chat.work(), [])
})

test('receipts are bound to caller, original target, text and workspace, and survive Pause', (t) => {
  const { chat, ws, cwd } = setup(t)
  const receipt = chat.send(first)
  const { conversation } = receipt
  assert.throws(() => chat.send({ ...first, body: 'different' }), /Request changed/)
  assert.throws(() => chat.send({ ...first, conversation }), /Request changed/)
  const other = conversations(ws, 'another')
  const foreign = other.send(first)
  assert.notEqual(foreign.conversation, conversation)
  assert.throws(() => other.claim(conversation), /Unknown conversation/)
  assert.throws(() => other.history(conversation), /Unknown conversation/)
  assert.throws(() => chat.history(conversation, foreign.input), /Unknown page cursor/)
  const turn = chat.claim(conversation)!
  transaction((db) => db.prepare('UPDATE conversations SET paused=1 WHERE id=?').run(conversation))
  assert.deepEqual(chat.send(first), receipt)
  assert.throws(() => chat.send({ conversation, request: 'later', body: 'go' }), /paused/)
  assert.throws(() => chat.submitting(turn), /paused/)
  chat.release(turn)
  assert.deepEqual(chat.work(), [])
  fs.renameSync(cwd, cwd + '.old')
  fs.mkdirSync(cwd)
  assert.throws(() => chat.send(first), /Workspace changed/)
  assert.throws(() => chat.history(conversation), /Workspace changed/)
  const replacement = conversations(workspace(cwd), 'owner')
  assert.throws(() => replacement.send(first), /Unknown conversation/)
  assert.throws(() => replacement.history(conversation), /Unknown conversation/)
})

test('image receipts cover bytes, marker and order and restore the exact queued prompt', async (t) => {
  const { chat, ws } = setup(t)
  const bytes = Uint8Array.from([255, 216, 255, 1])
  const image = { index: 3, mimeType: 'image/jpeg', bytes }
  const other = { ...image, index: 1 }
  const message = { ...first, images: [image, other] }
  const { conversation, input } = chat.send(message)
  assert.throws(() => chat.send({ ...first, images: [image, image] }), /Invalid image number/)
  assert.throws(
    () => chat.send({ ...first, images: [{ ...image, mimeType: 'image/png' }] }),
    /Invalid image attachment/,
  )
  for (const images of [
    [],
    [other, image],
    [image, { ...other, index: 2 }],
    [{ ...image, bytes: Uint8Array.from([255, 216, 255, 2]) }, other],
  ]) {
    assert.throws(() => chat.send({ ...first, images }), /Request changed/)
  }
  const saved = await snapshot('manual')
  assert.ok(saved)
  chat.send({ conversation, request: 'later', body: 'Later', images: [image] })
  await restore(saved.id, new AbortController().signal)
  const restored = conversations(ws, 'owner')
  assert.deepEqual(restored.send(message), { conversation, input })
  const history = restored.history(conversation)!
  assert.equal(history.length, 1)
  assert.deepEqual(history[0].images, [3, 1])
  assert.ok(!JSON.stringify(history).includes('bytes'))
  restored.resume(conversation)
  const claim = restored.claim(conversation)!
  assert.deepEqual(restored.attachment(conversation, input, 3), image)
  assert.throws(() => conversations(ws, 'other').attachment(conversation, input, 3), /Unknown conversation/)
  assert.deepEqual(restored.images(claim), message.images)
  assert.throws(() => conversations(ws, 'other').images(claim), /Unknown conversation/)
  assert.equal(
    query((db) => db.prepare('SELECT count(*) AS n FROM conversation_images').get()?.n),
    2,
  )
  restored.release(claim)
  transaction((db) =>
    db.prepare("UPDATE conversation_images SET data=x'ffd8ff02' WHERE item_id=? AND marker=3").run(input),
  )
  assert.throws(() => restored.attachment(conversation, input, 3), /Image content changed/)
})

test('missing image data prevents a text-only submission or snapshot', async (t) => {
  const { chat } = setup(t)
  const { conversation } = chat.send({
    ...first,
    images: [{ index: 1, mimeType: 'image/jpeg', bytes: Uint8Array.from([255, 216, 255]) }],
  })
  transaction((db) => db.exec('DELETE FROM conversation_images'))
  assert.throws(() => chat.send(first), /Request changed/)
  const turn = chat.claim(conversation)!
  assert.throws(() => chat.images(turn), /Incomplete conversation images/)
  chat.release(turn)
  await assert.rejects(snapshot('manual'), /Incomplete conversation images/)
  transaction((db) => db.exec('DROP TABLE conversation_images'))
  await assert.rejects(snapshot('manual'), /Incomplete Fleet snapshot/)
})

test('the first receipt pins the timeout and permissions, even after new defaults are saved', (t) => {
  const { chat, ws } = setup(t)
  update((s) => {
    s.notify = { events: ['done'] }
  })
  const options = { permissions: 'auto', remember: true, timeout: 42 } as const
  const receipt = chat.send({ ...first, options })
  assert.deepEqual(settings(), { chatPermissions: 'auto', notify: { events: ['done'] } })
  update((s) => {
    s.chatPermissions = 'ask'
  })
  assert.deepEqual(chat.send({ ...first, options }), receipt)
  assert.equal(settings().chatPermissions, 'ask')
  assert.throws(() => chat.send({ ...first, options: { ...options, timeout: 43 } }), /Request changed/)
  assert.throws(() => chat.send({ ...first, options: { ...options, permissions: 'ask' } }), /Request changed/)
  assert.throws(
    () => chat.send({ ...first, request: 'stale', options: { permissions: 'auto', defaultPermissions: true } }),
    /Permissions changed/,
  )
  const { conversation } = receipt
  assert.throws(() => chat.send({ ...first, conversation, request: 'change', options }), /Cannot change/)
  assert.throws(() => conversations(ws, 'other').rename(conversation, 'foreign'), /Unknown conversation/)
  assert.throws(() => chat.rename(conversation, 'bad\ntitle'), /single-line/)
  assert.equal(chat.rename(conversation, '  Updated  '), 'Updated')
  assert.equal(chat.list()[0].opening, first.body)
  const turn = chat.claim(conversation)!
  assert.equal(turn.timeout, 42)
  assert.equal(turn.auto, true)
})
test('git init keeps folder messages accessible without granting any Run authority', (t) => {
  const r = testFolder(t)
  const initial = conversations(workspace(r.cwd), 'owner')
  const { conversation } = initial.send(first)
  r.git(r.cwd, 'init', '-q')
  const chat = conversations(workspace(r.cwd), 'owner')
  assert.equal(chat.list()[0].conversation, conversation)
  assert.equal(chat.history(conversation)?.[0].body, first.body)
  assert.equal(chat.work()[0].conversation, conversation)
  assert.throws(() => chat.origin(conversation, 'work', 'base'), /Unknown conversation/)
  chat.send({ conversation, request: 'next', body: 'Continue' })
  assert.equal(chat.claim(conversation)?.body, first.body)
})

test('Device Bot Home restores with its first message and does not survive an older snapshot', async (t) => {
  const { ws, chat } = setup(t)
  const { requestKey, sourceOf } = await import('../src/devices/source.ts')
  const { saveDeviceBot, deviceBots } = await import('../src/store/db/device-bots.ts')
  const registry = deviceRegistry(ws)
  const origin = 'https://test.example'
  const target = { host: registry.initialize(), workspace: scope(ws, origin), origin, page: origin }
  const source = sourceOf(registry.issue(target, ['chat', 'create']).grant)
  chat.send(first)
  const before = await snapshot('manual')
  const bot = { id: crypto.randomUUID(), name: 'Lin', role: 'Review', route: 'test', storage: 'test' }
  saveDeviceBot(source, bot)
  const input = {
    request: requestKey(source, crypto.randomUUID()),
    body: 'Ready?',
    options: { permissions: 'ask' as const, bot: bot.id },
  }
  const store = conversations(ws, 'owner', bot)
  const { conversation } = store.send(input, source)
  const after = await snapshot('manual')
  const signal = new AbortController().signal
  await restore(before!.id, signal)
  assert.deepEqual(deviceBots(source), [])
  await restore(after!.id, signal)
  assert.equal(deviceBots(source)[0].home, conversation)
  assert.equal(store.history(conversation)?.[0].body, 'You are Lin. Review\n\nReady?')
  assert.throws(
    () => store.send({ ...input, request: requestKey(source, crypto.randomUUID()) }, source),
    /Home already open/,
  )
})

test('Bot restart archives only an idle Home, preserves receipts and never reuses a session', async (t) => {
  const { ws } = setup(t)
  const { requestKey, sourceOf, checkSource } = await import('../src/devices/source.ts')
  const { saveDeviceBot, deviceBots } = await import('../src/store/db/device-bots.ts')
  const registry = deviceRegistry(ws)
  const origin = 'https://test.example'
  const target = { host: registry.initialize(), workspace: scope(ws, origin), origin, page: origin }
  const source = sourceOf(registry.issue(target, ['chat', 'create']).grant)
  const other = sourceOf(registry.issue(target, ['chat', 'create']).grant)
  const bot = { id: crypto.randomUUID(), name: 'Lin', role: 'Review', route: 'test', storage: 'test' }
  saveDeviceBot(source, bot)
  const store = conversations(ws, 'owner', bot, { remoteOnly: true, check: (s) => checkSource(registry, s) })
  const request = () => requestKey(source, crypto.randomUUID())
  const input = { request: request(), body: 'Ready?', options: { bot: bot.id, permissions: 'ask' as const } }
  const receipt = store.send(input, source)
  const home = receipt.conversation
  const restart = () => store.restartBot(source, bot.id, home)
  assert.throws(restart, /unavailable/)
  const turn = store.claim(home)!
  store.submitting(turn, 'old-session')
  assert.throws(restart, /unavailable/)
  store.settle(turn, 'Yes', undefined, 'old-session')
  assert.throws(() => store.restartBot(other, bot.id, home), /changed/)
  assert.throws(() => store.restartBot(source, crypto.randomUUID(), home), /changed/)
  assert.equal(deviceBots(source)[0].home, home)
  const before = await snapshot('manual')
  assert.deepEqual(restart(), { previous: home })
  assert.deepEqual(restart(), { previous: home })
  assert.equal(deviceBots(source)[0].home, undefined)
  assert.deepEqual(deviceBots(source)[0].previous, [home])
  assert.equal(store.history(home)?.at(-1)?.body, 'Yes')
  assert.equal(store.isBotHome(home), true)
  assert.equal(store.list(home)[0].archived, true)
  assert.throws(() => store.send({ request: request(), body: 'Late', conversation: home }, source), /archived/)
  assert.deepEqual(store.send(input, source), receipt)
  assert.throws(() => store.send({ request: input.request, body: 'You are Lin. Review\n\nReady?' }, source), /changed/)
  const after = await snapshot('manual')
  const next = store.send({ ...input, request: request(), body: 'Next' }, source)
  assert.notEqual(next.conversation, home)
  assert.throws(restart, /changed/)
  assert.equal(deviceBots(source)[0].home, next.conversation)
  assert.deepEqual(store.send(input, source), receipt)
  const fresh = store.claim(next.conversation)!
  assert.equal(fresh.session, undefined)
  assert.equal(fresh.body, 'You are Lin. Review\n\nNext')
  store.submitting(fresh, 'new-session')
  store.settle(fresh, 'Done', undefined, 'new-session')
  registry.revoke(source.id)
  assert.throws(() => store.restartBot(source, bot.id, next.conversation), /access denied/)
  const signal = new AbortController().signal
  await restore(before!.id, signal)
  assert.equal(deviceBots(source)[0].home, home)
  assert.equal(store.list(home)[0].archived, undefined)
  await restore(after!.id, signal)
  assert.deepEqual(deviceBots(source)[0].previous, [home])
})

test('Bot edits preserve earlier roles and receipts and atomically switch only the expected idle Home', async (t) => {
  const { ws } = setup(t)
  const { requestKey, sourceOf, checkSource } = await import('../src/devices/source.ts')
  const { saveDeviceBot, deviceBots } = await import('../src/store/db/device-bots.ts')
  const registry = deviceRegistry(ws)
  const origin = 'https://test.example'
  const target = { host: registry.initialize(), workspace: scope(ws, origin), origin, page: origin }
  const source = sourceOf(registry.issue(target, ['chat', 'create']).grant)
  const other = sourceOf(registry.issue(target, ['chat', 'create']).grant)
  const bot = { id: crypto.randomUUID(), name: 'Lin', role: 'Review', route: 'one', storage: 'one' }
  saveDeviceBot(source, bot)
  saveDeviceBot(source, { ...bot, id: crypto.randomUUID(), name: 'Taken' })
  const current = (history?: string) => deviceBots(source, history).find((item) => item.id === bot.id)!
  const authority = { remoteOnly: true, check: (s: typeof source) => checkSource(registry, s) }
  const store = conversations(ws, 'owner', bot, authority)
  const input = () => ({
    request: requestKey(source, crypto.randomUUID()),
    body: 'Ready?',
    options: { bot: bot.id, permissions: 'ask' as const },
  })
  const first = input()
  const receipt = store.send(first, source)
  const settle = (home: string) => {
    const turn = store.claim(home)!
    store.submitting(turn, home)
    store.settle(turn, 'Yes', undefined, home)
  }
  settle(receipt.conversation)
  store.restartBot(source, bot.id, receipt.conversation)
  const { conversation } = store.send(input(), source)
  const change = {
    ...bot,
    expectedHome: conversation,
    revision: current().revision!,
    name: 'Mina',
    role: 'Explain',
    route: 'two',
    storage: 'two',
  }
  const allowed = () => true
  assert.throws(() => store.editBot(source, change, allowed), /unavailable/)
  settle(conversation)
  assert.throws(() => store.editBot(source, change, () => false), /policy/)
  assert.throws(() => store.editBot(other, change, allowed), /Unknown Bot/)
  assert.throws(() => store.editBot(source, { ...change, expectedHome: null }, allowed), /changed/)
  assert.throws(() => store.editBot(source, { ...change, name: 'taken' }, allowed), /UNIQUE/)
  assert.equal(current().home, conversation)
  assert.deepEqual(current().previous, [receipt.conversation])
  const result = store.editBot(source, change, allowed)
  assert.notEqual(result.revision, change.revision)
  assert.deepEqual(store.editBot(source, change, allowed), result)
  assert.throws(() => store.editBot(source, { ...change, role: 'Lost edit' }, allowed), /changed/)
  assert.equal(current().home, undefined)
  assert.deepEqual(current().previous, [conversation, receipt.conversation])
  assert.equal(current(receipt.conversation).role, bot.role)
  assert.equal(current(conversation).name, bot.name)
  assert.deepEqual(store.send(first, source), receipt)
  assert.throws(() => store.send(input(), source), /changed/)
  const snapshotEdit = await snapshot('manual')
  const profile = { ...change, revision: result.revision, expectedHome: null, role: 'Translate' }
  const updated = store.editBot(source, profile, allowed)
  const nextStore = conversations(ws, 'owner', profile, authority)
  const next = input()
  assert.throws(
    () => nextStore.send({ ...next, options: { ...next.options, botRevision: result.revision } }, source),
    /changed/,
  )
  const sent = nextStore.send({ ...next, options: { ...next.options, botRevision: updated.revision } }, source)
  assert.equal(nextStore.history(sent.conversation)?.[0].body, 'You are Mina. Translate\n\nReady?')
  assert.deepEqual(store.editBot(source, profile, allowed), updated)
  assert.equal(current().home, sent.conversation)
  assert.equal(current(conversation).role, bot.role)
  await restore(snapshotEdit!.id, new AbortController().signal)
  assert.equal(current().role, 'Explain')
  assert.equal(current().revision, result.revision)
  assert.equal(current(conversation).role, bot.role)
  registry.revoke(source.id)
  assert.throws(() => store.editBot(source, profile, allowed), /access denied/)
})

test('remote input and receipt share one grant across rotations and never acquire local authority', async (t) => {
  const { ws, chat } = setup(t)
  const { requestKey, sourceOf, checkSource } = await import('../src/devices/source.ts')
  const { deviceRegistry } = await import('../src/devices/registry.ts')
  const repo = deviceRegistry(ws)
  const origin = 'https://test.example'
  const target = { host: repo.initialize(), workspace: scope(ws, origin), origin, page: origin }
  const { grant, token } = repo.issue(target, ['chat', 'create'])
  const source = sourceOf(grant)
  const id = crypto.randomUUID(),
    request = requestKey(source, id)
  const message = { ...first, request }
  assert.throws(() => chat.send(message), /Missing remote source/)
  const receipt = chat.send(message, source)
  assert.deepEqual(chat.receipt(request, source), receipt)
  assert.equal(chat.claim(receipt.conversation), undefined)
  const fresh = sourceOf(repo.renew(grant, token).grant)
  assert.equal(requestKey(fresh, id), request)
  assert.deepEqual(chat.send(message, fresh), receipt)
  assert.throws(() => chat.send({ ...message, body: 'other' }, fresh), /Request changed/)
  const other = sourceOf(repo.issue(target, ['chat', 'create']).grant)
  assert.notEqual(requestKey(other, id), request)
  assert.throws(() => chat.receipt(request, other), /Request changed/)
  assert.equal(chat.receipt(requestKey(other, id), other), undefined)
  const host = conversations(ws, 'owner', undefined, { remoteOnly: true, check: (s) => checkSource(repo, s) })
  const local = chat.send({ conversation: receipt.conversation, request: 'local', body: 'local' })
  const later = chat.send(
    { conversation: receipt.conversation, request: requestKey(other, crypto.randomUUID()), body: 'later' },
    other,
  )
  const turn = host.claim(receipt.conversation)!
  repo.revoke(source.id)
  assert.throws(() => host.submitting(turn), /Remote access unavailable/)
  host.release(turn)
  assert.equal(host.claim(receipt.conversation), undefined)
  const next = chat.claim(receipt.conversation)!
  assert.equal(next.input, local.input)
  chat.submitting(next)
  chat.accepted(next)
  chat.settle(next, 'done')
  assert.equal(host.claim(receipt.conversation)?.input, later.input)
  const saved = query(
    (db) => db.prepare('SELECT remote_source FROM conversation_items WHERE id=?').get(receipt.input)?.remote_source,
  )
  assert.deepEqual(JSON.parse(String(saved)), source)
  transaction((db) => db.prepare('UPDATE conversation_items SET remote_source=NULL WHERE id=?').run(receipt.input))
  assert.throws(() => chat.receipt(request, source), /Missing remote source/)
})

test('Git Device retries and queued input cannot inherit local access to earlier folder chats', async (t) => {
  const r = testFolder(t)
  const old = conversations(workspace(r.cwd), 'owner')
  const { conversation } = old.send(first)
  const turn = old.claim(conversation)!
  old.submitting(turn)
  old.accepted(turn)
  old.settle(turn, 'done')
  r.git(r.cwd, 'init', '-q')
  const ws = workspace(r.cwd)
  const { requestKey, sourceOf } = await import('../src/devices/source.ts')
  const { deviceRegistry } = await import('../src/devices/registry.ts')
  const repo = deviceRegistry(ws)
  const origin = 'https://test.example'
  const target = { host: repo.initialize(), workspace: scope(ws, origin), origin, page: origin }
  const source = sourceOf(repo.issue(target, ['chat', 'create']).grant)
  const local = conversations(ws, 'owner', undefined, { check: () => 'unavailable' })
  const message = { conversation, request: requestKey(source, crypto.randomUUID()), body: 'Git only' }
  assert.throws(() => local.send(message, source), /Unknown conversation/)

  // Reproduce a queued send admitted by an older Server before the scope check.
  const prior = local.send({ ...message, request: 'legacy' })
  transaction((db) =>
    db
      .prepare('UPDATE conversation_items SET request_id=?,remote_source=? WHERE id=?')
      .run(message.request, JSON.stringify(source), prior.input),
  )
  assert.throws(() => local.receipt(message.request, source), /Unknown conversation/)
  assert.throws(() => local.send(message, source), /Unknown conversation/)
  const next = local.send({ conversation, request: 'local', body: 'continue locally' })
  assert.equal(local.claim(conversation)?.input, next.input)
  assert.equal(local.history(conversation)?.find((item) => item.id === prior.input)?.phase, 'abandoned')
})

test('git init leaves a genuine folder Device input pending for its original scope', async (t) => {
  const { cwd, git } = testFolder(t)
  const ws = workspace(cwd)
  const chat = conversations(ws, 'owner')
  const { requestKey, sourceOf, checkSource } = await import('../src/devices/source.ts')
  const { deviceRegistry } = await import('../src/devices/registry.ts')
  const repo = deviceRegistry(ws)
  const origin = 'https://test.example'
  const target = { host: repo.initialize(), workspace: scope(ws, origin), origin, page: origin }
  const source = sourceOf(repo.issue(target, ['chat', 'create']).grant)
  const receipt = chat.send({ ...first, request: requestKey(source, crypto.randomUUID()) }, source)
  git(cwd, 'init', '-q')
  const gitWorkspace = workspace(cwd)
  const devices = deviceRegistry(gitWorkspace)
  const checkout = conversations(gitWorkspace, 'owner', undefined, { check: (source) => checkSource(devices, source) })
  assert.equal(checkout.claim(receipt.conversation), undefined)
  assert.equal(checkout.work()[0]?.conversation, receipt.conversation)
  assert.equal(checkout.work()[0]?.phase, 'queued')
  const next = checkout.send({ conversation: receipt.conversation, request: 'local', body: 'after revocation' })
  repo.revoke(source.id)
  assert.equal(checkout.claim(receipt.conversation)?.input, next.input)
  assert.equal(checkout.history(receipt.conversation)?.[0].phase, 'abandoned')
})
