import { runDirectory } from '../src/store/db/runs/run-store.ts'
import { DashboardState } from '../src/tui/dashboard/state.ts'
import { pendingWork } from '../src/tui/dashboard/work.ts'
import { conversationScreen } from '../src/tui/dashboard/conversations.ts'
import { type LiveStreamState, restingStream } from '../src/runtime/agent-session/live-stream.ts'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { endpoint } from '../src/runtime/rpc/endpoint.ts'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { codexPolicy, testFolder, until, cli, openScreen, typesKeys } from './helpers.ts'
import { route } from '../src/agents/agents.ts'
import { conversationBinding, conversationHost, TurnStopped } from '../src/runtime/conversations/conversation.ts'
import { tick, launchWork } from '../src/runtime/automations/automation.ts'
import { callRuntime } from '../src/runtime/rpc/client.ts'
import { conversationClient } from '../src/runtime/rpc/conversation.ts'
import { sessionChannel } from '../src/runtime/rpc/session.ts'
import { conversations } from '../src/store/db/conversations.ts'
import { query, transaction } from '../src/store/db/orchestration-connection.ts'
import { acquire } from '../src/store/lock.ts'
import { workspace } from '../src/store/workspace.ts'

// A chat agent that starts each reply at once. The test says when turn n ends: a file named finish+n completes
// it, and finish+n+'x' takes the agent down in the middle of it. A 'deaf' one ignores a request to interrupt
// its turn, and a 'slow' one opens no session until finish+'start' exists.
const agentStub = (turns: string, finish: string, fate?: 'lost' | 'lingers' | 'deaf' | 'slow' | 'linked') => String.raw`
  const fs=require('fs'), rl=require('readline')
  const leader=${fate === 'linked'}&&process.env.FLEET_ROLE==='leader'&&process.env.FLEET_RUN
  if(process.argv[2]!=='app-server'||(!leader&&(process.env.FLEET_ROLE!==':chat'||process.env.FLEET_RUN))) process.exit(9)
  const send=m=>process.stdout.write(JSON.stringify(m)+'\n')
  let n=0, running
  // Something an agent starts can outlive it and keep its output open.
  if(${fate === 'lingers'}) require('child_process').spawn('sleep',['20'],{detached:true,stdio:['ignore','inherit','ignore']}).unref()
  setTimeout(()=>process.exit(8),30000) // A failed test leaves nothing behind.
  rl.createInterface({input:process.stdin}).on('close',()=>process.exit(0)).on('line',line=>{
    const msg=JSON.parse(line)
    if(msg.method==='initialize') return send({id:msg.id,result:{}})
    // Every conversation has a session of its own.
    if(msg.method==='thread/start'||msg.method==='thread/resume'){
      const thread=msg.method==='thread/start'?require('crypto').randomUUID():msg.params.threadId
      const open=()=>send({id:msg.id,result:{${codexPolicy()},thread:{id:thread}}})
      if(!${fate === 'slow'}) return open()
      fs.writeFileSync(${JSON.stringify(finish)}+'opening','')
      const wait=setInterval(()=>fs.existsSync(${JSON.stringify(finish)}+'start')&&(clearInterval(wait),open()),25)
      return
    }
    if(msg.method==='turn/interrupt'&&running) fs.writeFileSync(${JSON.stringify(finish)}+'interrupted','')
    if(msg.method==='turn/interrupt'&&running&&!${fate === 'deaf'}){
      clearInterval(running.timer)
      send({method:'turn/completed',params:{turn:{id:running.id,status:'interrupted'}}})
      running=undefined
    }
    if(msg.id==='permit' && msg.result) fs.appendFileSync(${JSON.stringify(finish)}+'answers', msg.result.decision+'\n')
    if(msg.method!=='turn/start') return
    const prompt=msg.params.input[0].text
    if(msg.params.input.length>1)fs.writeFileSync(${JSON.stringify(finish)}+'images',JSON.stringify(msg.params.input.slice(1)))
    fs.appendFileSync(${JSON.stringify(turns)},JSON.stringify({host:process.ppid,pid:process.pid,prompt,compileCache:process.env.NODE_COMPILE_CACHE})+'\n')
    if(${fate === 'lost'}) process.exit(1)
    const id='turn-'+(++n), item={type:'agentMessage',phase:'final_answer',id:'reply'}
    send({id:msg.id,result:{turn:{id,status:'inProgress'}}})
    if(prompt.startsWith('Run ')) send({method:'item/started',params:{turnId:id,item:{type:'commandExecution',id:'cmd',command:prompt.slice(4)}}})
    if(prompt==='Ask'||prompt==='Local only'){
      const additionalPermissions=prompt==='Local only'?{network:{enabled:true}}:undefined
      send({id:'permit',method:'item/commandExecution/requestApproval',params:{turnId:id,command:'pwd',additionalPermissions}})
      const withdraw=setInterval(()=>{
        if(!fs.existsSync(${JSON.stringify(finish)}+'withdraw')) return
        clearInterval(withdraw)
        send({method:'serverRequest/resolved',params:{turnId:id,requestId:'permit'}})
      },25)
      withdraw.unref()
    }
    send({method:'item/started',params:{turnId:id,item}})
    send({method:'item/agentMessage/delta',params:{turnId:id,itemId:item.id,delta:'Re: '}})
    const timer=setInterval(()=>{
      if(fs.existsSync(${JSON.stringify(finish)}+n+'x')) process.exit(1)
      if(!fs.existsSync(${JSON.stringify(finish)}+n)) return
      clearInterval(timer)
      running=undefined
      send({method:'item/agentMessage/delta',params:{turnId:id,itemId:item.id,delta:prompt}})
      send({method:'item/completed',params:{turnId:id,item:{type:'agentMessage',text:'Re: '+prompt}}})
      send({method:'turn/completed',params:{turn:{id,status:'completed'}}})
    },25)
    running={id,timer}
  })`

// An agent that notes who tried it and dies before it says anything.
const brokenAgent = (turns: string) => String.raw`
  if(process.argv[2]==='app-server'){
    require('fs').appendFileSync(${JSON.stringify(turns)},JSON.stringify({host:process.ppid,prompt:''})+'\n')
    process.exit(7)
  }`

function alive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function setup(t: TestContext) {
  const r = testFolder(t)
  const previous = process.env.PATH
  process.env.PATH = r.env.PATH
  t.after(() => {
    process.env.PATH = previous
  })
  const turns = path.join(r.tmp, 'turns'),
    finish = path.join(r.tmp, 'finish')
  r.stub('codex', agentStub(turns, finish))
  const ws = workspace(r.cwd)
  const started = (): { host: number; pid: number; prompt: string; compileCache?: string }[] =>
    fs.existsSync(turns)
      ? fs
          .readFileSync(turns, 'utf8')
          .split('\n')
          .slice(0, -1) // The stub may still be appending the last record.
          .map((line) => JSON.parse(line))
      : []
  const prompts = () => started().map((turn) => turn.prompt)
  // A host that should leave does so at once. Waiting longer would pass on the stub's own time limit.
  const leaves = (turn: number, what: string) => until(() => !alive(started()[turn].host), what, Boolean, 8000)
  return {
    r,
    ws,
    turns,
    finish,
    started,
    prompts,
    leaves,
    client: conversationClient(ws),
    saved: conversations(ws, 'owner'),
    agent: route({ tool: 'codex' }),
  }
}

test('only TypeScript hosts use the Runtime compile cache and shutdown removes it', { timeout: 30000 }, async (t) => {
  for (const name of ['NODE_COMPILE_CACHE', 'NODE_DISABLE_COMPILE_CACHE']) {
    const saved = process.env[name]
    delete process.env[name]
    t.after(() => {
      if (saved === undefined) delete process.env[name]
      else process.env[name] = saved
    })
  }
  const { r, client, agent, finish, started, leaves, saved } = setup(t)
  const { socket, dir } = endpoint()
  const caches = () => fs.readdirSync(dir).filter((name) => name.startsWith('conversation-compile-'))
  const server = spawn(process.execPath, [fileURLToPath(new URL('../src/runtime/runtime.ts', import.meta.url))], {
    cwd: r.cwd,
    env: r.env,
    stdio: 'ignore',
  })
  t.after(() => {
    if (server.exitCode === null) server.kill()
  })
  await until(() => fs.existsSync(socket), 'the test Runtime')
  fs.writeFileSync(finish + '1', '')
  async function run(n: number) {
    const { conversation } = await client.send('Hello ' + n, { agent })
    await until(() => started().length === n, 'a fresh host')
    await leaves(n - 1, 'the host to exit')
    assert.equal(saved.history(conversation)?.at(-1)?.body, 'Re: Hello ' + n)
  }
  process.env.NODE_DISABLE_COMPILE_CACHE = '1'
  await run(1)
  assert.deepEqual(caches(), [])
  delete process.env.NODE_DISABLE_COMPILE_CACHE
  const custom = path.join(r.tmp, 'custom')
  process.env.NODE_COMPILE_CACHE = custom
  await run(2)
  assert.deepEqual(caches(), [])
  delete process.env.NODE_COMPILE_CACHE
  await run(3)
  const [name] = caches()
  const compileCache = path.join(dir, name)
  assert.ok(fs.readdirSync(compileCache).length)
  await run(4)
  assert.deepEqual(caches(), [name])
  assert.deepEqual(
    started().map((turn) => turn.compileCache),
    [undefined, custom, undefined, undefined],
  )
  const done = once(server, 'exit')
  server.kill('SIGTERM')
  assert.equal((await done)[0], 0)
  assert.equal(fs.existsSync(compileCache), false)
  assert.ok(fs.existsSync(custom))
})

test('a first message is answered without a Run, and leaving mid-reply ends only the view', {
  timeout: 60000,
}, async (t) => {
  const { r, client, saved, agent, finish, started, prompts, leaves } = setup(t)
  const receipt = await client.send('Hello', { agent }, 'first')
  assert.deepEqual(await client.send('Hello', { agent }, 'first'), receipt)
  const { conversation } = receipt
  // Nobody watches yet. The turn starts all the same.
  await until(() => prompts().length === 1, 'the first turn')

  // Someone who looks later sees the reply as far as it has come.
  const late = await client.watch(conversation, () => {})
  t.after(() => late.detach())
  await late.admitted
  await until(() => late.stream.text === 'Re: ', 'the reply so far')
  assert.equal(late.stream.streaming, true)
  const logs = path.join(r.tmp, '.coding-fleet', 'chat-logs')
  const [preview] = fs.readdirSync(logs)
  fs.unlinkSync(path.join(logs, preview))
  late.detach()
  // The host outlives its last viewer for as long as the reply takes.
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.ok(alive(started()[0].host))
  fs.writeFileSync(finish + '1', '')
  await until(() => saved.history(conversation)?.at(-1)?.from === 'agent', 'the first reply')
  assert.equal(saved.history(conversation)?.at(-1)?.body, 'Re: Hello')
  // With its work done and nobody watching, the host gives the session back.
  await leaves(0, 'the unwatched host to leave')
  assert.deepEqual(await client.send('Hello', { agent }, 'first'), receipt)
  assert.deepEqual(prompts(), ['Hello'])
  assert.equal(saved.history(conversation)?.length, 2)

  // A viewer from the start hears the turn begin, its text and its end, in that order.
  const heard: string[] = []
  const view = await client.watch(conversation, (stream, ended) => {
    heard.push(ended ? Object.keys(ended)[0] : (stream.streaming ? 'working:' : 'idle:') + stream.text)
  })
  t.after(() => view.detach())
  await view.admitted
  fs.rmSync(finish + '1')
  await client.send('Again', { conversation }, 'second')
  await until(() => view.stream.text === 'Re: ', 'the second reply to start')
  fs.writeFileSync(finish + '1', '')
  await until(() => heard.includes('settled'), 'the second reply')
  await until(() => heard.at(-1) === 'idle:', 'the host to rest')
  const second = heard.slice(heard.indexOf('working:'))
  assert.deepEqual(second, ['working:', 'working:Re: ', 'working:Re: Again', 'settled', 'idle:'])
  // A reply that has been saved is history. Nobody who looks now sees it as text in progress.
  const seen: string[] = []
  const after = await client.watch(conversation, (stream) =>
    seen.push((stream.streaming ? 'working:' : 'idle:') + stream.text),
  )
  await until(() => seen.length, 'the view after the reply')
  assert.equal(seen[0], 'idle:')
  after.detach()

  const { items, unread } = await client.history(conversation)
  assert.deepEqual(
    items.map((item) => [item.from, item.body]),
    [
      ['user', 'Hello'],
      ['agent', 'Re: Hello'],
      ['user', 'Again'],
      ['agent', 'Re: Again'],
    ],
  )
  assert.equal(unread, items[1].id)
  await client.markRead(conversation, items[3].id)
  assert.equal((await client.history(conversation)).unread, undefined)
  assert.deepEqual(prompts(), ['Hello', 'Again'])
  // A watched host keeps its session between turns, and leaves with its last viewer.
  assert.notEqual(started()[1].host, started()[0].host)
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.ok(alive(started()[1].host))
  view.detach()
  await leaves(1, 'the idle host to leave')
  assert.equal(
    query((db) => db.prepare('SELECT count(*) AS n FROM runs').get()?.n),
    0,
  )
})

test('an unconfirmed reply is reported and held, and what waits behind it starts when the owner lets it', {
  timeout: 60000,
}, async (t) => {
  const { r, client, agent, turns, finish, prompts, saved } = setup(t)
  r.stub('codex', agentStub(turns, finish, 'lost'))
  const { conversation } = await client.send('Lost', { agent }, 'lost')
  const failures: string[] = []
  let rests = 0
  const view = await client.watch(conversation, (stream, ended) => {
    if (ended && 'failed' in ended) failures.push(ended.failed)
    else if (!stream.streaming) rests++
  })
  t.after(() => view.detach())
  await until(() => failures.length, 'the failure')
  assert.match(failures[0], /unconfirmed|closed|exited/i)
  const { held } = await client.list()
  assert.deepEqual(
    held.map((turn) => [turn.conversation, turn.phase]),
    [[conversation, 'uncertain']],
  )
  // The next message waits behind the held turn. Watching again does not resend anything.
  r.stub('codex', agentStub(turns, finish))
  await client.send('Next', { conversation }, 'next')
  const before = rests
  const again = await client.watch(conversation, () => {})
  t.after(() => again.detach())
  await until(() => rests > before, 'the host to look again')
  assert.deepEqual(prompts(), ['Lost'])
  // Abandoning the held turn is all it takes: the message that waited is not sent a second time.
  await client.abandon(conversation, held[0].attempt)
  assert.deepEqual((await client.list()).held, [])
  await until(() => prompts().length === 2, 'the next turn')

  // A paused conversation takes nothing new and starts nothing, until the owner resumes it.
  await client.send('More', { conversation }, 'more')
  transaction((db) => db.exec('UPDATE conversations SET paused=1'))
  const answered = rests
  fs.writeFileSync(finish + '1', '')
  await until(() => saved.history(conversation)?.at(-1)?.body === 'Re: Next', 'the next reply')
  await until(() => rests > answered, 'the host to rest')
  await assert.rejects(client.send('Extra', { conversation }, 'extra'), /paused/)
  assert.deepEqual(prompts(), ['Lost', 'Next'])
  await client.resume(conversation)
  // Resuming starts it. An idle host would only find it at its next look, which is later than this wait.
  await until(() => prompts().length === 3, 'the turn that waited for the resume', Boolean, 5000)
  assert.deepEqual(prompts(), ['Lost', 'Next', 'More'])
  assert.equal(failures.length, 1)
})

