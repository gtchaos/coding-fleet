import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { cli, repo, sid, task } from './helpers.ts'
import { pollView } from '../src/store/view.ts'
import { commands, help } from '../src/cli/help.ts'
import { adapters } from '../src/agents/adapters.ts'
import { support } from '../src/agents/doctor.ts'
import { capabilities } from '../src/agents/agents.ts'

const codex = { tool: 'codex' }
const begin = "console.log(JSON.stringify({type:'thread.started',thread_id:'" + sid + "'}));"
const end = "console.log(JSON.stringify({type:'turn.completed',usage:{total_tokens:27}}));"
const asyncCli = (r: ReturnType<typeof repo>, ...args: string[]) =>
  promisify(execFile)(process.execPath, [cli, ...args], { cwd: r.cwd, env: r.env, timeout: 20000 })

test('concurrent keyed start launches once, verifies request and survives missing binary', async (t) => {
  const r = repo(t)
  r.stub('codex', begin + "require('fs').appendFileSync('calls','x');" + end)
  const args = ['run', 'Fix login', '--agent', 'codex', '--key', 'issue:1', '--vendors', 'openai', '--json']
  const receipts = await Promise.all([asyncCli(r, ...args), asyncCli(r, ...args)])
  const [a, b] = receipts.map((x) => JSON.parse(x.stdout))
  assert.equal(a.fleet, b.fleet)
  assert.notEqual(!!a.duplicate, !!b.duplicate)
  assert.equal(fs.readFileSync(r.cwd + '/calls', 'utf8'), 'x')
  fs.unlinkSync(r.bin + '/codex')
  r.env.PATH = r.bin + ':/usr/bin:/bin'
  assert.equal(JSON.parse(r.invoke(...args).stdout).duplicate, true)
  assert.match(r.fail('run', 'different', '--key', 'issue:1').message, /different/)
  assert.match(r.fail('run', 'Fix login', '--key', 'issue:1', '--agent', 'claude').message, /different/)
  assert.match(
    r.fail('run', 'Fix login', '--key', 'issue:1', '--agent', 'codex', '--vendors', 'openai', '--permissions', 'ask')
      .message,
    /different/,
  )
  assert.match(
    r.fail('run', 'Fix login', '--key', 'issue:1', '--agent', 'codex', '--vendors', 'openai', '--publish', 'draft')
      .message,
    /different/,
  )
  assert.equal(r.call('list')[0].objective, 'Fix login')
  assert.equal(r.call('list')[0].tokens, 27)
  assert.match(r.invoke('list').stdout, /Fix login/)
  assert.equal(r.call('history').leader.runs.length, 1)
})

test('catalog discovery is explicit, scoped and never invents authorization', (t) => {
  const r = repo(t)
  r.stub('codex', "require('fs').writeFileSync('unexpected','x')")
  r.stub(
    'pi',
    "if(process.argv[2]!=='--list-models')process.exit(1);console.log('provider  model  context\\ndeepseek  chat  128k')",
  )
  r.stub('opencode', "if(process.argv[2]!=='models')process.exit(1);console.log('zai/glm-5')")
  r.stub('agy', "if(process.argv[2]!=='models')process.exit(1);console.log('Gemini High')")
  r.stub('gemini', 'process.exit(9)')
  r.stub('claude', 'process.exit(9)')
  assert.equal(r.call('discover').pi, r.bin + '/pi')
  const models = r.call('discover', '--models')
  const row = (tool: string) => models.find((m: { tool: string }) => m.tool === tool)
  assert.equal(row('codex').source, 'default')
  assert.equal(row('codex').authorization, 'unknown')
  assert.deepEqual(row('pi').models, [{ provider: 'deepseek', model: 'chat' }])
  assert.equal(row('opencode').models[0].provider, 'zai')
  assert.equal(row('agy').models[0].model, 'Gemini High')
  assert.ok(!fs.existsSync(r.cwd + '/unexpected'))
  r.stub('agy', "console.error('private failure');process.exit(1)")
  assert.equal(r.call('discover', '--models', '--agent', 'agy')[0].source, 'unknown')
  r.fail('discover', '--models', '--agent', 'unknown')
})

