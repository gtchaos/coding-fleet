// Offline B1 diagnostic. Run with Node directly, outside the test suite.
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { on } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { confirm, post } from '../src/runtime/orchestration/protocol.ts'
import { conversations } from '../src/store/db/conversations.ts'
import { databaseFile, query, retainConnections, schemaVersion } from '../src/store/db/orchestration-connection.ts'
import { managedLeader, edit, read } from '../src/store/store.ts'
import { workspace } from '../src/store/workspace.ts'
import { diagnosticRepo } from '../tests/helpers.ts'

const samples = 50
const modes = ['idle', 'pending', 'all', 'leader']
const p95 = (values: number[]) => values.sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1]
const written = () =>
  process.platform === 'linux' ? Number(fs.readFileSync('/proc/self/io', 'utf8').match(/^wchar: (\d+)/m)?.[1]) : NaN

function writer(dir: string) {
  process.on('disconnect', retainConnections())
  // Signal after acquiring the writer, so a slow snapshot read outside the
  // transaction cannot make chat latency look better by reducing overlap.
  const exec = DatabaseSync.prototype.exec
  let start = 0
  let held = 0
  let committed = 0
  DatabaseSync.prototype.exec = function (sql) {
    exec.call(this, sql)
    if (sql === 'BEGIN IMMEDIATE') {
      start = performance.now()
      process.send!('locked')
    }
    if (sql === 'COMMIT' && start) {
      committed = Number(process.hrtime.bigint())
      held = performance.now() - start
      start = 0
    }
  }
  process.on('message', ({ mode, i }: { mode: string; i: number }) => {
    const before = written()
    const begin = performance.now()
    edit(
      dir,
      (s) => {
        if (mode === 'leader') managedLeader(s).attempts.at(-1)!.tokens = i + 1
        else s.tasks[0].goal = 'Updated ' + i
      },
      mode === 'pending' ? 'pending' : undefined,
    )
    process.send!({ held, committed, edit: performance.now() - begin, bytes: written() - before })
  })
}

if (process.send && process.argv[2] === 'writer') writer(process.argv[3])
else
  test('chat sends during long Run edits', { timeout: 120000 }, async (t) => {
    const r = diagnosticRepo(t)
    assert.equal(databaseFile(), path.join(r.tmp, '.coding-fleet', 'orchestration.db'))
    const release = retainConnections()
    console.log({
      cpu: os.cpus()[0].model,
      cpus: os.availableParallelism(),
      ram: os.totalmem(),
      node: process.version,
      sqlite: process.versions.sqlite,
      schemaVersion,
      samples,
    })
    r.init()
    const dir = path.join(r.cwd, '.git/fleet-node/demo')
    edit(dir, (s) => {
      s.leader = {
        state: 'idle',
        id: 'leader',
        goal: 'Measure sends',
        agent: { tool: 'codex', provider: 'openai', vendor: 'openai' },
        attempts: Array.from({ length: 1024 }, (_, i) => ({
          id: 'turn-' + i,
          state: 'passed',
          answer: 'x'.repeat(4096),
        })),
      }
      for (let i = 0; i < 1000; i++) confirm(post(s, 'user', 'leader', 'hello ' + i), 'leader')
    })
    const chat = conversations(workspace(r.cwd), 'owner')
    const { conversation } = chat.send({ request: 'seed', body: 'seed' })
    const child = fork(new URL(import.meta.url), ['writer', dir], { env: r.env })
    const messages = on(child, 'message', { close: ['exit'], signal: t.signal })
    async function receive() {
      const result = await messages.next()
      assert.ok(!result.done, 'Run writer exited before reporting its edit')
      return result.value[0]
    }
    try {
      for (const mode of modes) {
        const send: number[] = [],
          lock: number[] = [],
          edits: number[] = []
        let bytes = 0
        let overlaps = 0
        for (let i = 0; i < samples; i++) {
          const input = { conversation, request: mode + i, body: mode + i }
          if (mode !== 'idle') {
            child.send({ mode, i })
            assert.equal(await receive(), 'locked')
          }
          const sent = Number(process.hrtime.bigint())
          const start = performance.now()
          const receipt = chat.send(input)
          send.push(performance.now() - start)
          if (mode !== 'idle') {
            const result = await receive()
            if (sent < result.committed) overlaps++
            lock.push(result.held)
            edits.push(result.edit)
            bytes += result.bytes
          }
          assert.deepEqual(chat.send(input), receipt)
        }
        console.log(mode, {
          overlaps,
          sendP95: p95(send),
          lockP95: p95(lock),
          editP95: p95(edits),
          meanWchar: bytes / samples,
        })
      }
      const state = read(dir)
      assert.ok(state.leader)
      assert.equal(state.leader.attempts.length, 1024)
      assert.equal(state.leader.attempts.at(-1)?.tokens, samples)
      assert.equal(state.mail.length, 1000)
      assert.equal(
        query((db) => db.prepare('SELECT count(*) n FROM conversation_items').get()?.n),
        samples * modes.length + 1,
      )
    } finally {
      if (child.connected) child.disconnect()
      release()
    }
  })