test('with nobody watching, a failed host leaves and abandoning its turn starts what waited', {
  timeout: 60000,
}, async (t) => {
  const { client, agent, finish, prompts, saved, leaves } = setup(t)
  const { conversation } = await client.send('First', { agent }, 'first')
  await until(() => prompts().length === 1, 'the first turn')
  // More input arrives during the turn that is about to fail.
  await client.send('Second', { conversation }, 'second')
  fs.writeFileSync(finish + '1x', '')
  const [held] = await until(
    () => saved.held(),
    'the held turn',
    (turns) => turns.length,
  )
  assert.equal(held.phase, 'uncertain')
  await leaves(0, 'the failed host to leave')
  assert.deepEqual(prompts(), ['First'])

  fs.rmSync(finish + '1x')
  await client.abandon(conversation, held.attempt)
  await until(() => prompts().length === 2, 'the turn that waited')
  fs.writeFileSync(finish + '1', '')
  await until(() => saved.history(conversation)?.at(-1)?.body === 'Re: Second', 'its reply')
  await leaves(1, 'the second host to leave')
  assert.deepEqual(prompts(), ['First', 'Second'])
})

test('an agent that cannot start leaves the message waiting, and looking at the conversation starts it', {
  timeout: 60000,
}, async (t) => {
  const { r, client, agent, turns, finish, started, prompts, saved, leaves } = setup(t)
  r.stub('codex', brokenAgent(turns))
  const { conversation } = await client.send('Hello', { agent }, 'first')
  await until(() => started().length, 'the agent to be tried')
  // Nothing reached the agent, so nothing is held. The host does not wait around for a repair.
  await leaves(0, 'the host to leave')
  assert.deepEqual(saved.held(), [])
  assert.equal(saved.history(conversation)?.length, 1)

  r.stub('codex', agentStub(turns, finish))
  fs.writeFileSync(finish + '1', '')
  const view = await client.watch(conversation, () => {})
  t.after(() => view.detach())
  await until(() => saved.history(conversation)?.at(-1)?.body === 'Re: Hello', 'the reply', Boolean, 8000)
  assert.deepEqual(prompts().filter(Boolean), ['Hello'])
})

test('a viewer sees what the turn is doing and since when, and nothing of it once it is over', {
  timeout: 60000,
}, async (t) => {
  const { client, agent, finish, saved } = setup(t)
  const before = Date.now()
  const { conversation } = await client.send('Run ls -la', { agent }, 'first')
  const phases: string[] = []
  let atSettlement: LiveStreamState | undefined
  const view = await client.watch(conversation, (stream, ended) => {
    if (ended && 'settled' in ended) atSettlement = { progress: '', ...stream }
    if (stream.phase !== phases.at(-1)) phases.push(stream.phase)
  })
  t.after(() => view.detach())
  await until(() => view.stream.text === 'Re: ', 'the reply to start')
  assert.deepEqual(view.stream.tools, ['$ ls -la'])
  assert.equal(view.stream.phase, 'streaming')
  assert.ok(view.stream.startedAt >= before && view.stream.startedAt <= Date.now())
  // Someone who looks later sees the same turn, not one that starts when they arrive.
  const late = await client.watch(conversation, () => {})
  t.after(() => late.detach())
  await until(() => late.stream.streaming, 'the late view')
  assert.deepEqual(late.stream, view.stream)

  fs.writeFileSync(finish + '1', '')
  await until(() => saved.history(conversation)?.at(-1)?.from === 'agent', 'the reply')
  await until(() => !view.stream.streaming && !late.stream.streaming, 'both views to finish the turn')
  const resting = { streaming: false, phase: '', progress: '', startedAt: 0, text: '', tools: [] }
  // The final reply can render before the host reports the queue idle. No loader may remain in that frame.
  assert.deepEqual(atSettlement, resting)
  assert.deepEqual({ progress: '', ...view.stream }, resting)
  assert.deepEqual({ progress: '', ...late.stream }, resting)
  assert.deepEqual(phases.filter(Boolean).slice(-2), ['running tool', 'streaming'])
})

test('stopping a reply ends its turn without one, and what waits behind it starts', {
  timeout: 60000,
}, async (t) => {
  const { client, agent, finish, prompts, saved, leaves, started } = setup(t)
  const told = (conversation: string) => saved.history(conversation)?.map((item) => [item.from, item.body, item.phase])
  const { conversation } = await client.send('First', { agent }, 'first')
  const heard: string[] = []
  const view = await client.watch(conversation, (stream, ended) => {
    heard.push(ended ? Object.keys(ended)[0] : (stream.streaming ? 'working:' : 'idle:') + stream.text)
  })
  t.after(() => view.detach())
  await until(() => view.stream.text === 'Re: ', 'the reply to start')
  await client.send('Second', { conversation }, 'second')
  const first = view.stream.turnId
  assert.ok(first)
  assert.equal(await client.stop(conversation, first), true)
  await until(() => prompts().length === 2, 'the turn that waited', Boolean, 8000)
  // The stopped turn is over for good: nothing is held for the owner to decide, and its text is gone from the view.
  assert.deepEqual(saved.held(), [])
  assert.deepEqual(told(conversation)?.[0], ['user', 'First', 'abandoned'])
  const stopped = heard.indexOf('stopped')
  assert.deepEqual(heard.slice(stopped - 1, stopped + 2), ['working:Re: ', 'stopped', 'working:'])
  assert.notEqual(started()[0].pid, started()[1].pid)
  await until(() => !!view.stream.turnId && view.stream.turnId !== first, 'a distinct turn')
  assert.equal(await client.stop(conversation, first), false)
  fs.writeFileSync(finish + '1', '')
  await until(() => heard.at(-1) === 'idle:' && heard.includes('settled'), 'the second reply')
  assert.deepEqual(told(conversation), [
    ['user', 'First', 'abandoned'],
    ['user', 'Second', 'settled'],
    ['agent', 'Re: Second', undefined],
  ])
  assert.equal(heard.includes('failed'), false)

  // With no reply in progress there is nothing to stop, and asking starts nothing.
  assert.equal(await client.stop(conversation, first), false)
  await assert.rejects(conversationClient(workspace(os.tmpdir())).stop(conversation, first), /Unknown conversation/)
  assert.deepEqual(prompts(), ['First', 'Second'])
  view.detach()
  await leaves(1, 'the host to leave')
})

test('a stop holds against an agent that ignores it, and before anything was sent the agent never sees the input', {
  timeout: 60000,
}, async (t) => {
  const { r, ws, client, agent, turns, finish, prompts, saved, leaves } = setup(t)
  const phase = (conversation: string, at: number) => saved.history(conversation)?.[at]?.phase
  r.stub('codex', agentStub(turns, finish, 'deaf'))
  const { conversation } = await client.send('First', { agent }, 'first')
  await until(() => prompts().length === 1, 'the first turn')
  await client.send('Second', { conversation }, 'second')
  // Nobody has to be watching to stop a reply. The session is closed under an agent that does not answer,
  // and the message that waited starts in a new one.
  assert.equal(
    await client.stop(conversation, conversations(ws, 'owner', conversationBinding(agent)).work()[0].attempt!),
    true,
  )
  await until(() => prompts().length === 2, 'the turn that waited', Boolean, 12000)
  assert.equal(phase(conversation, 0), 'abandoned')
  assert.deepEqual(saved.held(), [])
  fs.writeFileSync(finish + '1', '')
  await until(() => saved.history(conversation)?.at(-1)?.body === 'Re: Second', 'the second reply')

  // Replace the CLI only after the host has retired its reusable process.
  await leaves(1, 'the previous host to leave')
  r.stub('codex', agentStub(turns, finish, 'slow'))
  fs.rmSync(finish + '1')
  await client.send('Third', { conversation }, 'third')
  const view = await client.watch(conversation, () => {})
  t.after(() => view.detach())
  await until(() => view.stream.turnId && fs.existsSync(finish + 'opening'), 'the CLI to begin opening a session')
  assert.equal(await client.stop(conversation, view.stream.turnId!), true)
  await until(() => phase(conversation, 3) === 'abandoned', 'the unsent turn to end', Boolean, 12000)
  fs.writeFileSync(finish + 'start', '')
  await client.send('Fourth', { conversation }, 'fourth')
  fs.writeFileSync(finish + '1', '')
  await until(() => saved.history(conversation)?.at(-1)?.body === 'Re: Fourth', 'the fourth reply')
  assert.deepEqual(prompts(), ['First', 'Second', 'Fourth'])
})

test('a host that dies during a reply is replaced, and its turn is held instead of sent again', {
  timeout: 60000,
}, async (t) => {
  const { client, agent, finish, started, prompts, saved } = setup(t)
  const first = await client.send('First', { agent }, 'first')
  const { conversation } = first
  const heard: string[] = []
  const view = await client.watch(conversation, (stream, ended) => {
    const failed = ended && 'failed' in ended ? 'failed:' + ended.failed : ended && Object.keys(ended)[0]
    heard.push(failed ?? (stream.streaming ? 'working:' : 'idle:') + stream.text)
  })
  t.after(() => view.detach())
  let over = false
  view.gone.then(
    () => (over = true),
    () => (over = true),
  )
  await until(() => view.stream.text === 'Re: ', 'the reply to start')
  const queued = await client.send('Second', { conversation }, 'second')
  process.kill(started()[0].host, 'SIGKILL')
  await until(() => heard.some((event) => /^failed:.*host stopped/.test(event)), 'word of the failure')
  const [held] = await until(
    () => saved.held(),
    'the held turn',
    (turns) => turns.length,
  )
  assert.equal(held.phase, 'uncertain')
  // The viewer stays, on the host that took over. Nothing of the lost reply is left on screen.
  await until(() => heard.at(-1) === 'idle:', 'the new host to rest')
  assert.equal(over, false)
  assert.deepEqual(prompts(), ['First'])
  assert.deepEqual(await client.send('First', { agent }, 'first'), first)
  assert.deepEqual(await client.send('Second', { conversation }, 'second'), queued)
  await client.abandon(conversation, held.attempt)
  fs.writeFileSync(finish + '1', '')
  await until(() => heard.includes('settled'), 'the second reply')
  assert.equal(saved.history(conversation)?.at(-1)?.body, 'Re: Second')
  assert.deepEqual(prompts(), ['First', 'Second'])
  assert.equal(started()[1].compileCache, process.env.NODE_COMPILE_CACHE)
  assert.equal(saved.history(conversation)?.at(-1)?.replyTo, queued.input)
  assert.notEqual(started()[1].host, started()[0].host)
})

test('every wake is answered, however closely they arrive, so an idle host can always be let go', {
  timeout: 60000,
}, async (t) => {
  const { client, agent, finish, started, saved, leaves } = setup(t)
  for (let turn = 1; turn <= 20; turn++) fs.writeFileSync(finish + turn, '')
  const { conversation } = await client.send('Hello', { agent }, 'first')
  const view = await client.watch(conversation, () => {})
  t.after(() => view.detach())
  await until(() => saved.history(conversation)?.at(-1)?.from === 'agent', 'the reply')
  const [{ host }] = started()
  // Held still, the host finds both wakes waiting when it reads again.
  process.kill(host, 'SIGSTOP')
  t.after(() => alive(host) && process.kill(host, 'SIGCONT'))
  await Promise.all([client.resume(conversation), client.resume(conversation)])
  process.kill(host, 'SIGCONT')
  view.detach()
  await leaves(0, 'the host to leave after two wakes at once')

  // A message that crosses the host on its way out is answered by the next one.
  for (let round = 1; round <= 10; round++) {
    await client.send('Round ' + round, { conversation }, 'round ' + round)
    await until(
      () => saved.history(conversation)?.at(-1)?.body === 'Re: Round ' + round,
      'reply ' + round,
      Boolean,
      15000,
    )
  }
  await until(() => started().every((turn) => !alive(turn.host)), 'every host to leave', Boolean, 8000)
})

test('a host outlives the Runtime for as long as its work takes, and not by what its agent left running', {
  timeout: 60000,
}, async (t) => {
  const { r, client, agent, turns, finish, started, prompts, saved, leaves } = setup(t)
  r.stub('codex', agentStub(turns, finish, 'lingers'))
  const { conversation } = await client.send('First', { agent }, 'first')
  await until(() => prompts().length === 1, 'the first turn')
  await client.send('Second', { conversation }, 'second')
  const [{ host }] = started()
  const runtime = Number(execFileSync('ps', ['-o', 'ppid=', '-p', String(host)], { encoding: 'utf8' }))
  process.kill(runtime, 'SIGKILL')
  await until(() => !alive(runtime), 'the Runtime to die')
  // Nobody is left to ask. The host still answers everything its owner queued, then goes.
  fs.writeFileSync(finish + '1', '')
  fs.writeFileSync(finish + '2', '')
  await until(() => saved.history(conversation)?.at(-1)?.body === 'Re: Second', 'the queued reply')
  assert.deepEqual(prompts(), ['First', 'Second'])
  await leaves(0, 'the host to leave although the agent left something running')
})

test('a conversation is answered where its agent keeps sessions, and says so from anywhere else', {
  timeout: 60000,
}, async (t) => {
  const { r, client, agent, finish, prompts, saved, leaves } = setup(t)
  // The Runtime is up before the caller's environment says where the agent keeps its sessions.
  assert.deepEqual((await client.list()).conversations, [])
  process.env.CODEX_HOME = path.join(r.tmp, 'codex home')
  t.after(() => {
    delete process.env.CODEX_HOME
  })
  fs.mkdirSync(process.env.CODEX_HOME)
  fs.writeFileSync(finish + '1', '')
  const { conversation } = await client.send('Hello', { agent }, 'first')
  await until(() => saved.history(conversation)?.at(-1)?.body === 'Re: Hello', 'the reply')
  await leaves(0, 'the host to leave')
  await client.send('Again', { conversation }, 'second')
  await until(() => saved.history(conversation)?.at(-1)?.body === 'Re: Again', 'the second reply')
  await leaves(1, 'the second host to leave')

  delete process.env.CODEX_HOME
  // From anywhere else nothing is saved or started, and the caller hears why.
  await assert.rejects(client.send('Else', { conversation }, 'else'), /different agent storage/)
  await assert.rejects((await client.watch(conversation, () => {})).gone, /different agent storage/)
  await assert.rejects(client.resume(conversation), /different agent storage/)
  assert.equal(saved.history(conversation)?.length, 4)
  // That leaves the conversation as it was for its own environment.
  process.env.CODEX_HOME = path.join(r.tmp, 'codex home')
  await client.send('Back', { conversation }, 'back')
  await until(() => saved.history(conversation)?.at(-1)?.body === 'Re: Back', 'the reply back home')
  await leaves(2, 'the third host to leave')
  assert.deepEqual(prompts(), ['Hello', 'Again', 'Back'])
})