test('the CLI index fits one 80×24 screen with common commands first and every command listed once', (t) => {
  const r = repo(t)
  const index = r.invoke('--help').stdout.trimEnd()
  const lines = index.split('\n')
  // Leave a line for the command and one for the next shell prompt.
  assert.ok(lines.length <= 22)
  assert.ok(lines.every((line) => line.length < 80))
  const [intro, common, more] = index.split('\n\n')
  assert.match(intro, /fleet --resume ID[\s\S]*fleet COMMAND --help/)
  const primary = common
    .split('\n')
    .slice(1)
    .map((line) => line.trim().split(' ')[0])
  assert.deepEqual(primary, ['run', 'list', 'status', 'logs', 'diff', 'report', 'doctor'])
  assert.match(more, /Agent protocol +init +dispatch +claim +brief +bind.*wake/)
  const other = more
    .split('\n')
    .slice(1)
    .flatMap((line) => line.trim().split(/ {2,}/).slice(1))
  assert.deepEqual([...primary, ...other].sort(), Object.keys(commands).sort())
  for (const name of Object.keys(commands)) assert.ok(help(name).startsWith('fleet ' + name))
})

test('scoped help and status filters use real scheduler readiness', (t) => {
  const r = repo(t)
  const h = r.invoke('resume', '--help').stdout
  assert.match(h, /--once/)
  assert.doesNotMatch(h, /fleet run/)
  r.init({ tasks: [task(), { ...task('db'), after: ['api'] }] })
  assert.equal(r.call('status', '--ready').tasks[0].task, 'api')
  assert.equal(r.call('status', '--blocked').tasks[0].task, 'db')
  assert.deepEqual(r.call('status', '--running').tasks, [])
  r.fail('status', '--running', '--ready')
  r.fail('send', 'leader', '--note', 'user cannot impersonate')
  r.fail('send', 'leader', '--note', 'test', '--message', 'test')
  r.fail('logs', 'api', '--tail', '0')
})

test('active notes overwrite without mail, and follow drains only this attempt', async (t) => {
  const r = repo(t)
  r.stub(
    'codex',
    begin +
      `
    const fs=require('fs'),cp=require('child_process')
    for(const note of ['building','checking schema']){
      cp.execFileSync(process.execPath,[${JSON.stringify(cli)},'send','leader','--note',note])
    }
    fs.writeFileSync('api','ready')
    console.error('warning')
    console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'working'}}))
    const timer=setInterval(()=>{
      if (!fs.existsSync(${JSON.stringify(r.tmp + '/finish')}))return
      clearInterval(timer)
      ${end}
    },50)
  `,
  )
  r.init({ tasks: [task('api', codex)] })
  const { worktree } = r.call('claim', 'api')
  const worker = asyncCli(r, 'dispatch', 'api', '--wait', '--timeout', '15')
  try {
    for (let n = 0; n < 120 && !fs.existsSync(worktree + '/api'); n++) await wait(50)
    const [row] = r.call('status', '--running').tasks
    assert.equal(row.note, 'checking schema')
    assert.match(r.invoke('status').stdout, /checking schema/)
    assert.deepEqual(r.call('history').mail ?? [], [])
    assert.equal(r.call('logs', 'api', '--stderr'), 'warning')
    assert.match(r.call('logs', 'api', '--raw'), /"agent_message"/)
    assert.equal(r.call('logs', 'api', '--tail', '1'), 'item.completed working')
    const stream = asyncCli(r, 'logs', 'api', '--follow', '--json')
    await wait(300)
    fs.writeFileSync(r.tmp + '/finish', '')
    const { stdout } = await stream
    assert.deepEqual(
      stdout
        .trim()
        .split('\n')
        .map((x) => JSON.parse(x)),
      ['thread.started ' + sid, 'item.completed working', 'turn.completed'],
    )
  } finally {
    fs.writeFileSync(r.tmp + '/finish', '')
    await worker
  }
  assert.equal(r.call('list')[0].tokens, 27)
  Object.assign(r.env, { FLEET_ROLE: 'api', FLEET_NAME: 'demo', FLEET_TURN: 'stale' })
  assert.match(r.fail('send', 'leader', '--note', 'late').message, /Stale/)
})

test('agent selection narrows catalog calls and rejects misplaced flags', (t) => {
  const r = repo(t)
  r.stub('agy', "console.log('Gemini High')")
  r.stub('pi', "require('fs').writeFileSync('unexpected','x')")
  const rows = r.call('discover', '--models', '--agent', 'agy')
  assert.equal(rows.length, 1)
  assert.equal(rows[0].models[0].model, 'Gemini High')
  assert.ok(!fs.existsSync(r.cwd + '/unexpected'))
  r.fail('discover', '--agent', 'agy')
  r.fail('discover', '--models', '--agent', 'agy', '--agent', 'pi')
  r.fail('discover', '--models', '--model', 'unknown')
  r.fail('discover', '--models', '--timeout', '7')
})

