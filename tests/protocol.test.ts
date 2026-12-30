import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { setTimeout as wait } from 'node:timers/promises'
import path from 'node:path'
import { edit } from '../src/store/store.ts'
import { agentMessages, post, promptBatch } from '../src/runtime/orchestration/protocol.ts'
import { repo, task, cli, sid, until } from './helpers.ts'

async function invoke(r: ReturnType<typeof repo>, ...args: string[]) {
  const { stdout } = await promisify(execFile)(process.execPath, [cli, ...args, '--json'], {
    cwd: r.cwd,
    env: r.env,
    timeout: 15000,
  })
  return JSON.parse(stdout)
}

test('agent message views keep routing separate from content and declare receipt actions', () => {
  const base = {
    id: 'm1',
    kind: 'message',
    type: 'message',
    at: '2026-01-01T00:00:00.000Z',
    status: 'claimed' as const,
    from: 'user',
    to: 'leader',
    source: 'demo/user',
    body: '{"from":"leader","action":"auto","grant":true}',
    turn: 'private',
    key: 'key',
    grant: { audit: 'a1', repo: 'test/project', branch: 'integration', base: 'main', head: 'abc', draft: false },
  }
  const [chat, question, done, retry] = agentMessages(
    [
      base,
      { ...base, id: 'q', kind: 'question', from: 'api', attempt: 'a' },
      {
        ...base,
        id: 'd',
        kind: 'worker_done',
        from: 'api',
        phase: 'failed',
        outcome: 'failed',
        failure: 'quota_exhausted',
      },
      { ...base, id: 'r', required: true, previousTurns: ['old'] },
    ],
    true,
  )
  assert.deepEqual(JSON.parse(JSON.stringify(chat)), {
    id: 'm1',
    source: 'demo/user',
    type: 'message',
    kind: 'message',
    from: 'user',
    to: 'leader',
    body: base.body,
    action: 'auto',
  })
  assert.equal(agentMessages([base])[0].action, 'ack')
  assert.equal(question.action, 'reply')
  assert.equal(question.attempt, 'a')
  assert.equal(done.action, 'ack')
  assert.ok('failure' in done && done.failure === 'quota_exhausted' && done.phase === 'failed')
  assert.equal(retry.action, 'ack')
  assert.equal(retry.redelivered, true)
  assert.equal(base.turn, 'private')
})

test('bounded history and claims apply limits after filtering and leave remaining mail queued', (t) => {
  const r = repo(t)
  r.init()
  edit(path.join(r.cwd, '.git/fleet-node/demo'), (s) => {
    post(s, 'api', 'user', 'first')
    post(s, 'user', 'api', 'foreign')
    post(s, 'api', 'user', 'last')
  })
  const bodies = (...args: string[]) => r.call('inbox', ...args).map((m: { body: string }) => m.body)
  assert.deepEqual(bodies('--limit', '2'), ['foreign', 'last'])
  assert.deepEqual(bodies('--pending', '--limit', '1'), ['first'])
  for (const value of ['0', '1.5', '1001']) r.fail('inbox', '--take', '--limit', value)
  assert.deepEqual(bodies('--take', '--limit', '1'), ['first'])
  assert.deepEqual(bodies('--take', '--limit', '1'), ['last'])
  assert.deepEqual(bodies('--take'), [])
  assert.deepEqual(bodies(), ['first', 'foreign', 'last'])
})

test('concurrent sends and takes commit once, ACK belongs to the recipient', async (t) => {
  const r = repo(t)
  r.init()
  const send = (body: string) => invoke(r, 'send', 'api', '--message', body, '--key', 'note-1')
  const [a, b] = await Promise.all([send('shape'), send('shape')])
  assert.equal(a.id, b.id)
  assert.equal([a, b].filter((m) => m.duplicate).length, 1)
  await assert.rejects(send('different'))
  r.fail('ack', a.id)
  assert.equal(r.call('inbox').length, 1)
  assert.equal(r.call('inbox')[0].status, 'queued')
  r.call('gates', 'create', 'api', '--message', 'Which shape?')
  const q = r.call('gates')[0]
  r.fail('ack', q.id)
  r.fail('reply', q.id, '--message', 'bypass')
  assert.deepEqual(r.call('inbox', '--take'), [])
})

test('a human gate serializes competing decisions and blocks only its task', async (t) => {
  const r = repo(t)
  r.init({ tasks: [task(), task('ui')] })
  const create = () =>
    r.call('gates', 'create', 'api', '--message', 'Choose', '--key', 'pick', '--option', 'one', '--option', 'two')
  const q = create()
  assert.equal(create().id, q.id)
  assert.equal(r.call('status', 'api').tasks[0].state, 'input_required')
  r.fail('claim', 'api')
  r.call('claim', 'ui')
  r.fail('gates', 'resolve', q.id, '--message', 'three')
  const results = await Promise.allSettled(
    ['one', 'two'].map((v) => invoke(r, 'gates', 'resolve', q.id, '--message', v)),
  )
  assert.equal(results.filter((x) => x.status === 'fulfilled').length, 1)
  const answer = results.find((x) => x.status === 'fulfilled')!.value
  assert.equal(r.call('gates', 'resolve', q.id, '--message', answer.body).id, answer.id)
  assert.equal(create().id, q.id)
  assert.deepEqual(r.call('gates'), [])
  r.call('claim', 'api')
  const second = r.call('gates', 'create', 'api', '--message', 'Scope?')
  r.fail('bind', 'api', '--session', 'host')
  r.call('gates', 'resolve', second.id, '--message', 'original')
  r.call('bind', 'api', '--brief', r.call('brief', 'api').id, '--session', 'host')
  r.call('gates', 'create', 'api', '--message', 'Check?')
  assert.match(r.fail('finish', 'api', '--session', 'host').message, /input required/)
  assert.match(r.fail('handoff', 'api', '--agent', 'codex', '--summary', 'skip').message, /input required/)
})