test('only a person at this workspace reaches a conversation', { timeout: 60000 }, async (t) => {
  const { r, ws, client, agent, finish, saved, leaves } = setup(t)
  // Every reply here ends as soon as it starts.
  fs.writeFileSync(finish + '1', '')
  const { conversation } = await client.send('Private', { agent }, 'private')
  await until(() => saved.history(conversation)?.at(-1)?.from === 'agent', 'the reply')
  await leaves(0, 'the host to leave')
  const elsewhere = path.join(r.tmp, 'elsewhere')
  fs.mkdirSync(elsewhere)
  const other = conversationClient(workspace(elsewhere))
  assert.deepEqual((await other.list()).conversations, [])
  await assert.rejects(other.history(conversation), /Unknown conversation/)
  await assert.rejects(other.send('Hi', { conversation }, 'intruder'), /Unknown conversation/)
  await assert.rejects(
    other.watch(conversation, () => {}),
    /Unknown conversation/,
  )
  await assert.rejects(client.send('Hi', { agent: { tool: 'nobody' } as never }, 'nobody'), /Unknown agent/)

  // Another owner's conversation in the same workspace stays theirs. The newest of one's own comes first.
  conversations(ws, 'guest', conversationBinding(agent)).send({ request: 'guest', body: 'Guest' })
  const newer = await client.send('Newer', { agent }, 'newer')
  const listed = await client.list()
  assert.deepEqual(
    listed.conversations.map((item) => [item.conversation, item.opening, item.paused]),
    [
      [newer.conversation, 'Newer', false],
      [conversation, 'Private', false],
    ],
  )
  await until(() => saved.history(newer.conversation)?.at(-1)?.from === 'agent', 'the newer reply')
  await leaves(1, 'the newer host to leave')

  // An agent's turn is not a person, whichever of its marks it carries.
  for (const mark of ['FLEET_ROLE', 'FLEET_TURN']) {
    process.env[mark] = mark === 'FLEET_ROLE' ? ':chat' : 'turn'
    t.after(() => {
      delete process.env[mark]
    })
    const agentSide = conversationClient(workspace(r.cwd))
    await assert.rejects(agentSide.answer(conversation, 'attempt', 'request', 0), /Only a user/)
    await assert.rejects(agentSide.scheduleAutomation(conversation, 'rule', { minutes: 1 }), /Only a user/)
    await assert.rejects(agentSide.runAutomation(conversation, 'rule'), /Only a user/)
    await assert.rejects(agentSide.list(), /Only a user/)
    await assert.rejects(agentSide.send('Hi', { conversation }, 'agent'), /Only a user/)
    await assert.rejects(
      agentSide.watch(conversation, () => {}),
      /Only a user/,
    )
    // The stream itself refuses a turn too, whatever its client checked first.
    const marked = mark === 'FLEET_ROLE' ? { role: ':chat' } : { turn: 'turn' }
    const stream = { method: 'conversationStream' as const, root: r.cwd, conversation, env: {}, ...marked }
    const direct = sessionChannel({ ...stream, storage: conversationBinding(agent).storage }, () => {})
    await assert.rejects(direct.done, /Only a user/)
    delete process.env[mark]
  }
})

// Both protocols can finish their request on SIGTERM before the process exits.
// An input submitted in that window would be lost with the process.
for (const tool of ['claude', 'gemini'] as const) {
  test(tool + ' resumes in another process after a stop, even when the dying agent answers first', {
    timeout: 30000,
  }, async (t) => {
    const { r, client, turns, started, saved, prompts } = setup(t)
    r.stub(
      tool,
      `const fs=require('fs'),send=value=>console.log(JSON.stringify(value))
    const claude=${tool === 'claude'}
    let sid=claude?process.argv[process.argv.indexOf(process.argv.includes('--resume')?'--resume':'--session-id')+1]:'native-1'
    let stopping=false, current
    process.on('SIGTERM',()=>{
      if(stopping)return
      stopping=true
      if(claude)send({type:'result',session_id:sid,is_error:true,result:'stopped'})
      else send({jsonrpc:'2.0',id:current,result:{stopReason:'cancelled'}})
      setTimeout(()=>process.exit(0),150)
    })
    require('readline').createInterface({input:process.stdin}).on('line',line=>{
      const m=JSON.parse(line),reply=result=>send({jsonrpc:'2.0',id:m.id,result})
      if(m.type==='control_request')return send({type:'control_response',response:{subtype:'success'}})
      if(m.method==='initialize')return reply({protocolVersion:1,agentCapabilities:{loadSession:true}})
      if(m.method==='session/new'||m.method==='session/load')return reply({sessionId:sid})
      const prompt=claude?m.message.content:m.params.prompt[0].text
      current=m.id
      fs.appendFileSync(${JSON.stringify(turns)},JSON.stringify({host:process.ppid,pid:process.pid,prompt})+'\\n')
      if(stopping)return
      if(claude)send({type:'system',subtype:'init',session_id:sid})
      if(prompt==='First')return
      if(claude)return send({type:'result',session_id:sid,is_error:false,result:'ok'})
      send({jsonrpc:'2.0',method:'session/update',params:{sessionId:sid,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'ok'}}}})
      reply({stopReason:'end_turn'})
    })`,
    )
    const agent = route({ tool, transport: tool === 'gemini' ? 'acp' : undefined })
    const { conversation } = await client.send('First', { agent }, 'first')
    const view = await client.watch(conversation, () => {})
    t.after(() => view.detach())
    await until(() => prompts().length && view.stream.turnId, 'the first native turn')
    await client.send('Second', { conversation }, 'second')
    assert.equal(await client.stop(conversation, view.stream.turnId!), true)
    await until(() => saved.history(conversation)?.at(-1)?.body === 'ok' || saved.held().length, 'the queued reply')
    assert.deepEqual(saved.held(), [])
    assert.deepEqual(prompts(), ['First', 'Second'])
    assert.notEqual(started()[0].pid, started()[1].pid)
    assert.equal(saved.history(conversation)?.[0].phase, 'abandoned')
  })
}

test('SIGTERM during an interrupt leaves the next input for the successor host', { timeout: 30000 }, async (t) => {
  const { r, client, turns, finish, started, agent, saved } = setup(t)
  r.stub('codex', agentStub(turns, finish, 'deaf'))
  const { conversation } = await client.send('First', { agent }, 'first')
  const view = await client.watch(conversation, () => {})
  t.after(() => view.detach())
  await until(() => view.stream.text === 'Re: ', 'the first reply')
  await client.send('Second', { conversation }, 'second')
  assert.ok(await client.stop(conversation, view.stream.turnId!))
  await until(() => fs.existsSync(finish + 'interrupted'), 'interrupt reached the CLI')
  process.kill(started()[0].host, 'SIGTERM')
  await until(() => started().length === 2, 'a successor to take the queue')
  assert.notEqual(started()[0].host, started()[1].host)
  fs.writeFileSync(finish + '1', '')
  await until(() => saved.history(conversation)?.at(-1)?.body === 'Re: Second', 'the second reply')
  assert.deepEqual(saved.held(), [])
})

for (const outcome of ['completed', 'mismatch'] as const) {
  test('a ' + outcome + ' result wins a race with an interrupt', async (t) => {
    const { r, ws, turns, started } = setup(t)
    r.stub(
      'claude',
      `
      const fs=require('fs'),send=value=>console.log(JSON.stringify(value))
      const id=process.argv[process.argv.indexOf('--session-id')+1]
      process.once('SIGTERM',()=>send({type:'result',is_error:false,result:'finished',session_id:${outcome === 'completed' ? 'id' : "'wrong'"}}))
      require('readline').createInterface({input:process.stdin}).on('line',line=>{
        if(JSON.parse(line).type==='control_request')return send({type:'control_response',response:{subtype:'success'}})
        fs.writeFileSync(${JSON.stringify(turns)},'{}\\n')
      })`,
    )
    const controller = conversationHost(ws, 'owner', route({ tool: 'claude' }))
    const { conversation } = controller.send({ request: 'first', body: 'First' })
    t.after(() => controller.close(conversation))
    const reply = controller.turn(conversation)
    await until(() => started().length, 'the first turn')
    const attempt = controller.work()[0].attempt!
    const intervals = t.mock.method(globalThis, 'setInterval')
    const cleared = t.mock.method(globalThis, 'clearInterval')
    assert.ok(controller.stop(conversation, attempt))
    if (outcome === 'completed') {
      await reply
      assert.equal(controller.history(conversation)?.at(-1)?.body, 'finished')
    } else {
      await assert.rejects(reply, /Mismatched/)
      assert.equal(controller.held()[0].phase, 'mismatch')
    }
    assert.equal(controller.stop(conversation, attempt), false)
    const timer = intervals.mock.calls[0].result
    assert.ok(timer)
    t.after(() => clearInterval(timer))
    assert.ok(cleared.mock.calls.some(({ arguments: [handle] }) => handle === timer))
  })
}

test('a forced stop survives a busy writer lock and retries the release before the next prompt', {
  timeout: 45000,
}, async (t) => {
  const { r, client, agent, turns, finish, started, saved } = setup(t)
  r.stub('codex', agentStub(turns, finish, 'deaf'))
  const { conversation } = await client.send('First', { agent }, 'one')
  const view = await client.watch(conversation, () => {})
  t.after(() => view.detach())
  await until(() => view.stream.text === 'Re: ', 'the first response')
  const [{ host, pid }] = started()
  const release = acquire(path.join(r.tmp, '.coding-fleet', 'writers'), 'writing')!
  try {
    await client.send('Second', { conversation }, 'two')
    assert.ok(await client.stop(conversation, view.stream.turnId!))
    // Keep the lock beyond the writer's ten-second deadline.
    await until(
      () => saved.history(conversation)?.[0].phase === 'abandoned' || !alive(host),
      'release timeout',
      Boolean,
      24000,
    )
    assert.ok(alive(host))
    assert.equal(saved.history(conversation)?.[0].phase, 'abandoned')
  } finally {
    release()
  }
  await until(() => started().length === 2, 'the second attempt', Boolean, 10000)
  assert.equal(started()[1].host, host)
  assert.ok(!alive(pid))
  fs.writeFileSync(finish + '1', '')
  await until(() => saved.history(conversation)?.at(-1)?.body === 'Re: Second', 'the queued message')
  assert.deepEqual(saved.held(), [])
})

test('a reserved Claude session ID alone cannot confirm a reply', async (t) => {
  const { r, ws } = setup(t)
  r.stub(
    'claude',
    `
    const send=value=>console.log(JSON.stringify(value))
    require('readline').createInterface({input:process.stdin}).on('line',line=>{
      if(JSON.parse(line).type==='control_request')return send({type:'control_response',response:{subtype:'success'}})
      send({type:'result',is_error:false,result:'unconfirmed'})
    })`,
  )
  const controller = conversationHost(ws, 'owner', route({ tool: 'claude' }))
  const { conversation } = controller.send({ request: 'first', body: 'First' })
  t.after(() => controller.close(conversation))
  await assert.rejects(controller.turn(conversation), /Unconfirmed/)
  assert.equal(controller.held()[0].phase, 'uncertain')
})

test('a tool waits across viewer reconnects and accepts only one answer to its current offer', async (t) => {
  const { client, agent, finish, saved, ws } = setup(t)
  const { conversation } = await client.send('Ask', { agent }, 'first')
  const first = await client.watch(conversation, () => {})
  t.after(() => first.detach())
  await until(() => first.stream.permission, 'a permission request')
  const { turnId, permission } = first.stream
  assert.ok(turnId && permission)
  assert.deepEqual(permission.labels, ['Allow once', 'Reject'])
  assert.equal(permission.title, 'Run command: pwd')
  first.detach()
  const other = conversationClient(ws)
  const second = await other.watch(conversation, () => {})
  t.after(() => second.detach())
  await until(() => second.stream.permission, 'the offer on reconnect')
  assert.deepEqual(second.stream.permission, permission)
  const answer = (turn: string, request: string, choice: number) => other.answer(conversation, turn, request, choice)
  const answers = () => (fs.existsSync(finish + 'answers') ? fs.readFileSync(finish + 'answers', 'utf8') : '')
  assert.equal(await answer('old', permission.id, 0), false)
  assert.equal(await answer(turnId, 'old', 0), false)
  assert.equal(await answer(turnId, permission.id, 2), false)
  assert.equal(answers(), '')
  assert.ok(await answer(turnId, permission.id, 1))
  assert.equal(await answer(turnId, permission.id, 0), false)
  await until(() => answers() === 'decline\n' && !second.stream.permission, 'an explicit refusal')
  await client.send('Ask', { conversation }, 'second')
  fs.writeFileSync(finish + '1', '')
  await until(() => second.stream.permission, 'another request from the same process')
  const next = second.stream.permission!
  assert.notEqual(next.id, permission.id)
  assert.equal(await answer(second.stream.turnId!, permission.id, 0), false)
  assert.ok(await answer(second.stream.turnId!, next.id, 0))
  await until(() => answers() === 'decline\naccept\n', 'one approval')
  fs.writeFileSync(finish + '2', '')
  await until(() => saved.history(conversation)?.length === 4, 'both replies')
  assert.ok(!JSON.stringify(saved.history(conversation)).includes('pwd'))
})

test('a warm automatic chat keeps answering tools after the default for new chats changes', async (t) => {
  const { client, agent, started, finish, saved } = setup(t)
  const { update } = await import('../src/store/settings.ts')
  const { conversation } = await client.send('Ask', { agent, options: { permissions: 'auto' } }, 'first')
  const answers = () => (fs.existsSync(finish + 'answers') ? fs.readFileSync(finish + 'answers', 'utf8') : '')
  await until(() => answers() === 'accept\n', 'automatic approval')
  update((profile) => {
    profile.chatPermissions = 'ask'
  })
  await client.send('Ask', { conversation }, 'second')
  fs.writeFileSync(finish + '1', '')
  await until(() => answers() === 'accept\naccept\n', 'second automatic approval')
  assert.equal(started()[0].pid, started()[1].pid)
  fs.writeFileSync(finish + '2', '')
  await until(() => saved.history(conversation)?.length === 4, 'both automatic replies')
})

test('a local-only request stays private and an approval revoked in transit can be answered locally', async (t) => {
  const { client, agent, ws, started, finish } = setup(t)
  const { deviceRegistry } = await import('../src/devices/registry.ts')
  const { scope } = await import('../src/devices/scope.ts')
  const registry = deviceRegistry(ws)
  const origin = 'https://example.test'
  const target = { origin, page: origin, host: registry.initialize(), workspace: scope(ws, origin) }
  const { grant } = registry.issue(target, ['read', 'approval'])
  const { conversation } = await client.send('Local only', { agent }, 'first')
  const local = await client.watch(conversation, () => {})
  t.after(() => local.detach())
  const remote = async (action: import('../src/runtime/conversations/device.ts').DeviceAction) =>
    (
      await callRuntime({
        method: 'conversation',
        workspace: ws,
        wakeEnv: process.env,
        args: { op: 'device', grant, action },
      })
    ).value
  const answer = (request: string) =>
    remote({ op: 'answer', conversation, attempt: local.stream.turnId!, request, choice: 0 })
  const first = await until(() => local.stream.permission, 'local offer')
  assert.ok(first)
  const history = (await remote({ op: 'history', conversation })) as {
    stream: LiveStreamState & { needsApproval?: boolean }
  }
  assert.equal(history.stream.needsApproval, true)
  assert.equal(history.stream.permission, undefined)
  assert.equal(await answer(first.id), false)
  assert.ok(await client.answer(conversation, local.stream.turnId!, first.id, 1))
  await until(() => !local.stream.permission, 'local refusal')
  fs.writeFileSync(finish + '1', '')
  await client.send('Ask', { conversation }, 'second')
  const second = await until(() => local.stream.permission, 'ordinary offer')
  assert.ok(second)
  const { host } = started()[0]
  process.kill(host, 'SIGSTOP')
  try {
    assert.equal(await answer(second.id), true)
    registry.revoke(grant.id)
  } finally {
    process.kill(host, 'SIGCONT')
  }
  const retry = await until(
    () => local.stream.permission,
    'renewed offer',
    (p) => p && p.id !== second.id,
    5000,
  )
  assert.ok(retry)
  assert.ok(await client.answer(conversation, local.stream.turnId!, retry.id, 1))
  await until(() => fs.readFileSync(finish + 'answers', 'utf8') === 'decline\ndecline\n', 'only local decisions')
  fs.writeFileSync(finish + '2', '')
})