test('an unreadable run is isolated but its exact key cannot be reused', (t) => {
  const r = repo(t)
  r.stub('codex', begin + end)
  r.call('run', 'first', '--key', 'one', '--run', 'broken')
  const db = new DatabaseSync(r.tmp + '/.coding-fleet/orchestration.db')
  db.exec("UPDATE runs SET metadata='{' WHERE name='broken'")
  db.close()
  assert.match(r.fail('run', 'first', '--key', 'one', '--run', 'broken').message, /receipt unavailable/)
  const args = ['run', 'second', '--key', 'two', '--run', 'healthy']
  r.call(...args)
  assert.equal(r.call(...args).duplicate, true)
  const rows = r.call('list')
  assert.equal(rows.length, 2)
  assert.equal(rows[1].state, 'unavailable')
  assert.equal(rows[0].fleet, 'healthy')
})

test('follow binds to the dispatch immediately and consistently tails an unterminated final line', async (t) => {
  const r = repo(t)
  r.stub('codex', begin + "require('fs').writeFileSync('api','draft');setTimeout(()=>{" + end + '},500)')
  r.init({ tasks: [task('api', codex)] })
  r.call('claim', 'api')
  const dispatch = r.call('dispatch', 'api')
  const result = await asyncCli(r, 'logs', 'api', '--follow')
  assert.match(result.stdout, /turn.completed/)
  const run = r.call('history').tasks[0].runs[0]
  assert.equal(dispatch.id, run.id)
  fs.writeFileSync(run.log + '.err', 'one\ntwo\nthree')
  const args = ['logs', 'api', '--tail', '1', '--stderr']
  assert.equal(r.call(...args), 'three')
  assert.equal(r.invoke(...args, '--follow').stdout, 'three\n')
  fs.writeFileSync(
    run.log,
    JSON.stringify({
      type: 'item.completed',
      item: { type: 'command_execution', output: 'x'.repeat(75000) + 'private-output' },
    }) + '\n',
  )
  assert.equal(r.call('logs', 'api', '--follow'), '[truncated event omitted]')
  assert.equal(r.call('logs', 'api'), '[truncated event omitted]')
  assert.match(r.call('logs', 'api', '--raw'), /private-output/)
  fs.writeFileSync(run.log, '{"secret":"private-output"')
  assert.doesNotMatch(r.call('logs', 'api'), /private-output/)
})

test('launch receipts survive restart without a file index', (t) => {
  const r = repo(t)
  r.stub('codex', begin + end)
  const args = ['run', 'first', '--key', 'one', '--run', 'original']
  r.call(...args)
  assert.ok(!fs.existsSync(r.cwd + '/.git/fleet-node/.requests'))
  assert.equal(r.call(...args).duplicate, true)
  assert.equal(r.call('history').leader.runs.length, 1)
})

test('command paths reject typos, misplaced flags and duplicate selectors before startup', (t) => {
  const r = repo(t)
  r.stub('codex', "require('fs').writeFileSync('unexpected','yes')")
  assert.match(r.invoke('fork', '--help').stdout, /fleet fork \[TASK\]/)
  assert.equal(r.invoke('fork', 'api', 'web').status, 2)
  assert.equal(r.invoke('-V').stdout, r.invoke('--version').stdout)
  assert.match(r.invoke('pr', 'checks', '--help').stdout, /fleet pr checks/)
  for (const args of [
    ['status api'],
    ['修复登录'],
    ['run', 'Goal', '--run', 'a', '-f', 'b'],
    ['status', '--message', 'x'],
    ['pr', 'checks', '--draft'],
    ['run', 'Goal', '--session', 's'],
    ...'usage watch checks fix gate-create gate-resolve version'.split(' ').map((x) => [x]),
  ])
    assert.equal(r.invoke(...args).status, 2, args.join(' '))
  assert.equal(fs.existsSync(r.cwd + '/unexpected'), false)
  assert.deepEqual(r.call('list'), [])
})