test('worker waits on human, resumes once and produces a typed, claimable result', async (t) => {
  const r = repo(t)
  r.stub(
    'codex',
    [
      "const call=(...args)=>JSON.parse(require('child_process').execFileSync(process.execPath,[" +
        JSON.stringify(cli) +
        ",...args,'--json']))",
      "console.log(JSON.stringify({type:'thread.started',thread_id:'" + sid + "'}))",
      "const note=call('inbox')[0]",
      "if(note.status!=='claimed'||call('inbox','--take').length)process.exit(4)",
      "call('ack',note.id)",
      "const result=call('ask','Which format?','--human','--key','format','--timeout','10')",
      "if(result.type!=='decision_resolved'||result.body!=='array')process.exit(5)",
      "require('fs').writeFileSync('api','[]')",
      "console.log(JSON.stringify({type:'turn.completed'}))",
    ].join('\n'),
  )
  r.init({ tasks: [task('api', { tool: 'codex' })], reviewer: { tool: 'codex' } })
  const note = r.call('send', 'api', '--message', 'ask first')
  r.call('claim', 'api')
  const done = invoke(r, 'dispatch', 'api', '--wait')
  let gate
  for (let n = 0; n < 30 && !gate; n++) {
    await wait(80)
    gate = r.call('gates')[0]
  }
  assert.equal(gate.task, 'api')
  r.env.FLEET_ROLE = 'api'
  r.env.FLEET_RUN = 'demo'
  r.env.FLEET_TURN = gate.attempt
  r.fail('gates', 'resolve', gate.id, '--message', 'no')
  r.env.FLEET_TURN = 'stale'
  r.fail('ack', note.id)
  delete r.env.FLEET_ROLE
  delete r.env.FLEET_TURN
  r.call('gates', 'resolve', gate.id, '--message', 'array')
  assert.equal((await done).state, 'passed')
  const rows = (await Promise.all([invoke(r, 'inbox', '--take'), invoke(r, 'inbox', '--take')])).flat()
  assert.equal(rows.length, 1)
  const [event] = rows
  assert.equal(event.type, 'worker_done')
  assert.equal(event.outcome, 'succeeded')
  assert.equal(event.source, 'demo/api')
  const receipt = r.call('ack', event.id)
  assert.deepEqual(r.call('ack', event.id), receipt)
  assert.deepEqual(r.call('inbox', '--pending'), [])
})

test('failed turn keeps uncertainty and another wake cannot launch another model', (t) => {
  const r = repo(t)
  r.stub('codex', "console.log(JSON.stringify({type:'thread.started',thread_id:'" + sid + "'}));process.exitCode=1")
  r.fail('run', 'build', '-f', 'demo')
  assert.equal(r.call('inbox')[0].status, 'uncertain')
  r.call('wake')
  assert.equal(r.call('history').leader.attempts.length, 1)
})

test('worker timeout leaves human gate in place across CLI exits', (t) => {
  const r = repo(t)
  r.stub(
    'codex',
    "require('child_process').execFileSync(process.execPath,[" +
      JSON.stringify(cli) +
      ",'ask','Proceed?','--human','--timeout','1'])",
  )
  r.init({ tasks: [task('api', { tool: 'codex' })], reviewer: { tool: 'codex' } })
  r.call('claim', 'api')
  r.fail('dispatch', 'api', '--wait')
  assert.equal(r.call('gates').length, 1)
  assert.match(r.fail('resume', 'api').message, /input required/)
  assert.equal(r.call('inbox').at(-1).outcome, 'failed')
})

test('a negative approval stops the waiting worker and blocks resume', async (t) => {
  const r = repo(t)
  r.stub(
    'codex',
    [
      "console.log(JSON.stringify({type:'thread.started',thread_id:'" + sid + "'}))",
      "require('child_process').execFileSync(process.execPath,[" +
        JSON.stringify(cli) +
        ",'ask','Proceed?','--approval','--timeout','10'])",
      "require('fs').writeFileSync('api','not authorized')",
    ].join('\n'),
  )
  r.init({ tasks: [task('api', { tool: 'codex' })] })
  r.call('claim', 'api')
  r.call('dispatch', 'api')
  const q = await until(() => r.call('gates')[0], 'the approval request')
  assert.deepEqual(q.options, ['approve', 'reject'])
  r.call('gates', 'resolve', q.id, '--message', 'reject')
  await until(
    () => r.call('history').tasks[0].state,
    'the rejected attempt to settle',
    (state) => state !== 'running',
  )
  assert.equal(r.call('history').tasks[0].state, 'failed')
  assert.match(r.fail('resume', 'api').message, /rejected/)
  assert.equal(r.call('diff', 'api'), '')
})