test('a withdrawn tool request disappears and cannot be approved later', async (t) => {
  const { client, agent, finish, saved } = setup(t)
  const { conversation } = await client.send('Ask', { agent }, 'first')
  const view = await client.watch(conversation, () => {})
  t.after(() => view.detach())
  await until(() => view.stream.permission, 'the request')
  const { turnId, permission } = view.stream
  fs.writeFileSync(finish + 'withdraw', '')
  await until(() => !view.stream.permission, 'withdrawal')
  assert.equal(await client.answer(conversation, turnId!, permission!.id, 0), false)
  fs.writeFileSync(finish + '1', '')
  await until(() => saved.history(conversation)?.length === 2, 'the reply')
  assert.ok(!fs.existsSync(finish + 'answers'))
})

test('stopping a tool request invalidates it before the next turn', async (t) => {
  const { client, agent, saved } = setup(t)
  const { conversation } = await client.send('Ask', { agent }, 'first')
  const view = await client.watch(conversation, () => {})
  t.after(() => view.detach())
  await until(() => view.stream.permission, 'the tool request')
  const { turnId, permission } = view.stream
  assert.ok(await client.stop(conversation, turnId!))
  await until(
    () => !view.stream.permission && saved.history(conversation)?.[0].phase === 'abandoned',
    'the stopped turn',
  )
  assert.equal(await client.answer(conversation, turnId!, permission!.id, 0), false)
  assert.deepEqual(saved.held(), [])
})

test('losing the Runtime refuses a tool request even if its viewer already left', async (t) => {
  const { client, agent, finish, started, leaves } = setup(t)
  const { conversation } = await client.send('Ask', { agent }, 'first')
  const view = await client.watch(conversation, () => {})
  t.after(() => view.detach())
  await until(() => view.stream.permission, 'the tool request')
  view.detach()
  const [{ host }] = started()
  const runtime = Number(execFileSync('ps', ['-o', 'ppid=', '-p', String(host)], { encoding: 'utf8' }))
  process.kill(runtime, 'SIGKILL')
  await until(() => fs.existsSync(finish + 'answers'), 'a refusal')
  assert.equal(fs.readFileSync(finish + 'answers', 'utf8'), 'decline\n')
  fs.writeFileSync(finish + '1', '')
  await leaves(0, 'the host to leave')
})

for (const permissions of ['auto', 'ask'] as const)
  test(permissions + ' ACP options need distinct names and only the native process sees option IDs', async (t) => {
    const { r, client, saved, finish } = setup(t)
    r.stub(
      'gemini',
      `
    const fs=require('fs'),send=m=>console.log(JSON.stringify({jsonrpc:'2.0',...m}))
    let current
    const ask=(id,names)=>send({id,method:'session/request_permission',params:{
      sessionId:'native',toolCall:{title:'Read file',rawInput:id==='long'?{command:'x'.repeat(3100)}:{}},
      options:names.map((name,i)=>({name,optionId:'private-'+i,kind:i?'reject_once':'allow_once'}))}})
    require('readline').createInterface({input:process.stdin}).on('line',line=>{
      const m=JSON.parse(line)
      if(m.method==='initialize') return send({id:m.id,result:{protocolVersion:1,agentCapabilities:{loadSession:true}}})
      if(m.method==='session/new')return send({id:m.id,result:{sessionId:'native'}})
      if(m.method==='session/prompt'){current=m.id;return ${permissions === 'auto'} ? ask('valid',['Read','Skip']) : ask('missing',[undefined,'No'])}
      if(!m.result?.outcome)return
      fs.appendFileSync(${JSON.stringify(finish)},m.result.outcome.optionId??m.result.outcome.outcome)
      if(m.id==='missing')return ask('duplicate',['Read','Read'])
      if(m.id==='duplicate')return ask('long',['Read','Skip'])
      if(m.id==='long')return ask('valid',['Read','Skip'])
      send({id:current,result:{stopReason:'end_turn'}})
    })`,
    )
    const { conversation } = await client.send(
      'Read',
      { agent: route({ tool: 'gemini', transport: 'acp' }), options: { permissions } },
      'first',
    )
    if (permissions === 'ask') {
      const view = await client.watch(conversation, () => {})
      t.after(() => view.detach())
      await until(() => view.stream.permission, 'the named options')
      const { permission, turnId } = view.stream
      assert.deepEqual(permission?.labels, ['Read', 'Skip'])
      assert.ok(!JSON.stringify(permission).includes('private-'))
      assert.ok(await client.answer(conversation, turnId!, permission!.id, 0))
    }
    await until(() => saved.history(conversation)?.length === 2, 'the reply')
    assert.equal(
      fs.readFileSync(finish, 'utf8'),
      permissions === 'auto' ? 'private-0' : 'cancelledcancelledcancelledprivate-0',
    )
  })

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const photo = { index: 1, mimeType: 'image/png', bytes: Buffer.from(png, 'base64') }

test('a conversation delivers an image once and exposes only its marker in history', async (t) => {
  const { client, agent, saved, finish, prompts } = setup(t)
  const send = () => client.send('See [Image #1]', { agent }, 'photo', [photo])
  const receipt = await send()
  assert.deepEqual(await send(), receipt)
  await assert.rejects(client.send('See [Image #1]', { agent }, 'photo'), /Request changed/)
  await until(() => fs.existsSync(finish + 'images'), 'the image')
  assert.deepEqual(JSON.parse(fs.readFileSync(finish + 'images', 'utf8')), [
    { type: 'image', url: 'data:image/png;base64,' + png },
  ])
  fs.writeFileSync(finish + '1', '')
  await until(() => saved.history(receipt.conversation)?.length === 2, 'the reply')
  const { items } = await client.history(receipt.conversation)
  assert.deepEqual(items?.[0].images, [1])
  assert.ok(!JSON.stringify(items).includes(png))
  assert.deepEqual(prompts(), ['See [Image #1]'])
})

for (const accepts of [true, false]) {
  test(
    'an ACP conversation ' + (accepts ? 'sends the image' : 'rejects unsupported images before sending any text'),
    async (t) => {
      const { client, r, saved, finish } = setup(t)
      r.stub(
        'gemini',
        `
    require('readline').createInterface({input:process.stdin}).on('line',line=>{
      const {id,method,params}=JSON.parse(line)
      const reply=result=>console.log(JSON.stringify({jsonrpc:'2.0',id,result}))
      if(method==='initialize')return reply({protocolVersion:1,agentCapabilities:{promptCapabilities:{image:${accepts}}}})
      if(method==='session/new')return reply({sessionId:'native'})
      if(method==='session/prompt'){
        require('fs').writeFileSync(${JSON.stringify(finish)},JSON.stringify(params.prompt))
        reply({stopReason:'end_turn'})
      }
    })`,
      )
      const agent = route({ tool: 'gemini', transport: 'acp' })
      const { conversation } = await client.send('Look', { agent }, 'photo', [photo])
      await until(
        () => saved.history(conversation)?.[0].phase === (accepts ? 'settled' : 'abandoned'),
        'the final state',
      )
      if (accepts)
        assert.deepEqual(JSON.parse(fs.readFileSync(finish, 'utf8')), [
          { type: 'text', text: 'Look' },
          { type: 'image', mimeType: 'image/png', data: png },
        ])
      else assert.ok(!fs.existsSync(finish))
    },
  )
}

test('an unsupported image between text messages preserves the live ACP session and its queue', async (t) => {
  const { r, client, finish, turns, saved } = setup(t)
  r.stub(
    'gemini',
    `
    const fs=require('fs')
    require('readline').createInterface({input:process.stdin}).on('line',line=>{
      const {id,method,params}=JSON.parse(line)
      const reply=result=>console.log(JSON.stringify({jsonrpc:'2.0',id,result}))
      if(method==='initialize')return reply({protocolVersion:1,agentCapabilities:{}})
      if(method==='session/new')return reply({sessionId:'native'})
      if(method==='session/prompt'){
        fs.appendFileSync(${JSON.stringify(turns)},params.prompt[0].text)
        const wait=setInterval(()=>{
          if(fs.existsSync(${JSON.stringify(finish)})){
            clearInterval(wait)
            reply({stopReason:'end_turn'})
          }
        },25)
      }
    })`,
  )
  const agent = route({ tool: 'gemini', transport: 'acp' })
  const { conversation } = await client.send('First', { agent }, 'first')
  let error = ''
  const view = await client.watch(conversation, (_, end) => {
    if (end && 'failed' in end) error = end.failed
  })
  t.after(() => view.detach())
  await until(() => fs.existsSync(turns), 'the text prompt')
  await client.send('Look', { conversation }, 'image', [photo])
  await client.send('Next', { conversation }, 'next')
  fs.writeFileSync(finish, '')
  await until(() => saved.history(conversation)?.length === 5 && error, 'the next reply and image refusal')
  assert.match(error, /does not accept images/)
  assert.equal(fs.readFileSync(turns, 'utf8'), 'FirstNext')
  assert.deepEqual(
    saved
      .history(conversation)
      ?.filter((x) => x.from === 'user')
      .map((x) => x.phase),
    ['settled', 'abandoned', 'settled'],
  )
})

test('a CLI-only conversation claims its own session and resumes it once per queued prompt', async (t) => {
  const { r, client, finish, turns, prompts, started, saved } = setup(t)
  r.stub(
    'gemini',
    `
    const fs=require('fs'),args=process.argv
    if(process.env.FLEET_ROLE!==':chat'||process.env.FLEET_RUN||!process.env.FLEET_TURN||args.includes('--acp'))process.exit(5)
    const prompt=args.at(-1)
    const old=args.includes('--resume')?args[args.indexOf('--resume')+1]:undefined
    const id=old||require('crypto').randomUUID()
    if(prompt==='First')fs.writeFileSync(${JSON.stringify(finish)},id)
    else if(!old||old!==fs.readFileSync(${JSON.stringify(finish)},'utf8')) process.exit(6)
    const send=x=>console.log(JSON.stringify(x))
    fs.appendFileSync(${JSON.stringify(turns)},JSON.stringify({host:process.ppid,pid:process.pid,prompt})+'\\n')
    send({type:'init',session_id:prompt==='Wrong'?require('crypto').randomUUID():id})
    if(prompt==='Wait')setInterval(()=>{},1000)
    else {
      send({type:'message',role:'assistant',content:'Answer '+prompt})
      send({type:'result',status:'success',stats:{total_tokens:23}})
    }
  `,
  )
  const agent = route({ tool: 'gemini' })
  const { conversation } = await client.send('First', { agent }, 'first')
  await client.send('Second', { conversation }, 'second')
  await until(
    () => saved.history(conversation)?.at(-1)?.body === 'Answer Second' || saved.held().length,
    'the CLI replies',
  )
  assert.deepEqual(saved.held(), [])
  assert.deepEqual(prompts(), ['First', 'Second'])
  assert.notEqual(started()[0].pid, started()[1].pid)
  assert.equal(
    query((db) => db.prepare('SELECT sum(tokens) AS n FROM conversation_attempts').get()?.n),
    46,
  )
  const view = await client.watch(conversation, () => {})
  t.after(() => view.detach())
  await client.send('Wait', { conversation }, 'wait')
  await until(() => prompts().length === 3 && view.stream.turnId, 'a running CLI')
  await client.send('Next', { conversation }, 'next')
  assert.ok(await client.stop(conversation, view.stream.turnId!))
  await until(() => saved.history(conversation)?.at(-1)?.body === 'Answer Next', 'the queued CLI')
  assert.equal(saved.history(conversation)?.[4].phase, 'abandoned')
  await client.send('Wrong', { conversation }, 'wrong')
  await until(() => saved.held().length, 'the mismatched native ID')
  assert.equal(saved.held()[0].phase, 'mismatch')
  assert.equal(saved.history(conversation)?.at(-1)?.body, 'Wrong')
  assert.deepEqual(prompts(), ['First', 'Second', 'Wait', 'Next', 'Wrong'])
})

test('a Pi conversation checks both its assigned session and model before accepting the answer', async (t) => {
  const { r, client, saved } = setup(t)
  r.stub(
    'pi',
    `
    const args=process.argv
    if(args.at(-1).startsWith('@'))process.exit(5)
    const id=args[args.indexOf(args.includes('--session')?'--session':'--session-id')+1]
    console.log(JSON.stringify({type:'session',id}))
    console.log(JSON.stringify({type:'message_end',message:{role:'assistant',provider:'example',model:args.at(-1).trim()==='@README.md'?'model':'different',stopReason:'stop',content:[{type:'text',text:id}]}}))
  `,
  )
  const agent = route({ tool: 'pi', provider: 'example', model: 'model' })
  const { conversation } = await client.send('@README.md', { agent }, 'first')
  await until(() => saved.history(conversation)?.length === 2 || saved.held().length, 'a Pi reply')
  assert.deepEqual(saved.held(), [])
  assert.match(saved.history(conversation)?.at(-1)?.body ?? '', /^[a-f0-9-]{36}$/)
  await client.send('Second', { conversation }, 'second')
  await until(() => saved.held().length, 'the unconfirmed model')
  assert.equal(saved.held()[0].phase, 'uncertain')
  assert.equal(saved.history(conversation)?.length, 3)
})

test('a CLI session collision is held and an incomplete OpenCode response cannot settle', async (t) => {
  const { r, client, saved } = setup(t)
  r.stub(
    'opencode',
    `
    const empty=process.argv.at(-1)==='Empty'
    console.log(JSON.stringify({type:empty?'step_start':'text',sessionID:empty?'ses_empty':'ses_shared',part:{text:'done'}}))
  `,
  )
  const agent = route({ tool: 'opencode', provider: 'example', model: 'model' })
  const first = await client.send('First', { agent }, 'first')
  await until(() => saved.history(first.conversation)?.at(-1)?.body === 'done', 'the first session')
  const other = await client.send('Other', { agent }, 'second')
  await until(() => saved.held().length, 'the conflicting session')
  const [conflict] = saved.held()
  assert.equal(conflict.conversation, other.conversation)
  assert.equal(conflict.phase, 'mismatch')
  await client.abandon(other.conversation, conflict.attempt)
  const empty = await client.send('Empty', { agent }, 'third')
  await until(() => saved.held().length, 'the incomplete turn')
  assert.equal(saved.held()[0].conversation, empty.conversation)
  assert.equal(saved.held()[0].phase, 'uncertain')
})