test('native doctor does not require an ACP handshake', (t) => {
  const r = repo(t)
  r.stub('claude', 'process.exit(1)')
  const d = r.call('doctor', '--agent', 'claude')
  assert.deepEqual(Object.keys(d.tools), ['claude'])
  assert.equal(d.acp, undefined)
})

test('doctor says which real CLI an adapter was checked on, and asks only a CLI known to answer for its version', (t) => {
  const r = repo(t),
    asked = path.join(r.tmp, 'asked')
  const record = `require('fs').appendFileSync(${JSON.stringify(asked)},process.argv.slice(2).join(' ')+'\\n');`
  r.stub('codex', record + "if(process.argv[2]==='--version')console.log('codex-cli 9.9.9');else process.exit(1)")
  r.stub(
    'claude',
    record +
      "if(process.argv[2]==='--version')console.log(adapterVersion+' (Claude Code)');else process.exit(1)".replace(
        'adapterVersion',
        JSON.stringify(adapters.claude.checked!.version),
      ),
  )
  r.stub('kimi', record + 'process.exit(1)')
  const rows = Object.fromEntries(
    r
      .call('doctor')
      .agents.map((a: { tool: string; version?: string; support?: string }) => [a.tool, [a.version, a.support]]),
  )
  // A CLI other than the one checked is worth a small task first. So is an adapter no real CLI has exercised.
  assert.deepEqual(rows.codex, [
    '9.9.9',
    'Preview · protocol checked on ' + adapters.codex.checked!.version + ' · try a small task first',
  ])
  assert.deepEqual(rows.claude, [
    adapters.claude.checked!.version,
    'Preview · protocol checked on ' + adapters.claude.checked!.version,
  ])
  assert.deepEqual(rows.kimi, [undefined, 'Experimental · stand-in tests only · try a small task first'])
  assert.equal(support({ version: '1.2.3', level: 'session' }, '1.2.3'), 'Supported · session checked on 1.2.3')
  // Nothing was sent to a CLI whose version flag is unverified. An unknown flag could be taken for a prompt.
  const sent = fs.readFileSync(asked, 'utf8').split('\n').filter(Boolean)
  assert.deepEqual(sent.filter((line) => line === '--version').length, 2)
  assert.match(
    r.invoke('doctor').stdout,
    /codex +9\.9\.9 · .*Preview · protocol checked on [\d.]+ · try a small task first\n[\s\S]*kimi +.*Experimental · stand-in tests only[\s\S]*Supported = a real session recalled/,
  )
})

test('the guide puts as many agents in each support tier as the adapters record', () => {
  const guide = fs.readFileSync(new URL('../docs/guide.md', import.meta.url), 'utf8')
  const listed = Object.fromEntries(
    [...guide.matchAll(/^\| \*\*(\w+)\*\* \|[^|]+\| ([^|]+) \|$/gm)].map(([, name, agents]) => [
      name,
      agents === 'None yet' ? 0 : agents.split(', ').length,
    ]),
  )
  const recorded = { Supported: 0, Preview: 0, Experimental: 0 }
  for (const agent of capabilities({})) recorded[agent.tier]++
  assert.deepEqual(listed, recorded)
})

test('status accounts for occupied slots even without dependencies', (t) => {
  const r = repo(t)
  r.init({ tasks: [task(), task('db')], limit: 1 })
  r.call('claim', 'api')
  const ready = r.call('status', '--ready'),
    blocked = r.call('status', '--blocked')
  assert.deepEqual(
    ready.tasks.map((x: { task: string }) => x.task),
    ['api'],
  )
  assert.deepEqual(blocked.progress.blocked, ['db'])
  assert.equal(blocked.tasks[0].task, 'db')
  assert.equal(blocked.tasks[0].state, 'blocked')
  r.fail('claim', 'db')
})

test('global selectors apply only to commands with a run context', (t) => {
  const r = repo(t)
  for (const command of ['list', 'doctor', 'discover', 'verify', 'update']) {
    assert.doesNotMatch(help(command), /--run /)
    assert.match(r.fail(command, '-f', 'unknown').message, /Unsupported --run/)
  }
  assert.equal(r.invoke('update', '--repo', '.').status, 2)
})

test('installed vendor diversity requires an explanation without granting access', (t) => {
  const r = repo(t)
  r.stub('codex', 'process.exit(1)')
  r.stub('claude', 'process.exit(1)')
  assert.throws(() => r.init(), /singleVendorReason/)
  r.init({ singleVendorReason: 'Only local host authorized' })
  assert.equal(r.call('status').progress.singleVendorReason, 'Only local host authorized')
})