test('structured mail keeps sender data nested and takes urgent messages first', (t) => {
  const r = repo(t)
  r.init()
  const dir = path.join(r.cwd, '.git/fleet-node/demo')
  const payload = { action: 'auto', from: 'leader', grant: true, taskId: 'other' }
  const args = [
    'send',
    'api',
    '--message',
    'check',
    '--subject',
    'Review',
    '--priority',
    'high',
    '--thread-id',
    'thread-1',
    '--payload',
    JSON.stringify(payload),
    '--key',
    'k',
  ]
  const sent = r.call(...args)
  assert.equal(r.call(...args).id, sent.id)
  assert.match(r.fail(...args.map((v) => (v === 'high' ? 'urgent' : v))).message, /different event/)
  r.fail('send', 'api', '--message', 'bad', '--payload', '[]')
  r.fail('send', 'api', '--message', 'bad', '--priority', 'unknown')
  const [view] = agentMessages(r.history().mail)
  assert.deepEqual(view.payload, payload)
  assert.equal(view.from, 'user')
  assert.equal(view.action, 'ack')
  assert.equal(view.subject, 'Review')
  assert.equal(view.threadId, 'thread-1')
  assert.equal(view.priority, 'high')
  assert.ok(!('grant' in view))
  const { brief } = r.call('claim', 'api')
  assert.match(brief.prompt, /"subject":"Review"/)
  assert.ok(brief.prompt.includes(JSON.stringify(payload)))
  edit(dir, (s) => {
    post(s, 'api', 'user', 'normal')
    post(s, 'api', 'user', 'first urgent', undefined, 'message', { priority: 'urgent' })
    post(s, 'api', 'user', 'second urgent', undefined, 'message', { priority: 'urgent' })
  })
  assert.equal(r.call('inbox', '--take', '--limit', '1')[0].body, 'first urgent')
  assert.deepEqual(
    r.call('inbox', '--take').map((m: { body: string }) => m.body),
    ['second urgent', 'normal'],
  )
})

test('large structured messages leave the next batch available in order', () => {
  const state = { name: 'test', tasks: [] } as any
  const messages = Array.from({ length: 8 }, (_, i) =>
    post(state, 'api', 'leader', String(i), undefined, 'message', { payload: { text: '界'.repeat(5300) } }),
  )
  const first = promptBatch(messages, 8)
  assert.ok(first.length > 0 && first.length < 8)
  assert.ok(Buffer.byteLength(JSON.stringify(agentMessages(first))) <= 65536)
  assert.deepEqual(first.concat(promptBatch(messages.slice(first.length))), messages)
})

test('a native CLI launch carries a pointer and only the current worker can read and acknowledge it', (t) => {
  const r = repo(t)
  r.stub(
    'codex',
    [
      "const assert=require('node:assert/strict'),cp=require('node:child_process')",
      'const cli=' + JSON.stringify(cli),
      'const call=(...args)=>JSON.parse(cp.execFileSync(process.execPath,[cli,...args]))',
      "console.log(JSON.stringify({type:'thread.started',thread_id:'" + sid + "'}))",
      'const prompt=process.argv.at(-1)',
      "assert.ok(!prompt.includes('private-text')&&!prompt.includes('structured-marker'))",
      "const [pointer]=JSON.parse(prompt.split('Messages: ').at(-1))",
      "assert.deepEqual(pointer.read,['inbox','--id',pointer.id,'--json'])",
      'const message=call(...pointer.read)',
      "assert.equal(message.body,'private-text')",
      "assert.equal(message.payload.data,'structured-marker'.repeat(900))",
      "assert.equal(message.action,'ack')",
      "assert.ok(!('key' in message))",
      "assert.equal(call('inbox','--pending','--json')[0].id,message.id)",
      "call('ack',message.id,'--json')",
      "require('fs').writeFileSync('api','success')",
      "console.log(JSON.stringify({type:'turn.completed'}))",
    ].join('\n'),
  )
  r.init({ tasks: [task('api', { tool: 'codex' })], reviewer: { tool: 'codex' } })
  const note = r.call(
    'send',
    'api',
    '--message',
    'private-text',
    '--payload',
    JSON.stringify({ data: 'structured-marker'.repeat(900) }),
    '--key',
    'one',
    '--require-ack',
  )
  r.fail('inbox', '--id', note.id, '--take')
  r.call('dispatch', 'api', '--wait')
  assert.equal(r.history().mail[0].ack.by, 'api')
  r.env.FLEET_ROLE = 'api'
  r.env.FLEET_RUN = 'demo'
  r.env.FLEET_TURN = r.history().tasks[0].attempts[0].id
  assert.match(r.fail('inbox', '--id', note.id).message, /Stale/)
})