test('a CLI process cannot outlive a killed conversation host', async (t) => {
  const { r, client, turns, started, saved } = setup(t)
  r.stub(
    'gemini',
    `
    require('fs').writeFileSync(${JSON.stringify(turns)},JSON.stringify({host:process.ppid,pid:process.pid})+'\\n')
    setInterval(()=>{},1000)`,
  )
  const agent = route({ tool: 'gemini' })
  await client.send('Wait', { agent }, 'first')
  await until(() => started().length, 'a CLI')
  const [{ host, pid }] = started()
  process.kill(host, 'SIGKILL')
  await until(() => !alive(pid), 'the guard to end the CLI', Boolean, 8000)
  await until(() => saved.held().length, 'the orphaned turn')
  assert.equal(saved.held()[0].phase, 'uncertain')
})

test('the dashboard resumes a Conversation, redraws permission and stream events, and detaches without a Run', {
  skip: !typesKeys,
  timeout: 60000,
}, async (t) => {
  const { r, client, agent, finish, saved, prompts } = setup(t)
  const { conversation } = await client.send('Ask', { agent }, 'first')
  const screen = openScreen('node "' + cli + '"', 110, 24, { cwd: r.cwd, env: { ...r.env, TERM: 'xterm-256color' } })
  t.after(() => screen.child.kill())
  await screen.see('Ask a question')
  screen.type('/resume\r')
  await screen.see('Open a conversation')
  screen.type('\r')
  await screen.see('Run command: pwd')
  screen.type('\x1b')
  await screen.see('Decision pending')
  screen.type('/activity\r')
  await screen.see('Decision · ' + conversation.slice(-8))
  assert.equal(fs.existsSync(finish + 'answers'), false)
  screen.type('\r')
  await screen.see('Run command: pwd')
  screen.type('\x1b[B\r')
  await until(() => fs.existsSync(finish + 'answers'), 'the decision')
  assert.equal(fs.readFileSync(finish + 'answers', 'utf8'), 'decline\n')
  fs.writeFileSync(finish + '1', '')
  await screen.see('Re: Ask')
  fs.rmSync(finish + '1')
  screen.type('Next\r')
  await until(() => prompts()[1] === 'Next', 'the resumed turn')
  await screen.see('❯ Next')
  screen.type('\x1b')
  await until(() => saved.history(conversation)?.[2].phase === 'abandoned', 'the interrupted reply')
  await screen.see('Stopped')
  screen.type('Last\r')
  await until(() => prompts()[2] === 'Last', 'the final message')
  screen.type('/new\r')
  await screen.see('Ask a question')
  fs.writeFileSync(finish + '1', '')
  await until(() => saved.history(conversation)?.at(-1)?.body === 'Re: Last', 'the detached reply')
  assert.equal(
    query((db) => db.prepare('SELECT count(*) AS n FROM runs').get()?.n),
    0,
  )
})

test('a late history failure cannot replace the reconnect action after a disconnect', async (t) => {
  const { r, client, saved, agent } = setup(t)
  saved.send({ request: 'first', body: 'First' })
  const ui = new DashboardState({
    repo: r.cwd,
    cmd: 'fleet',
    dir: '',
    options: {},
    draftAgent: agent,
    catalog: { names: [], prior: [], access: 'ok' },
  })
  const draw = () => {}
  const gone = Promise.withResolvers<void>()
  const reading = Promise.withResolvers<void>()
  const delayed = Promise.withResolvers<Awaited<ReturnType<typeof client.history>>>()
  let reads = 0
  const thread = conversationScreen(
    ui,
    {
      ...client,
      async watch() {
        return { stream: restingStream(), admitted: Promise.resolve(), gone: gone.promise, detach() {} }
      },
      async history() {
        reads++
        reading.resolve()
        return delayed.promise
      },
    },
    saved.list()[0],
    pendingWork(ui, { draw }),
    draw,
  )
  ui.thread = thread
  const opening = thread.watch()
  await reading.promise
  gone.resolve()
  await until(() => ui.notice.includes('/resume'), 'the reconnect action')
  delayed.reject(Error('late history error'))
  await opening
  await thread.reload() // A send started before disconnection may just have returned.
  assert.equal(reads, 1)
  assert.match(ui.notice, /Conversation disconnected.*resume/)
  assert.ok(thread.disconnected)
})

test('the dashboard clears a lost permission and reconnects to the same Conversation through /resume', {
  skip: !typesKeys,
  timeout: 60000,
}, async (t) => {
  const { r, client, agent, saved, started, finish, leaves } = setup(t)
  const { conversation } = await client.send('Ask', { agent }, 'first')
  const screen = openScreen('node "' + cli + '"', 110, 24, { cwd: r.cwd, env: { ...r.env, TERM: 'xterm-256color' } })
  t.after(() => screen.child.kill())
  await screen.see('Ask a question')
  const resume = async () => {
    screen.type('/resume\r')
    await screen.see('Open a conversation')
    screen.type('\r')
  }
  await resume()
  await screen.see('Run command: pwd')
  const runtime = Number(execFileSync('ps', ['-o', 'ppid=', '-p', String(started()[0].host)], { encoding: 'utf8' }))
  process.kill(runtime, 'SIGKILL')
  const lost = await screen.see('Conversation disconnected')
  assert.doesNotMatch(lost, /Allow once/)
  await until(() => fs.existsSync(finish + 'answers'), 'the native refusal')
  fs.writeFileSync(finish + '1', '')
  await leaves(0, 'the previous host')
  await resume()
  await screen.see('Conversation reconnected')
  await screen.see('Re: Ask')
  screen.type('After reconnect\r')
  await screen.see('Re: After reconnect')
  assert.equal(saved.history(conversation)?.length, 4)
})

test('a first send respects vendor and sandbox limits before remembering permissions or starting an agent', async (t) => {
  const { r, ws, agent, client, saved, turns } = setup(t)
  const options = { permissions: 'ask', remember: true } as const
  await assert.rejects(
    conversationClient(ws, 'anthropic').send('Private', { agent, options }),
    /outside authorized vendors/,
  )
  r.stub('codex', 'process.exit(7)', 'process.exit(9)')
  await assert.rejects(client.send('Private', { agent, options }), /sandbox probe unavailable/)
  assert.deepEqual(saved.list(), [])
  assert.equal(fs.existsSync(turns), false)
  assert.equal(
    query(() => true),
    undefined,
  )
  r.git(r.cwd, 'init', '-q')
  await assert.rejects(client.send('Private', { agent, options }), /Workspace changed/)
})

test('a plain first message saves only a Conversation and /resume finds its edited title', {
  skip: !typesKeys,
  timeout: 30000,
}, async (t) => {
  const { r, saved, finish } = setup(t)
  fs.writeFileSync(finish + '1', '')
  const screen = openScreen('node "' + cli + '"', 110, 24, { cwd: r.cwd, env: { ...r.env, TERM: 'xterm' } })
  t.after(() => screen.child.kill())
  await screen.see('Ask a question')
  screen.type('Hello\r')
  await screen.see('Agent permissions for new chats')
  assert.equal(
    query(() => true),
    undefined,
  )
  screen.type('\r')
  await screen.see('Re: Hello')
  screen.type('/rename First conversation\r')
  await screen.see('Renamed thread to First conversation')
  screen.type('/new\r')
  await screen.see('Ask a question')
  screen.type('/resume\r')
  await screen.see('Open a conversation')
  screen.type('First conv')
  await screen.see('First conversation')
  screen.type('\r')
  await screen.see('Re: Hello')
  assert.equal(saved.list()[0].title, 'First conversation')
  assert.equal(saved.list()[0].permissions, 'ask')
  assert.deepEqual(r.call('list'), [])
  screen.type('\x04')
  assert.equal(await screen.exited, 0)
})

test('linked work checks the approved base and routes each follow-up to its own Run', async (t) => {
  const { r, agent, finish } = setup(t)
  const git = (...args: string[]) => r.git(r.cwd, ...args)
  git('init', '-q')
  const commit = () =>
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'base')
  commit()
  const ws = workspace(r.cwd)
  const client = conversationClient(ws)
  fs.writeFileSync(finish + '1', '')
  const { conversation } = await client.send('private chat', { agent })
  const stale = await client.workPlan(conversation)
  commit()
  await assert.rejects(client.startWork(stale, 'obsolete'), /base changed/)
  const plan = await client.workPlan(conversation)
  const first = await client.startWork(plan, 'First goal')
  assert.deepEqual(await client.startWork(plan, 'First goal'), { ...first, duplicate: true })
  const second = await client.startWork(await client.workPlan(conversation), 'Second goal')
  const snapshot = await client.linked(conversation)
  assert.deepEqual(
    snapshot.runs?.map((r) => [r.run, r.objective]),
    [
      [first.run, 'First goal'],
      [second.run, 'Second goal'],
    ],
  )
  assert.equal((await client.linked(conversation, snapshot.version)).runs, undefined)
  const a = snapshot.runs![0]
  await assert.rejects(client.followWork(conversation, { ...a, transferId: 'stale' }, 'bad'), /Leader changed/)
  const release = acquire(runDirectory(ws, a.run), 'writing')!
  const waiting = client.followWork(conversation, a, 'only for A', undefined, 'specific')
  try {
    // Keep the Run busy until the same Runtime answers an independent request.
    await new Promise((resolve) => setTimeout(resolve, 120))
    assert.equal((await client.summary(conversation))?.conversation, conversation)
  } finally {
    release()
  }
  const reply = await waiting
  assert.equal(reply.run, first.run)
  assert.deepEqual(await client.followWork(conversation, a, 'only for A', undefined, 'specific'), reply)
  const { read } = await import('../src/store/store.ts')
  for (const [index, run] of snapshot.runs!.entries()) {
    const state = read(runDirectory(ws, run.run))
    assert.equal(state.permissions, 'ask')
    assert.deepEqual(
      state.mail.map((m) => m.body),
      index ? ['Second goal'] : ['First goal', 'only for A'],
    )
  }
  assert.equal((await client.history(conversation)).items.filter((item) => item.from === 'work').length, 2)
})

async function workersRuntime(t: TestContext) {
  const { r, agent, turns } = setup(t)
  const flags = path.join(r.tmp, 'flags')
  r.stub(
    'claude',
    `const args=process.argv,send=v=>console.log(JSON.stringify(v))
 const session_id=args[args.indexOf(args.includes('--resume')?'--resume':'--session-id')+1]
 if(process.env.FLEET_ROLE==='leader'){
   require('fs').appendFileSync(${JSON.stringify(flags)}+'.leaders',JSON.stringify({args,session_id,run:process.env.FLEET_RUN})+'\\n')
   send({type:'system',subtype:'init',session_id})
   send({type:'result',session_id,is_error:false,result:'Done'})
   process.exit(0)
 }
 if(process.env.FLEET_ROLE!==':chat')process.exit(9)
 require('fs').writeFileSync(${JSON.stringify(flags)},JSON.stringify(args))
 require('readline').createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line)
 if(m.type==='control_request')return send({type:'control_response',response:{subtype:'success'}})
 if(m.type==='control_response'){
   if(m.response?.response?.behavior!=='deny')process.exit(3)
   return send({type:'result',session_id,result:'not the objective',structured_output:{kind:'work',body:'Add validation'}})
 }
 require('fs').appendFileSync(${JSON.stringify(turns)},JSON.stringify(m.message.content)+'\\n')
 send({type:'system',subtype:'init',session_id})
 if(m.message.content.startsWith('Manual automation.'))return send({type:'result',session_id,structured_output:{kind:'work',body:'Automation report'}})
 if(m.message.content==='Edit')return send({type:'control_request',request_id:'try',request:{subtype:'can_use_tool',tool_name:'Write',input:{}}})
 if(m.message.content==='Plain')return send({type:'result',session_id,result:'{"kind":"work","body":"fake"}'})
 send({type:'result',session_id,structured_output:{kind:'answer',body:'/work pretend'}})
 })`,
  )
  const claude = route({ tool: 'claude' })
  await assert.rejects(conversationClient(workspace(r.cwd)).mode('workers', claude), /Git/)
  r.git(r.cwd, 'init', '-q')
  r.git(
    r.cwd,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '--allow-empty',
    '-qm',
    'base',
  )
  const ws = workspace(r.cwd)
  const client = conversationClient(ws)
  const saved = conversations(ws, 'owner')
  await client.mode('workers', claude)
  return { r, agent, client, claude, flags, turns, ws, saved }
}

test('Workers pins a restricted chat across mode changes and only a structured reply proposes work', async (t) => {
  const { agent, client, claude, flags, saved } = await workersRuntime(t)
  await assert.rejects(client.mode('workers', agent), /Claude/)
  await assert.rejects(client.send('stale', { agent: claude }), /mode changed/)
  const options = { workMode: 'workers', permissions: 'ask' } as const
  await assert.rejects(client.send('bad', { agent, options }), /Claude/)
  await assert.rejects(
    client.send('bad', { agent: claude, options: { ...options, permissions: 'auto' } }),
    /restricted/,
  )
  assert.deepEqual(saved.list(), [])
  const { conversation } = await client.send('Edit', { agent: claude, options }, 'edit')
  await client.mode('self')
  await until(() => saved.history(conversation)?.length === 2, 'work proposal')
  const args = JSON.parse(fs.readFileSync(flags, 'utf8'))
  assert.equal(args[args.indexOf('--tools') + 1], 'Read,Grep,Glob')
  for (const flag of ['--json-schema', '--disable-slash-commands', '--strict-mcp-config'])
    assert.ok(args.includes(flag))
  assert.ok(!args.includes('bypassPermissions'))
  const proposal = saved.history(conversation)!.at(-1)!
  assert.equal(proposal.proposal, true)
  assert.equal(proposal.body, 'Add validation')
  assert.equal((await client.summary(conversation))?.workMode, 'workers')
  assert.deepEqual((await client.linked(conversation)).runs, [])
  await assert.rejects(client.send('Edit', { agent: claude }, 'edit'), /Request changed/)
  await client.send('Explain', { conversation })
  await until(() => saved.history(conversation)?.length === 4, 'plain answer')
  assert.equal(saved.history(conversation)!.at(-1)?.proposal, undefined)
  await client.send('Plain', { conversation })
  await until(() => saved.list()[0]?.state === 'uncertain', 'unstructured output held')
  assert.deepEqual((await client.linked(conversation)).runs, [])
})

test('reopening the source chat recovers a committed Run which lost its first wake', async (t) => {
  const { client, ws, claude, saved, flags } = await workersRuntime(t)
  const { conversation } = await client.send('Hello', {
    agent: claude,
    options: { permissions: 'ask', workMode: 'workers' },
  })
  await until(() => saved.history(conversation)?.length === 2, 'opening reply')
  const base = client.workBase()
  await client.saveAutomation(conversation, 'Implement', 'new', conversation, base)
  const store = conversations(ws, 'owner', conversationBinding(claude))
  const rule = store.automations(conversation)[0]
  const receipt = await launchWork(store, ws, 'owner', conversation, rule, 'lost')
  const open = async () => {
    const viewer = await client.watch(conversation, () => {})
    await viewer.admitted
    viewer.detach()
  }
  const dir = runDirectory(ws, receipt.run)
  fs.renameSync(dir, dir + '.offline')
  try {
    await open()
    assert.equal(store.queuedRuns(conversation).length, 1)
  } finally {
    fs.renameSync(dir + '.offline', dir)
  }
  await open()
  await open()
  await until(() => store.linked(receipt.conversation).runs?.[0]?.state === 'idle', 'exact Run to wake', Boolean, 15000)
  assert.equal(store.queuedRuns(conversation).length, 0)
  assert.equal(store.linked(receipt.conversation).runs?.length, 1)
  assert.equal(
    fs
      .readFileSync(flags + '.leaders', 'utf8')
      .trim()
      .split('\n').length,
    1,
  )
})