test('live smoke is opt-in, checks identity and recall in a per-turn and a live session, and names the version to record', async (t) => {
  const r = repo(t)
  const smoke = new URL('../scripts/smoke.ts', import.meta.url)
  const call = (...args: string[]) =>
    promisify(execFile)(process.execPath, [fileURLToPath(smoke), '--agent', 'codex', ...args], {
      cwd: r.cwd,
      env: r.env,
    })
  const log = r.tmp + '/nonce'
  // A stand-in that recalls what it was told. A resumed turn must name the session and must not be handed the answer.
  const fake = (live: string) => String.raw`
    const fs=require('fs'), file=${JSON.stringify(log)}, send=m=>process.stdout.write(JSON.stringify(m)+'\n')
    const recall=prompt=>{
      const told=/identifier and reply with it only: (\S+)/.exec(prompt)?.[1]
      if(told) fs.writeFileSync(file,told)
      return fs.readFileSync(file,'utf8')
    }
    if(process.argv[2]==='--version') return console.log('codex-cli 7.8.9')
    if(process.argv[2]!=='app-server') {
      const resumed=process.argv.includes('resume'), prompt=process.argv.at(-1)
      if(resumed && (!process.argv.includes(${JSON.stringify(sid)}) || prompt.includes(fs.readFileSync(file,'utf8')))) process.exit(2)
      send({type:'thread.started',thread_id:${JSON.stringify(sid)}})
      send({type:'item.completed',item:{type:'agent_message',text:recall(prompt)}})
      return send({type:'turn.completed',usage:{input_tokens:1,output_tokens:1}})
    }
    let turn=0
    require('readline').createInterface({input:process.stdin}).on('line',line=>{
      const msg=JSON.parse(line)
      if(msg.method==='initialize') return send({id:msg.id,result:{}})
      if(msg.method==='thread/start') return send({id:msg.id,result:{thread:{id:${JSON.stringify(sid)}}}})
      if(msg.method!=='turn/start') return
      const id='t'+(++turn), text=recall(msg.params.input[0].text)
      send({id:msg.id,result:{turn:{id}}})
      send({method:'item/agentMessage/delta',params:{turnId:id,delta:${live}}})
      send({method:'turn/completed',params:{turn:{id,status:'completed'}}})
    })`
  r.stub('codex', fake('text'))
  await assert.rejects(call(), /Explicit --live/)
  assert.equal(fs.existsSync(log), false)
  assert.deepEqual((await call('--live')).stdout.trim().split('\n'), [
    'codex 7.8.9 · per-turn session and live session recalled an earlier turn',
    "Record it in src/agents/codex.ts as checked:{version:'7.8.9',level:'session'}",
  ])
  r.stub('codex', fake("turn>1?'forgotten':text"))
  await assert.rejects(call('--live'), /Live session recall failed/)
  r.stub('codex', begin + end)
  await assert.rejects(call('--live'), /Initial session/)
})

test('text flags read a file and refuse a second source, an empty file or a missing one', (t) => {
  const r = repo(t)
  r.init()
  r.call('claim', 'api')
  const put = (text: string, name: string) => {
    const p = path.join(r.tmp, name)
    fs.writeFileSync(p, text)
    return p
  }
  const body = 'Use "quoted" $HOME `pwd` and it\'s literal; then report'
  const sent = r.call('send', 'api', '--message-file', put(body + '\n', 'message.txt'))
  assert.equal(r.call('history').mail.find((m: { id: string }) => m.id === sent.id).body, body)
  assert.match(
    r.fail('send', 'api', '--message', 'a', '--message-file', put('b', 'other.txt')).message,
    /--message or --message-file/,
  )
  assert.match(r.fail('send', 'api', '--message-file', put(' \n', 'blank.txt')).message, /Empty/)
  assert.match(r.fail('send', 'api', '--message-file', put('one\ntwo\n', 'lines.txt')).message, /one line/)
  assert.match(r.fail('send', 'api', '--message-file', r.tmp + '/missing').message, /Cannot read/)
  assert.match(r.fail('status', '--message-file', put('x', 'x.txt')).message, /Unsupported/)
  assert.match(r.invoke('send', '--help').stdout, /--message-file PATH/)
})

test('status asks Git a fixed number of questions however many tasks depend on each other', async (t) => {
  const r = repo(t)
  const done = Array.from({ length: 8 }, (_, i) => 'd' + i)
  r.init({
    limit: 30,
    tasks: [
      ...done.map((id) => task(id)),
      ...Array.from({ length: 12 }, (_, i) => ({ ...task('p' + i), after: done })),
    ],
  })
  // Measure the Runtime projection against real ancestry, without running eight worker lifecycles.
  const state = r.history()
  for (const item of state.tasks) {
    if (!done.includes(item.id)) continue
    fs.writeFileSync(path.join(r.cwd, item.id), 'done')
    item.commit = r.commit(r.cwd)
    item.state = 'done'
  }
  r.replaceState(state)
  const real = r.git(r.cwd, '--exec-path') + '/git',
    count = path.join(r.tmp, 'git-calls')
  fs.writeFileSync(path.join(r.bin, 'git'), '#!/bin/sh\necho x >> "' + count + '"\nexec "' + real + '" "$@"\n', {
    mode: 0o755,
  })
  // The detached Runtime does not inherit a CLI client's PATH.
  const original = process.env.PATH
  process.env.PATH = r.env.PATH
  t.after(() => {
    process.env.PATH = original
  })
  const { next: view } = await pollView(path.join(r.cwd, '.git/fleet-node/demo'))
  const calls = fs.readFileSync(count, 'utf8').length / 2
  assert.equal(view.progress.ready.length, 12)
  assert.deepEqual(view.progress.integrate, [])
  // Per task and per edge this was 8 + 2 x 12 x 8 questions.
  assert.ok(calls > 0 && calls <= 12, calls + ' git calls')
})

test('old Git limits integration but allows chat', (t) => {
  const r = repo(t)
  fs.writeFileSync(
    path.join(r.bin, 'git'),
    '#!/bin/sh\nfor a in "$@"; do if [ "$a" = "--version" ]; then echo "git version 2.31.1"; exit 0; fi; done\nexec /usr/bin/git "$@"\n',
    { mode: 0o755 },
  )
  r.stub('claude', '')
  const old = r.invoke('doctor', '--json')
  assert.equal(old.status, 1)
  assert.equal(JSON.parse(old.stdout).git, 'Git 2.38 or newer required. Found 2.31')
  assert.match(r.invoke('doctor').stdout, /Git      Git 2\.38 or newer required/)
  assert.match(r.invoke('init', r.file({ name: 'demo' })).stderr, /Git 2\.38 or newer required/)
  // Asked for its version, the stand-in says nothing. Whatever it printed could hold one, such as Node's own path.
  r.stub(
    'claude',
    `if (process.argv.includes('--version')) return
    console.log(JSON.stringify({type:'result',session_id:process.argv[process.argv.indexOf('--session-id')+1],is_error:false,result:'Hello'}))`,
  )
  assert.equal(r.call('run', 'Plan it', '--agent', 'claude').answer, 'Hello')
  fs.unlinkSync(path.join(r.bin, 'git'))
  const ok = r.invoke('doctor')
  assert.equal(ok.status, 0)
  assert.match(ok.stdout, /Environment\n  ✓ Git      ok\n/)
  assert.match(ok.stdout, /Agents \(1\)\n  claude     Unknown · Preview · protocol checked on [\d.]+\n/)
  assert.match(ok.stdout, /Quota is not checked/)
  assert.match(ok.stdout, /✓ PTY +ok|! PTY +Embedded terminal unavailable/)
  assert.doesNotMatch(ok.stdout, / \[\d+m/)
  assert.equal(r.call('doctor').git, 'ok')
})

test('status does not treat base as integrated after the integration branch is reset away from base', (t) => {
  const r = repo(t)
  r.init({ tasks: [{ ...task('check'), type: 'verify', paths: [] }] })
  const { brief } = r.call('claim', 'check')
  r.call('bind', 'check', '--brief', brief.id, '--session', 'host-check')
  r.call('finish', 'check', '--session', 'host-check')
  assert.deepEqual(r.call('status').progress.integrate, [])
  r.git(r.cwd, 'checkout', '--orphan', 'unrelated')
  fs.writeFileSync(path.join(r.cwd, 'README'), 'other\n')
  const orphan = r.commit(r.cwd)
  r.git(r.cwd, 'branch', '-f', 'integration', orphan)
  assert.deepEqual(r.call('status').progress.integrate, ['check'])
})