test('manual and scheduled work use independent auto leaders without waking the chat', async (t) => {
  const { client, claude, saved, flags, turns, ws } = await workersRuntime(t)
  const { conversation } = await client.send('Hello', {
    agent: claude,
    options: { permissions: 'ask', workMode: 'workers' },
  })
  await until(() => saved.history(conversation)?.length === 2, 'opening reply')
  const base = client.workBase()
  await assert.rejects(
    client.saveAutomation(conversation, 'Implement', 'current', undefined, 'a'.repeat(40)),
    /base changed/,
  )
  const id = await client.saveAutomation(conversation, 'Implement', 'current', undefined, base)
  t.after(async () => {
    await client.revokeAutomation(conversation, id).catch(() => {})
  })
  await assert.rejects(conversationClient(ws, 'anthropic').runAutomation(conversation, id), /vendor policy/)
  const first = await client.runAutomation(conversation, id, 'manual')
  assert.ok(first.run)
  assert.deepEqual(await client.runAutomation(conversation, id, 'manual'), first)
  const plan = client.schedulePlan(10)
  await client.scheduleAutomation(conversation, id, plan)
  const status = async () => (await client.automations(conversation))[0].schedule!
  await client.pauseSchedule(conversation, id, (await status()).generation)
  transaction((db) =>
    db.prepare('UPDATE automation_schedules SET next_at=? WHERE automation_id=?').run(Date.now() + 1500, id),
  )
  await client.scheduleAutomation(conversation, id, plan, (await status()).generation)
  await until(() => saved.linked(conversation).runs?.length === 2, 'second work card', Boolean, 12000)
  await until(
    () => saved.linked(conversation).runs?.every((run) => run.state === 'idle'),
    'two autonomous replies',
    Boolean,
    18000,
  )
  const launched = fs
    .readFileSync(flags + '.leaders', 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  assert.equal(launched.length, 2)
  assert.notEqual(launched[0].session_id, launched[1].session_id)
  for (const leader of launched) assert.ok(leader.args.includes('bypassPermissions'))
  assert.equal(fs.readFileSync(turns, 'utf8').trim().split('\n').length, 1)
  assert.equal((await status()).last?.outcome, 'admitted')
  const pending = await client.runAutomation(conversation, id, 'before-revoke')
  await client.revokeAutomation(conversation, id)
  assert.deepEqual(await client.runAutomation(conversation, id, 'before-revoke'), pending)
  await until(
    () => saved.linked(conversation).runs?.find((r) => r.run === pending.run)?.state === 'blocked',
    'revoked before first turn',
    Boolean,
    10000,
  )
  assert.equal(
    fs
      .readFileSync(flags + '.leaders', 'utf8')
      .trim()
      .split('\n').length,
    2,
  )
})

test('manual automation retries deliver one labelled Workers turn and no work proposal', async (t) => {
  const { client, claude, turns, ws, saved } = await workersRuntime(t)
  const { conversation } = await client.send('Hello', {
    agent: claude,
    options: { permissions: 'ask', workMode: 'workers' },
  })
  const id = await client.saveAutomation(conversation, 'Summarize', 'current')
  await assert.rejects(conversationClient(ws, 'openai').runAutomation(conversation, id), /outside authorized vendors/)
  const run = () => client.runAutomation(conversation, id, 'one')
  const [receipt, retry] = await Promise.all([run(), run()])
  assert.deepEqual(receipt, retry)
  await until(() => saved.history(conversation)?.length === 4, 'manual reply')
  assert.deepEqual(await conversationClient(ws).runAutomation(conversation, id, 'one'), receipt)
  const items = saved.history(conversation)!
  assert.equal(items.find((item) => item.id === receipt.input)?.from, 'automation')
  const reply = items.find((item) => item.replyTo === receipt.input)
  assert.equal(reply?.body, 'Automation report')
  assert.equal(reply?.proposal, undefined)
  assert.deepEqual((await client.automations(conversation))[0].latest, {
    conversation,
    input: receipt.input,
    phase: 'settled',
  })
  assert.deepEqual((await client.linked(conversation)).runs, [])
  await client.revokeAutomation(conversation, id)
  await assert.rejects(client.runAutomation(conversation, id), /revoked/)
  const sent = fs
    .readFileSync(turns, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  assert.equal(sent.length, 2)
  assert.match(sent[1], /^Manual automation\..*\nSummarize$/)
})

test('a checked scheduled prompt cannot follow a checkout change while queued', async (t) => {
  const { ws, claude, r, turns, client } = await workersRuntime(t)
  const host = conversationHost(ws, 'owner', claude)
  const store = conversations(ws, 'owner', conversationBinding(claude))
  const { conversation } = host.send({
    request: 'initial',
    body: 'Hello',
    options: { workMode: 'workers', permissions: 'ask' },
  })
  t.after(() => host.close(conversation))
  await host.turn(conversation)
  const id = store.saveAutomation(conversation, 'Never send', 'current')
  const plan = client.schedulePlan(1, { ready: ['git', 'diff', '--quiet'] })
  const schedule = store.schedules.configure(conversation, id, plan, undefined, 0)
  await tick({ ws, id, conversation, store, schedule, env: r.env, wake() {} }, new AbortController().signal, 60000)
  assert.equal(store.automations(conversation)[0].schedule?.last?.outcome, 'admitted')
  r.git(
    r.cwd,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '--allow-empty',
    '-qm',
    'new head',
  )
  const next = host.send({ conversation, request: 'after', body: 'Next' })
  await assert.rejects(host.turn(conversation), TurnStopped)
  assert.equal(store.automations(conversation)[0].schedule?.last?.detail, 'check base changed')
  await host.turn(conversation)
  assert.equal(host.history(conversation)?.at(-1)?.replyTo, next.input)
  assert.doesNotMatch(fs.readFileSync(turns, 'utf8'), /Never send/)
})

test('a managed timer wakes a fresh Workers chat once and releasing it keeps manual runs available', {
  timeout: 30000,
}, async (t) => {
  const { client, claude, saved, turns, ws } = await workersRuntime(t)
  const { conversation } = await client.send('Hello', {
    agent: claude,
    options: { workMode: 'workers', permissions: 'ask' },
  })
  await until(() => saved.history(conversation)?.length === 2, 'opening reply')
  const id = await client.saveAutomation(conversation, 'Summary', 'new')
  const plan = client.schedulePlan(5, { ready: [process.execPath, '-e', "console.log('not the prompt')"] })
  const status = async () => (await client.automations(conversation))[0].schedule!
  await client.scheduleAutomation(conversation, id, plan)
  t.after(async () => {
    await client.revokeAutomation(conversation, id).catch(() => {})
  })
  const timer = await status()
  assert.equal(timer.online, true)
  const runtime = async () =>
    (await callRuntime({ method: 'runtimeStatus', workspace: ws, args: {} })).value as {
      instance: string
      busy: boolean
    }
  let statusBefore = await runtime()
  for (let i = 0; statusBefore.busy && i < 100; i++) {
    await new Promise((resolve) => setTimeout(resolve, 50))
    statusBefore = await runtime()
  }
  assert.equal(statusBefore.busy, false)
  await callRuntime({ method: 'restartIdle', workspace: ws, args: { instance: statusBefore.instance } })
  assert.notEqual((await runtime()).instance, statusBefore.instance)
  assert.equal((await status()).online, false)
  await client.pauseSchedule(conversation, id, timer.generation)
  const paused = await status()
  assert.equal(paused.online, false)
  assert.equal(paused.paused, true)
  await assert.rejects(client.scheduleAutomation(conversation, id, plan, timer.generation), /Schedule changed/)
  // Move the next slot closer while the host is off. The Runtime's actual timer drives the wake.
  transaction((db) =>
    db.prepare('UPDATE automation_schedules SET next_at=? WHERE automation_id=?').run(Date.now() + 2000, id),
  )
  await client.scheduleAutomation(conversation, id, plan, paused.generation)
  await until(
    () => saved.list().find((row) => row.conversation !== conversation && row.state === 'idle'),
    'scheduled reply',
    Boolean,
    12000,
  )
  const active = await status()
  assert.equal(active.last?.outcome, 'admitted')
  await client.pauseSchedule(conversation, id, active.generation)
  const receipt = await client.runAutomation(conversation, id)
  await until(() => saved.history(receipt.conversation)?.length === 2, 'manual turn')
  const sent = fs
    .readFileSync(turns, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  assert.equal(sent.length, 3)
  assert.match(sent[1], /^Scheduled automation\..*\nSummary$/)
  assert.match(sent[2], /^Manual automation\..*\nSummary$/)
  assert.equal(saved.history(conversation)?.length, 2)
})

test('new chat automation retries share one receipt and distinct requests use independent sessions', async (t) => {
  const { client, claude, saved, turns } = await workersRuntime(t)
  const { conversation } = await client.send('Private original', {
    agent: claude,
    options: { permissions: 'ask', workMode: 'workers' },
  })
  await until(() => saved.history(conversation)?.length === 2, 'original reply')
  // A malformed request must never fall back to reading the original session.
  await assert.rejects(
    client.saveAutomation(conversation, 'Missing target', undefined!),
    /Invalid automation destination/,
  )
  const rule = await client.saveAutomation(conversation, 'Read this project', 'new')
  await client.mode('self')
  const run = (key: string) => client.runAutomation(conversation, rule, key)
  const [a, retry, b] = await Promise.all([run('one'), run('one'), run('two')])
  assert.deepEqual(a, retry)
  assert.equal(new Set([a.conversation, b.conversation, conversation]).size, 3)
  for (const { conversation: target, input } of [a, b]) {
    await until(() => saved.history(target)?.length === 2, 'isolated reply')
    const [first, reply] = saved.history(target)!
    assert.equal(first.id, input)
    assert.equal(first.from, 'automation')
    assert.equal(reply.replyTo, input)
    assert.equal(reply.body, 'Automation report')
    assert.equal(reply.proposal, undefined)
    assert.deepEqual((await client.linked(target)).runs, [])
    assert.equal(saved.list(target)[0].workMode, 'workers')
  }
  const sessions = query((db) => db.prepare('SELECT session FROM conversations').all())!
  assert.equal(sessions.length, 3)
  assert.ok(sessions.every((row) => row.session))
  assert.equal(new Set(sessions.map((row) => row.session)).size, 3)
  assert.equal(saved.history(conversation)?.length, 2)
  const prompts = fs
    .readFileSync(turns, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  assert.equal(prompts.length, 3)
  for (const prompt of prompts.slice(1)) assert.match(prompt, /^Manual automation\..*\nRead this project$/)
})

test('revoking a claimed automation before submission keeps the next human turn deliverable', async (t) => {
  const { ws, claude, turns } = await workersRuntime(t)
  const host = conversationHost(ws, 'owner', claude)
  const store = conversations(ws, 'owner', conversationBinding(claude))
  const { conversation } = host.send({
    request: 'hello',
    body: 'Hello',
    options: { workMode: 'workers', permissions: 'ask' },
  })
  t.after(() => host.close(conversation))
  await host.turn(conversation)
  const id = store.saveAutomation(conversation, 'Never send this', 'current')
  store.runAutomation(conversation, id, 'cancel')
  const next = host.send({ conversation, request: 'next', body: 'Next' })
  // turn claims synchronously and waits for the live session before submitting.
  const pending = host.turn(conversation)
  assert.equal(host.work()[0].phase, 'claimed')
  store.revokeAutomation(conversation, id)
  await assert.rejects(pending, TurnStopped)
  await host.turn(conversation)
  assert.equal(host.history(conversation)?.at(-1)?.replyTo, next.input)
  assert.deepEqual(
    fs
      .readFileSync(turns, 'utf8')
      .trim()
      .split('\n')
      .map((s) => JSON.parse(s)),
    ['Hello', 'Next'],
  )
})

test('the terminal saves, reviews, runs and revokes a manual automation in its Workers chat', {
  skip: !typesKeys,
  timeout: 45000,
}, async (t) => {
  const { r, client, claude, saved, ws } = await workersRuntime(t)
  const { conversation } = await client.send('Hello', {
    agent: claude,
    options: { permissions: 'ask', workMode: 'workers' },
  })
  await until(() => saved.history(conversation)?.length === 2, 'opening reply')
  const screen = openScreen('node "' + cli + '"', 110, 28, {
    cwd: r.cwd,
    env: { ...r.env, TERM: 'xterm' },
  })
  t.after(() => screen.child.kill())
  await screen.see('Ask a question')
  screen.type('/resume\r')
  await screen.see('Open a conversation')
  screen.type('\r')
  await screen.see('/work pretend')
  screen.type('/automation Summarize the decision\r')
  await screen.see('Where should the rule run?')
  screen.type('\r')
  await screen.see('Save manual automation?')
  await screen.see('full session')
  screen.type('2\r')
  await screen.see('Rule saved')
  assert.equal(saved.history(conversation)?.length, 2)
  async function choose() {
    screen.type('/automation\r')
    await screen.see('Automations')
    screen.type('\r')
    await screen.see('Revoke rule')
  }
  await choose()
  screen.type('\r')
  await screen.see('Run automation once?')
  screen.type('\r')
  await screen.see('Ask Fleet anything')
  assert.equal(saved.history(conversation)?.length, 2)
  await choose()
  screen.type('\r')
  await screen.see('Run automation once?')
  screen.type('2\r')
  await screen.see('Automation report')
  await screen.see('Automation · settled')
  screen.type('/schedule 60 {"ready":["git","diff","--quiet"]}\r')
  await screen.see('Choose a rule to schedule')
  screen.type('\r')
  await screen.see('Enable scheduled turns?')
  await screen.see('Every 60 minutes')
  await screen.see('["git","diff","--quiet"]')
  screen.type('2\r')
  await screen.see('Timer enabled')
  await choose()
  await screen.see('Pause timer')
  screen.type('3\r')
  await screen.see('Pause timer?')
  screen.type('2\r')
  await screen.see('Timer paused')
  const [rule] = await client.automations(conversation)
  const timer = rule.schedule!
  assert.equal(timer.paused, true)
  // A different installation shares this profile but has its own Runtime.
  conversations(ws, 'owner', conversationBinding(claude)).schedules.configure(
    conversation,
    rule.id,
    timer,
    timer.generation,
  )
  await choose()
  await screen.see('Another Runtime may still')
  await screen.see('Resume timer')
  await screen.see('Pause timer')
  screen.type('3\r')
  await screen.see('Pause timer?')
  screen.type('2\r')
  await screen.see('Timer paused')
  assert.equal((await client.automations(conversation))[0].schedule?.paused, true)
  await choose()
  await screen.see('Resume timer')
  screen.type('2\r')
  await screen.see('Revoke automation?')
  screen.type('2\r')
  await screen.see('Automation revoked')
  assert.deepEqual(await client.automations(conversation), [])
  assert.equal(saved.history(conversation)?.length, 4)

  screen.type('/automation Summarize the repository\r')
  await screen.see('New chat each time')
  screen.type('5\r')
  await screen.see('Who receives the full answer?')
  screen.type('\r')
  await screen.see('passive card')
  await screen.see('Fresh Claude session')
  screen.type('2\r')
  await screen.see('Rule saved')
  await choose()
  screen.type('\r')
  await screen.see('Run automation once?')
  await screen.see('Fresh Claude session')
  screen.type('2\r')
  await screen.see('queued · /resume to open')
  const target = (await client.automations(conversation))[0].latest!.conversation
  assert.notEqual(target, conversation)
  await until(() => saved.history(target)?.length === 2, 'reply in the new chat')
  await screen.see('Automation result · ' + target.slice(-8))
  assert.equal(saved.history(conversation)?.length, 5)
  await choose()
  screen.type('2\r')
  await screen.see('Revoke automation?')
  await screen.see('open the target chat')
  screen.type('2\r')
  await screen.see('Automation revoked')
  screen.type('/resume\r')
  await screen.see('Open a conversation')
  await screen.see('Automation ' + target.slice(-8))
  screen.type('2\r')
  await screen.see('Summarize the repository')
  await screen.see('Automation report')
  screen.type('/automation Fix the parser\r')
  await screen.see('Where should the rule run?')
  screen.type('3\r')
  await screen.see('Fresh Run at')
  await screen.see('Auto · The agent can run commands')
  screen.type('2\r')
  await screen.see('Rule saved')
  await choose()
  screen.type('\r')
  await screen.see('Run automation once?')
  screen.type('2\r')
  await screen.see('Run started')
  await screen.see('Fix the parser')
  await until(() => saved.linked(target).runs?.at(0)?.state === 'idle', 'autonomous Run')
  r.git(r.cwd, 'remote', 'add', 'origin', 'https://github.com/acme/example.git')
  screen.type('/automation --publish ready Test and publish\r')
  await screen.see('Start work and publish · ready')
  screen.type('\r')
  await screen.see('Publish · acme/example · ready')
  screen.type('2\r')
  await screen.see('Rule saved')
  const publication = (await client.automations(target))[0]
  assert.equal(publication.instruction, 'Test and publish')
  assert.deepEqual(publication.work?.publication, { repo: 'acme/example', mode: 'ready' })
  r.git(r.cwd, 'remote', 'set-url', 'origin', 'https://github.com/acme/another.git')
  await assert.rejects(client.runAutomation(target, publication.id), /repository changed/)
  assert.equal(saved.linked(target).runs?.length, 1)
})

test('the dashboard confirms a linked goal and stays on the original chat', {
  skip: !typesKeys,
  timeout: 30000,
}, async (t) => {
  const { r, finish, turns, started } = setup(t)
  r.stub('codex', agentStub(turns, finish, 'linked'))
  r.git(r.cwd, 'init', '-q')
  r.git(
    r.cwd,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '--allow-empty',
    '-qm',
    'base',
  )
  fs.writeFileSync(finish + '1', '')
  const screen = openScreen('node "' + cli + '"', 110, 28, { cwd: r.cwd, env: { ...r.env, TERM: 'xterm' } })
  t.after(() => screen.child.kill())
  await screen.see('Ask a question')
  screen.type('Hello\r')
  await screen.see('Agent permissions for new chats')
  screen.type('\r')
  await screen.see('Re: Hello')
  screen.type('/work First goal ' + 'word '.repeat(745) + 'Final clause\r')
  await screen.see('page 1')
  screen.type('2\r')
  await screen.see('page 2')
  screen.type('2\r')
  await screen.see('Final clause')
  screen.type('\r')
  await screen.see('Ask Fleet anything')
  assert.deepEqual(r.call('list'), [])
  screen.type('/work Second goal\r')
  await screen.see('Second goal')
  screen.type('2\r')
  await screen.see('Work started', 5000)
  await screen.see('Second goal')
  assert.equal(r.call('list').length, 1)
  fs.writeFileSync(finish + '2', '')
  screen.type('Still here\r')
  await screen.see('Re: Still here')
  await until(() => started().length === 3, 'the linked leader starts without opening its Run')
  const leader = started().find((turn) => turn.pid !== started()[0].pid)!
  assert.match(leader.prompt, /Second goal/)
  assert.match(leader.prompt, /ask --owner/)
  assert.doesNotMatch(leader.prompt, /First goal|Still here|Hello/)
  await screen.see('idle')
})

test('Device model selection follows the explicit Self policy and cannot upgrade a text-only Pi draft', async (t) => {
  const { r, ws } = setup(t)
  const { deviceRegistry } = await import('../src/devices/registry.ts')
  const { scope } = await import('../src/devices/scope.ts')
  const { sourceOf } = await import('../src/devices/source.ts')
  const { deviceCatalog } = await import('../src/runtime/conversations/device-catalog.ts')
  const repo = deviceRegistry(ws)
  const origin = 'https://example.test'
  const target = { origin, page: origin, host: repo.initialize(), workspace: scope(ws, origin) }
  const policy = { mode: 'self' as const, permissions: 'auto' as const, vendors: ['google', 'openai'] }
  const source = sourceOf(repo.issue(target, ['chat', 'create'], policy).grant)
  r.stub('claude', '')
  r.stub('codex', "console.log(JSON.stringify({models:[{visibility:'list',slug:'gpt-test'}]}))")
  r.stub(
    'pi',
    `if(process.argv.includes('--help')) {
  for (const flag of ['--tools','--list-models','--session-id','--no-tools','--no-extensions','--no-mcp','--no-skills','--no-prompt-templates','--no-themes','--no-context-files','--no-approve']) console.log(flag+'  help')
  } else console.log('provider model context\\nopenai first 10\\nother second 20')`,
  )
  const probe = path.join(r.tmp, 'agy-queried')
  r.stub(
    'agy',
    `require('node:fs').writeFileSync(${JSON.stringify(probe)}, 'yes')
  console.log('gemini-test\\tGemini Test')`,
  )
  const catalog = deviceCatalog(
    ws.root,
    r.env,
    source,
    { mode: 'self', settings: { chatPermissions: 'auto' } },
    new AbortController().signal,
  )
  assert.ok(catalog.tools().find((entry) => entry.tool === 'agy')?.installed)
  const codexOnly = await catalog.list(true, 'codex')
  assert.deepEqual(
    codexOnly.agents.map((agent) => agent.tool),
    ['codex'],
  )
  assert.equal(fs.existsSync(probe), false)
  const { agents, blocked } = await catalog.list(true)
  assert.equal(fs.existsSync(probe), true)
  assert.deepEqual(
    agents.map((row) => [row.tool, row.models]),
    [
      ['codex', ['gpt-test']],
      ['agy', ['gemini-test']],
      ['pi', ['first']],
    ],
  )
  assert.deepEqual(blocked, [{ tool: 'claude', reason: 'policy' }])
  assert.equal((await catalog.select({ agent: 'agy', model: 'gemini-test' })).vendor, 'google')
  assert.equal((await catalog.select({ agent: 'codex', model: 'gpt-test' })).vendor, 'openai')
  await assert.rejects(catalog.select({ agent: 'agy', model: 'gemini-unknown' }), /Invalid model/)
  const pi = { agent: 'pi', provider: 'openai', model: 'first' }
  assert.deepEqual(
    agents.map((a) => a.modes),
    [
      ['ask', 'edit', 'auto'],
      ['ask', 'plan', 'edit', 'auto'],
      ['text', 'read', 'edit', 'auto'],
    ],
  )
  const { invocation } = await import('../src/agents/agents.ts')
  const { savedRoute } = await import('../src/runtime/conversations/conversation.ts')
  const { canSend } = await import('../src/runtime/conversations/access.ts')
  for (const execution of ['text', 'read', 'edit', 'auto'] as const) {
    const selected = await catalog.select({ ...pi, execution })
    const pinned = savedRoute(conversationBinding(selected).route)
    const { argv } = invocation(pinned, undefined, false, execution === 'auto')
    assert.equal(argv.includes('--no-tools'), execution === 'text')
    assert.ok(argv.includes('--no-mcp'))
    if (execution === 'auto') assert.equal(argv[argv.indexOf('--tools') + 1], 'read,grep,find,ls,edit,write,bash')
    if (execution === 'read' || execution === 'edit') {
      assert.equal(
        argv[argv.indexOf('--tools') + 1],
        execution === 'edit' ? 'read,grep,find,ls,edit,write' : 'read,grep,find,ls',
      )
      assert.equal(
        canSend(source, pinned, { mode: 'self', auto: false, settings: { chatPermissions: 'ask' } }),
        execution === 'read',
      )
    }
  }
  await assert.rejects(catalog.select({ ...pi, execution: 'ask' }), /Device policy/)
  const ask = deviceCatalog(
    ws.root,
    r.env,
    { ...source, policy: { ...policy, permissions: 'ask' } },
    { mode: 'self', settings: { chatPermissions: 'ask' } },
    new AbortController().signal,
  )
  assert.deepEqual(
    (await ask.list(true)).agents.map((row) => row.modes),
    [['ask'], ['ask', 'plan'], ['text', 'read']],
  )
  await assert.rejects(ask.select({ agent: 'codex', execution: 'auto' }), /Device policy/)
  await assert.rejects(ask.select({ ...pi, execution: 'edit' }), /Device policy/)
})

test('the host rechecks the pinned scope and device at claim without starting a local turn', async (t) => {
  const { ws, agent, prompts, finish, saved } = setup(t)
  const { deviceRegistry } = await import('../src/devices/registry.ts')
  const { scope } = await import('../src/devices/scope.ts')
  const { sourceOf, requestKey } = await import('../src/devices/source.ts')
  const { canSend, authorizeDevice } = await import('../src/runtime/conversations/access.ts')
  const { update } = await import('../src/store/settings.ts')
  const repo = deviceRegistry(ws)
  const origin = 'https://example.test'
  const target = { origin, page: origin, host: repo.initialize(), workspace: scope(ws, origin) }
  const policy = { mode: 'self' as const, permissions: 'auto' as const, vendors: [agent.vendor] }
  const { grant, token } = repo.issue(target, ['chat', 'create'], policy)
  const ordinary = sourceOf(repo.issue(target, ['chat', 'create']).grant)
  assert.equal(canSend(ordinary, agent, { mode: 'self', auto: true, settings: { chatPermissions: 'auto' } }), false)
  assert.equal(canSend(ordinary, agent, { mode: 'self', auto: false, settings: {} }), false)
  const phoneAgent = { ...agent, deviceMode: 'auto' as const }
  const execution = { mode: 'self' as const, auto: true, settings: { chatPermissions: 'ask' as const } }
  assert.equal(canSend(ordinary, phoneAgent, execution), true)
  assert.equal(canSend(sourceOf(repo.issue(target, ['chat']).grant), phoneAgent, execution), false)
  assert.equal(canSend(ordinary, phoneAgent, { ...execution, mode: 'workers' }), false)
  assert.equal(canSend(ordinary, phoneAgent, { ...execution, auto: false }), false)
  let source = sourceOf(authorizeDevice(ws, grant, 'chat'))
  const store = conversations(ws, 'owner', conversationBinding(agent))
  const send = (conversation?: string) =>
    store.send(
      {
        conversation,
        request: requestKey(source, crypto.randomUUID()),
        body: 'Approved',
        ...(!conversation ? { options: { permissions: 'auto' as const } } : {}),
      },
      source,
    )
  const { conversation } = send()
  const host = conversationHost(ws, 'owner', agent, () => true)
  t.after(() => host.close(conversation))
  const fresh = repo.renew(grant, token)
  assert.throws(() => authorizeDevice(ws, grant, 'read'), /denied/)
  assert.equal(authorizeDevice(ws, fresh.grant, 'read').id, grant.id)
  assert.equal(await host.turn(conversation), undefined)
  assert.deepEqual(prompts(), [])
  update((s) => {
    s.chatPermissions = 'auto'
  })
  fs.writeFileSync(finish + '1', '')
  assert.ok(await host.turn(conversation))
  assert.throws(() => send(conversation), /denied/)
  source = sourceOf(fresh.grant)
  send(conversation)
  repo.revoke(grant.id)
  assert.equal(await host.turn(conversation), undefined)
  assert.equal(saved.history(conversation)?.at(-1)?.phase, 'abandoned')
  store.send({ conversation, request: 'local', body: 'Local' })
  assert.equal(await host.turn(conversation), undefined)
  assert.deepEqual(prompts(), ['Approved'])
})

test('Device RPC persists the first reply without a viewer, shares one approval and rejects stale revisions', async (t) => {
  const { r, ws, saved } = setup(t)
  const { deviceRegistry } = await import('../src/devices/registry.ts')
  const { scope } = await import('../src/devices/scope.ts')
  const file = path.join(r.tmp, 'requests')
  r.stub(
    'claude',
    `const args=process.argv, send=v=>console.log(JSON.stringify(v))
 const session_id=args[args.indexOf(args.includes('--resume')?'--resume':'--session-id')+1]
 if(!args.includes('--strict-mcp-config')||args[args.indexOf('--setting-sources')+1]!==''||args.includes('bypassPermissions'))process.exit(3)
 require('readline').createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line)
 if(m.type==='control_request')return send({type:'control_response',response:{subtype:'success'}})
 if(m.type==='control_response')return send({type:'result',session_id,result:m.response.response.behavior})
 require('fs').appendFileSync(${JSON.stringify(file)},m.message.content+'\\n')
 send({type:'system',subtype:'init',session_id})
 send({type:'control_request',request_id:'tool',request:{subtype:'can_use_tool',tool_name:'Bash',input:{command:'pwd'}}})
 })`,
  )
  const repo = deviceRegistry(ws)
  const origin = 'https://example.test'
  const target = { origin, page: origin, host: repo.initialize(), workspace: scope(ws, origin) }
  const all = repo.issue(target, ['read', 'chat', 'create', 'decision', 'stop'])
  const status = repo.issue(target, [])
  const approval = repo.issue(target, ['read', 'approval'])
  const call = async (grant: typeof all.grant, action: import('../src/runtime/conversations/device.ts').DeviceAction) =>
    (
      await callRuntime({
        method: 'conversation',
        workspace: ws,
        wakeEnv: process.env,
        args: { op: 'device', grant, action },
      })
    ).value
  await assert.rejects(call(status.grant, { op: 'list' }), /denied/)
  const requestId = crypto.randomUUID()
  const first = { op: 'create' as const, requestId, agent: 'claude', body: 'Ready?' }
  await assert.rejects(call(approval.grant, first), /denied/)
  const provision = { ...first, workspace: 'sibling', members: ['web'] }
  await assert.rejects(call(all.grant, provision), /Unexpected Device action field/)
  assert.equal(await call(all.grant, { op: 'receipt', requestId }), null)
  await assert.rejects(call(all.grant, { ...first, agent: 'codex', execution: 'text' }), /compatible|supports/)
  const receipt = (await call(all.grant, first)) as { conversation: string; input: string }
  const { conversation } = receipt
  const next = repo.renew(all.grant, all.token)
  await assert.rejects(call(all.grant, { op: 'receipt', requestId }), /denied/)
  assert.deepEqual(await call(next.grant, { op: 'receipt', requestId }), receipt)
  assert.deepEqual(await call(next.grant, first), receipt)
  await assert.rejects(call(next.grant, { ...first, body: 'Changed' }), /Request changed/)
  const history = async () =>
    (await call(approval.grant, { op: 'history', conversation })) as { stream?: LiveStreamState }
  async function offer() {
    for (let i = 0; i < 100; i++) {
      const stream = (await history()).stream
      if (stream?.permission && stream.turnId) return { permission: stream.permission, turnId: stream.turnId }
      await new Promise((resolve) => setTimeout(resolve, 40))
    }
    assert.fail('Missing permission request')
  }
  const stream = await offer()
  for (const op of ['history', 'preview'] as const) {
    const result = await call(next.grant, { op, conversation })
    const view = (op === 'preview' ? (result as { snapshot: unknown }).snapshot : result) as {
      stream: LiveStreamState & { needsApproval: boolean }
    }
    assert.equal(view.stream.permission, undefined)
    assert.equal(view.stream.needsApproval, true)
  }
  const answer = {
    op: 'answer' as const,
    attempt: stream.turnId,
    conversation,
    request: stream.permission.id,
    choice: 0,
  }
  await assert.rejects(call(next.grant, answer), /denied/)
  assert.equal(await call(approval.grant, { ...answer, attempt: 'older' }), false)
  assert.equal(await call(approval.grant, answer), true)
  assert.equal(await call(approval.grant, answer), false)
  await until(() => saved.history(conversation)?.at(-1)?.body === 'allow', 'single answer', Boolean, 5000)
  assert.equal(fs.readFileSync(file, 'utf8'), 'Ready?\n')
  assert.equal(saved.history(conversation)?.length, 2)
  assert.ok(!JSON.stringify(await call(approval.grant, { op: 'list' })).includes(r.tmp))

  await call(next.grant, { op: 'send', conversation, requestId: crypto.randomUUID(), body: 'Again?' })
  const pending = await offer()
  repo.revoke(next.grant.id)
  await call(approval.grant, { ...answer, attempt: pending.turnId, request: pending.permission.id })
  await until(() => saved.history(conversation)?.at(-1)?.body === 'deny', 'revoked input refused', Boolean, 5000)
})

test('an authorized Workers reply starts exactly one linked Auto Run without a viewer', async (t) => {
  const { ws, saved, flags } = await workersRuntime(t)
  const { deviceRegistry } = await import('../src/devices/registry.ts')
  const { scope } = await import('../src/devices/scope.ts')
  const { update } = await import('../src/store/settings.ts')
  const { delegateProposal } = await import('../src/runtime/jobs/delegation.ts')
  update((profile) => {
    profile.chatPermissions = 'auto'
  })
  const repo = deviceRegistry(ws)
  const origin = 'https://example.test'
  const target = { origin, page: origin, host: repo.initialize(), workspace: scope(ws, origin) }
  const trusted = repo.issue(target, ['chat', 'create'], {
    mode: 'workers',
    permissions: 'auto',
    vendors: ['anthropic'],
  })
  const ordinary = repo.issue(target, ['chat', 'create'])
  const device = async (action: import('../src/runtime/conversations/device.ts').DeviceAction) =>
    (
      await callRuntime({
        method: 'conversation',
        workspace: ws,
        wakeEnv: process.env,
        args: { op: 'device', grant: ordinary.grant, action },
      })
    ).value
  const bot = crypto.randomUUID()
  await device({ op: 'createBot', agent: 'claude', execution: 'ask', name: 'Guide', role: 'Guide the user', id: bot })
  const { bots } = (await device({ op: 'agents', options: true })) as { bots: { agent: { execution: string } }[] }
  assert.equal(bots[0].agent.execution, 'ask')
  const send = async (grant: typeof trusted.grant, body: string) => {
    const action = { op: 'create' as const, agent: 'claude', body, requestId: crypto.randomUUID() }
    const { value } = await callRuntime({
      method: 'conversation',
      workspace: ws,
      wakeEnv: process.env,
      args: { op: 'device', grant, action },
    })
    const { conversation, input } = value as { conversation: string; input: string }
    const reply = await until(
      () => saved.history(conversation)?.find((i) => i.from === 'agent'),
      'Workers reply',
      Boolean,
      5000,
    )
    assert.equal(reply?.replyTo, input)
    return { conversation, reply: reply! }
  }
  const denied = await send(ordinary.grant, 'Edit')
  assert.ok(denied.reply.proposal)
  assert.equal(await delegateProposal(ws.root, denied.conversation, denied.reply.id, process.env), undefined)
  const plain = await send(trusted.grant, 'Answer')
  assert.equal(await delegateProposal(ws.root, plain.conversation, plain.reply.id, process.env), undefined)
  const { conversation, reply } = await send(trusted.grant, 'Edit')
  assert.ok(reply.proposal)
  await until(() => saved.history(conversation)?.some((i) => i.from === 'work'), 'linked Run', Boolean, 5000)
  const proposal = saved.proposal(conversation, reply.id)!
  assert.ok(proposal.run)
  assert.equal(proposal.goal, 'Add validation')
  await until(() => fs.existsSync(flags + '.leaders'), 'leader without a viewer', Boolean, 10000)
  assert.equal(await delegateProposal(ws.root, conversation, reply.id, process.env), proposal.run)
  assert.equal(saved.history(conversation)?.filter((i) => i.from === 'work').length, 1)
  assert.equal(
    fs
      .readFileSync(flags + '.leaders', 'utf8')
      .trim()
      .split('\n').length,
    1,
  )
  repo.revoke(trusted.grant.id)
  await assert.rejects(delegateProposal(ws.root, conversation, reply.id, process.env), /access/)
})

test('Jobs recovers remote queue heads without a viewer and stops at local or revoked input', async (t) => {
  const { ws, agent, prompts, finish, saved } = setup(t)
  const { deviceRegistry } = await import('../src/devices/registry.ts')
  const { scope } = await import('../src/devices/scope.ts')
  const { sourceOf, requestKey } = await import('../src/devices/source.ts')
  const { update } = await import('../src/store/settings.ts')
  const repo = deviceRegistry(ws)
  const origin = 'https://example.test'
  const target = { origin, page: origin, host: repo.initialize(), workspace: scope(ws, origin) }
  const issue = () =>
    repo.issue(target, ['chat', 'create'], { mode: 'self', permissions: 'auto', vendors: [agent.vendor] }).grant
  const grant = issue()
  const revoked = issue()
  const recover = async () =>
    (
      await callRuntime({
        method: 'conversation',
        workspace: ws,
        wakeEnv: process.env,
        args: { op: 'recoverDevices', grant },
      })
    ).value
  assert.deepEqual(await recover(), { waiting: 0, started: 0, held: 0, live: 0 })
  update((s) => {
    s.chatPermissions = 'auto'
  })
  const store = conversations(ws, 'owner', conversationBinding(agent))
  const send = (body: string, conversation?: string, ref = grant) =>
    store.send(
      {
        conversation,
        request: requestKey(ref, crypto.randomUUID()),
        body,
        ...(!conversation ? { options: { permissions: 'auto' as const } } : {}),
      },
      sourceOf(ref),
    )
  const a = send('first')
  store.send({ conversation: a.conversation, body: 'local', request: 'local' })
  send('behind local', a.conversation)
  const b = store.send({ request: 'first-local', body: 'local first', options: { permissions: 'auto' } })
  send('also behind local', b.conversation)
  const c = send('revoked', undefined, revoked)
  repo.revoke(revoked.id)
  await recover()
  await until(() => prompts().length === 1, 'recovered remote input', Boolean, 6000)
  await recover()
  fs.writeFileSync(finish + '1', '')
  await until(() => saved.history(a.conversation)?.at(-1)?.from === 'agent', 'remote reply', Boolean, 5000)
  await until(() => saved.history(c.conversation)?.[0].phase === 'abandoned', 'denied pending input', Boolean, 5000)
  assert.deepEqual(await recover(), { waiting: 2, started: 0, held: 0, live: 0 })
  assert.deepEqual(prompts(), ['first'])
})

test('Server coalesces admitted writes after Runtime loss and stops tracking once the queue drains', async (t) => {
  const { r, ws, agent, saved, finish, prompts, leaves } = setup(t)
  const { deviceRegistry } = await import('../src/devices/registry.ts')
  const { scope } = await import('../src/devices/scope.ts')
  const { requestKey, sourceOf } = await import('../src/devices/source.ts')
  const { monitorRecovery } = await import('../src/server/recovery.ts')
  const { update } = await import('../src/store/settings.ts')
  update((p) => {
    p.chatPermissions = 'auto'
  })
  const repo = deviceRegistry(ws)
  const origin = 'https://example.test'
  const { grant } = repo.issue(
    { host: repo.initialize(), workspace: scope(ws, origin), origin, page: origin },
    ['chat', 'create'],
    { permissions: 'auto', mode: 'self', vendors: [agent.vendor] },
  )
  const { socket } = endpoint()
  const runtime = spawn(process.execPath, [fileURLToPath(new URL('../src/runtime/runtime.ts', import.meta.url))], {
    cwd: r.cwd,
    env: r.env,
    stdio: 'ignore',
  })
  t.after(() => {
    runtime.kill()
  })
  await until(() => fs.existsSync(socket), 'test Runtime')
  const store = conversations(ws, 'owner', conversationBinding(agent))
  const { conversation } = store.send(
    { body: 'Admitted', request: requestKey(grant, crypto.randomUUID()), options: { permissions: 'auto' } },
    sourceOf(grant),
  )
  const answered = () => saved.history(conversation)?.at(-1)?.body === 'Re: Admitted'
  let probes = 0
  let checkedAfterReply = false
  const watcher = monitorRecovery(
    ws,
    () => {
      probes++
      checkedAfterReply ||= answered()
      return grant
    },
    () => true,
  )
  t.after(() => watcher.close())
  for (let n = 0; n < 20; n++) watcher.track()
  runtime.kill('SIGKILL')
  fs.writeFileSync(finish + '1', '')
  await until(answered, 'recovered missed wake', Boolean, 8000)
  await leaves(0, 'host done')
  // A busy host can still be answering when the second probe starts.
  await until(() => checkedAfterReply && probes >= 2, 'probe after the queue drains', Boolean, 8000)
  const count = probes
  await new Promise((resolve) => setTimeout(resolve, 1350))
  assert.ok(count <= 4)
  assert.equal(probes, count)
  assert.deepEqual(prompts(), ['Admitted'])
})

test('Git Devices cannot list, stream or operate a Conversation saved before git init', async (t) => {
  const r = testFolder(t)
  const folder = workspace(r.cwd)
  const initial = conversations(folder, 'owner')
  const { conversation, input } = initial.send({ request: 'before', body: 'folder private' })
  r.git(r.cwd, 'init', '-q')
  const ws = workspace(r.cwd)
  const local = conversations(ws, 'owner')
  const current = local.send({ request: 'after', body: 'Git chat' })
  assert.equal(local.list().length, 2)
  const { deviceRegistry } = await import('../src/devices/registry.ts')
  const { scope } = await import('../src/devices/scope.ts')
  const devices = deviceRegistry(ws)
  const origin = 'https://example.test'
  const { grant } = devices.issue({ origin, page: origin, host: devices.initialize(), workspace: scope(ws, origin) }, [
    'read',
    'chat',
    'stop',
  ])
  const call = async (action: import('../src/runtime/conversations/device.ts').DeviceAction) =>
    (
      await callRuntime({
        method: 'conversation',
        workspace: ws,
        wakeEnv: r.env,
        args: { op: 'device', grant, action },
      })
    ).value
  const rows = (await call({ op: 'list' })) as { conversation: string }[]
  assert.deepEqual(
    rows.map((row) => row.conversation),
    [current.conversation],
  )
  assert.match(JSON.stringify(await call({ op: 'history', conversation: current.conversation })), /Git chat/)
  await assert.rejects(call({ op: 'history', conversation }), /Unknown conversation/)
  await assert.rejects(call({ op: 'preview', conversation }), /Unknown conversation/)
  await assert.rejects(call({ op: 'markRead', conversation, item: input }), /Unknown conversation/)
  await assert.rejects(call({ op: 'stop', conversation, attempt: 'stale' }), /Unknown conversation/)
  await assert.rejects(
    call({ op: 'send', conversation, requestId: crypto.randomUUID(), body: 'wrong' }),
    /Unknown conversation/,
  )
  assert.deepEqual(
    local.history(conversation)?.map((item) => item.body),
    ['folder private'],
  )
})

test('workspace sessions keep two busy Codex conversations and their late replies on distinct roots', {
  skip: !typesKeys,
  timeout: 45000,
}, async (t) => {
  const { r, client, agent, finish, started, saved } = setup(t)
  const sibling = path.join(r.tmp, 'sibling')
  fs.mkdirSync(sibling)
  const other = conversationClient(workspace(sibling))
  const a = await client.send('alpha request', { agent }, 'alpha')
  const b = await other.send('beta request', { agent }, 'beta')
  await until(() => started().length === 2, 'two native turns')
  const identities = () => query((db) => db.prepare('SELECT id,session FROM conversations ORDER BY id').all())!
  const before = identities()
  assert.equal(new Set(before.map((row) => row.session)).size, 2)
  const screen = openScreen('node "' + cli + '"', 128, 28, {
    cwd: r.cwd,
    env: { ...r.env, TERM: 'xterm', NO_COLOR: '1' },
  })
  t.after(() => screen.child.kill())
  await screen.see('Ask Fleet anything')
  screen.type('/workspace\r')
  await screen.see('Workspaces')
  screen.type('\t')
  const sessions = await screen.see('codex · alpha request')
  assert.match(sessions, /codex · beta request/)
  screen.type('alpha\r')
  await screen.see('❯ alpha request')
  screen.type('alpha draft\x18w')
  await screen.see('Workspaces')
  screen.type('\t')
  await screen.see('codex · beta request')
  screen.type('beta\r')
  assert.doesNotMatch(await screen.see('❯ beta request'), /alpha draft/)
  screen.type('beta draft')
  fs.writeFileSync(finish + '1', '')
  assert.doesNotMatch(await screen.see('Re: beta request'), /alpha request/)
  await until(() => saved.history(a.conversation)?.some((item) => item.from === 'agent'), 'the offscreen reply')
  screen.type('\x18w')
  await screen.see('Workspaces')
  screen.type('repo\r')
  assert.match(await screen.see('alpha draft'), /Re: alpha request/)
  screen.type('\x18w')
  await screen.see('Workspaces')
  screen.type('sibling\r')
  assert.match(await screen.see('beta draft'), /Re: beta request/)
  assert.equal((await other.summary(b.conversation))?.title, 'beta request')
  assert.deepEqual(identities(), before)
  assert.equal(started().length, 2)
  screen.type('\x03\x04')
  assert.equal(await screen.exited, 0)
})

test('after git init the local picker opens the original folder Conversation with its own draft', {
  skip: !typesKeys,
  timeout: 35000,
}, async (t) => {
  const { r, client, agent, finish, saved } = setup(t)
  fs.writeFileSync(finish + '1', '')
  const { conversation } = await client.send('folder question', { agent }, 'original')
  await until(() => saved.history(conversation)?.some((item) => item.from === 'agent'), 'first folder answer')
  r.git(r.cwd, 'init', '-q')
  const screen = openScreen('node "' + cli + '"', 120, 28, {
    cwd: r.cwd,
    env: { ...r.env, TERM: 'xterm', NO_COLOR: '1' },
  })
  t.after(() => screen.child.kill())
  await screen.see('Ask Fleet anything')
  screen.type('/resume\r')
  assert.match(await screen.see('Open a conversation'), /folder question.*Folder/)
  screen.type('\r')
  await screen.see('Re: folder question')
  screen.type('only here')
  await screen.see('only here')
  screen.type('\x03\x04')
  assert.equal(await screen.exited, 0)
  assert.equal(saved.list().length, 1)
})
