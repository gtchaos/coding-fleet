import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import type { Fields, Fleet, Run, Tool } from '../types.ts'
import { adapters } from '../agents/adapters.ts'
import { toolLabel } from '../agents/claude.ts'
import { need } from '../governance/git.ts'
import { read, task } from '../store/store.ts'
import { clean } from '../tui/format.ts'

function attempt(dir: string, name: string) {
  const s = read(dir)
  const owner = name === 'review' ? s.audits.at(-1) : name === 'leader' ? s.leader : task(s, name)
  const run: Run | undefined = name === 'review' ? owner?.run : owner?.runs.at(-1)
  need(run?.log, 'No managed log')
  return { run, running: owner.state === 'running', pid: run.owner ?? owner.owner }
}

function describe(line: string, run: Run) {
  try {
    const e = JSON.parse(line)
    const event = run.acp ? e : adapters[run.agent?.tool as Tool]?.event?.(e)
    const label = e.type ?? e.event ?? (event?.ok === true ? 'completed' : event?.ok === false ? 'failed' : 'update')
    const cmd =
      e.item?.type === 'command_execution' && typeof e.item.command === 'string' ? '$ ' + e.item.command : undefined
    const body =
      event?.answer ?? event?.delta ?? event?.error?.message ?? event?.error ?? cmd ?? e.item?.type ?? event?.sid
    return [label, typeof body === 'string' ? body : ''].join(' ').trim()
  } catch {
    return '[incomplete or invalid event omitted]'
  }
}

function unwrapShell(cmd: string) {
  const m = /^\/(?:usr\/)?bin\/(?:z|ba)?sh\s+-[a-z]*c\s+(['"])([\s\S]*)\1$/.exec(cmd.trim())
  return m ? m[2] : cmd.trim()
}

interface Step {
  tool: boolean
  line: string
  result?: string
}
// Give a reason without copying arbitrary tool output (which can contain credentials) into chat.
function summary(code: unknown, failed: boolean, output: unknown) {
  const exit = Number.isSafeInteger(code) && code !== 0 ? 'exit ' + code : ''
  if (!failed && !exit) return 'ok'
  if (Array.isArray(output))
    output = output
      .filter((b) => typeof b?.text === 'string')
      .map((b) => b.text)
      .join(' ')
  const text = typeof output === 'string' ? output : ''
  const reason =
    /permission denied|operation not permitted|command not found|no such file or directory|timed out|connection refused|module not found|syntax error|assertionerror|cancelled/i.exec(
      text,
    )?.[0]
  return [exit || 'failed', reason].filter(Boolean).join(' · ')
}
export interface TokenUsage {
  scope: 'session' | 'turn' | 'last'
  total: number
  input?: number
  output?: number
  read?: number
  write?: number
  hit?: number
  window?: number
  used?: number
}
const count = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0
// Pi and Claude report cache separately. Codex includes cache reads in input.
function snapshot(u: Fields | undefined, scope: TokenUsage['scope']): TokenUsage | undefined {
  if (!u) return
  const input = u.inputTokens ?? u.input_tokens ?? u.input,
    output = u.outputTokens ?? u.output_tokens ?? u.output
  const cached = u.cachedInputTokens ?? u.cached_input_tokens
  const read = cached ?? u.cacheRead ?? u.cache_read_input_tokens ?? 0,
    write = u.cacheWrite ?? u.cache_creation_input_tokens ?? 0
  const total = u.totalTokens ?? u.total_tokens ?? u.total
  if (![input, output, read, write].every(count) || (cached != null && read > input))
    return count(total) ? { scope, total } : undefined
  const fresh = cached == null ? input : input - read
  const prompt = fresh + read + write
  if (!count(prompt + output)) return
  return {
    scope,
    total: count(total) ? total : prompt + output,
    input: fresh,
    output,
    read,
    write,
    hit: scope === 'last' && prompt && (read || write) ? (100 * read) / prompt : undefined,
  }
}
// Replace cumulative snapshots. Only Pi message_end reports a separate usage per model call.
function usage(history: History, e: Fields) {
  if (e.method === 'thread/tokenUsage/updated') {
    const reported = e.params?.tokenUsage
    const last = snapshot(reported?.last ?? e.params?.usage, 'last')
    const total = snapshot(reported?.total, 'session')
    history.tokens = last?.total
    const stats = total ?? last
    if (stats)
      history.stats = {
        ...stats,
        hit: last?.hit,
        used: last?.total,
        window: count(reported?.modelContextWindow) ? reported.modelContextWindow : undefined,
      }
    return
  }
  if (e.type === 'turn.completed' || e.type === 'result') {
    const turn = snapshot(e.usage, 'turn')
    if (turn) history.stats = { ...turn, hit: history.stats?.hit }
    return
  }
  if (e.type === 'message_end' && e.message?.role === 'assistant') {
    const last = snapshot(e.message.usage, 'last')
    if (!last) return
    history.tokens = last.total
    const prev = history.stats
    const turn: TokenUsage = { ...last, scope: 'turn' }
    if (prev?.scope === 'turn') {
      turn.total += prev.total
      for (const key of ['input', 'output', 'read', 'write'] as const)
        turn[key] = prev[key] === undefined || last[key] === undefined ? undefined : prev[key] + last[key]
    }
    history.stats = turn
    return
  }
  const event = e.type === 'stream_event' ? e.event : e
  const start = event?.type === 'message_start' || event?.type === 'assistant'
  const u = start ? event.message?.usage : event?.type === 'message_delta' ? event.usage : undefined
  if (!u || (start && u.input_tokens === undefined)) return
  const current = (history.usage = { ...(start ? {} : history.usage), ...u })
  history.stats = snapshot(current, 'last')
  history.tokens = history.stats?.total
}
interface History extends Trail {
  usage?: Fields
  ids: Map<string, number>
  legacy: number[]
}
function add(history: History, line: string, run: Run) {
  if (!line) return
  let e: Fields
  try {
    e = JSON.parse(line)
  } catch {
    return
  }
  if (!e || typeof e !== 'object') return
  usage(history, e)
  const { steps, ids, legacy } = history
  const say = (text: string) => {
    const line = '· ' + clean(text)
    if (line !== steps.at(-1)?.line) steps.push({ tool: false, line })
  }
  const call = (label: string, id: unknown, assistant = false) => {
    const line = '$ ' + clean(label)
    const key = typeof id === 'string' && id ? id : undefined
    if (key && ids.has(key)) return
    // Older live logs wrote anonymous starts before Claude repeated them in an assistant message.
    const match = assistant ? legacy.findIndex((i) => steps[i].line === line) : -1
    if (match >= 0) {
      const [index] = legacy.splice(match, 1)
      if (key) ids.set(key, index)
      return
    }
    if (key) ids.set(key, steps.length)
    else if (!assistant && run.agent?.tool === 'claude') legacy.push(steps.length)
    steps.push({ tool: true, line })
  }
  const finish = (id: unknown, result: string) => {
    const i = typeof id === 'string' ? ids.get(id) : undefined
    if (i !== undefined) steps[i] = { ...steps[i], result }
  }
  const item = e?.method === 'item/completed' ? e.params?.item : e?.item
  if (
    (e?.type === 'item.completed' || e?.method === 'item/completed') &&
    ['command_execution', 'commandExecution'].includes(item?.type)
  ) {
    const code = item.exit_code ?? item.exitCode
    const failed = ['failed', 'declined', 'cancelled', 'canceled', 'interrupted'].includes(item.status)
    if (failed || Number.isSafeInteger(code) || item.status === 'completed')
      finish(item.id, summary(code, failed, item.aggregated_output ?? item.aggregatedOutput))
  } else if (e?.type === 'user' && Array.isArray(e.message?.content)) {
    for (const b of e.message.content)
      if (b?.type === 'tool_result') finish(b.tool_use_id, summary(undefined, b.is_error === true, b.content))
  } else if (e?.type === 'item.started' && item?.type === 'command_execution' && typeof item.command === 'string')
    call(unwrapShell(item.command), item.id)
  else if (
    e?.type === 'item.completed' &&
    item?.type === 'agent_message' &&
    typeof item.text === 'string' &&
    item.phase !== 'final_answer'
  )
    say(item.text)
  else if (e?.type === 'assistant' && Array.isArray(e.message?.content)) {
    const tools = e.message.content.filter((b: Fields) => b?.type === 'tool_use' && typeof b.name === 'string')
    for (const tool of tools) call(toolLabel(tool.name, tool.input), tool.id, true)
    const text = e.message.content.find((b: Fields) => b?.type === 'text' && typeof b.text === 'string')
    if (!tools.length && text) say(text.text)
  } else if (run.acp && typeof e?.sid === 'string') say('session ' + e.sid)
}

// What each log has shown so far. Reading goes on from where it stopped, so a log is read once however long it is
// and however often it is asked about, and a finished turn keeps every step it took. A log read after its run
// ended has nothing more coming: it is not opened again, and its last write is when the run's work ended.
interface Trail {
  steps: Step[]
  ended?: number
  tokens?: number
  stats?: TokenUsage
}
const followed = new Map<string, History & { offset: number; rest: Buffer }>()
const none: Trail = { steps: [] }
function trail(run: Run | undefined): Trail {
  if (!run?.log) return none
  const known = followed.get(run.log)
  if (known?.ended !== undefined) return known
  try {
    const fd = fs.openSync(run.log, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
    try {
      const { size, mtimeMs } = fs.fstatSync(fd)
      let seen = followed.get(run.log)
      // A log that shrank is another log under the same name.
      if (!seen || size < seen.offset) {
        followed.delete(run.log)
        followed.set(run.log, (seen = { offset: 0, rest: Buffer.alloc(0), steps: [], ids: new Map(), legacy: [] }))
        if (followed.size > 256) followed.delete(followed.keys().next().value!)
      }
      const chunk = Buffer.alloc(Math.min(size - seen.offset, 1 << 20))
      while (seen.offset < size) {
        const n = fs.readSync(fd, chunk, 0, chunk.length, seen.offset)
        if (!n) break
        seen.offset += n
        const bytes = Buffer.concat([seen.rest, chunk.subarray(0, n)]),
          end = bytes.lastIndexOf(10) + 1
        for (const line of bytes.subarray(0, end).toString('utf8').split('\n')) add(seen, line, run)
        seen.rest = bytes.subarray(end)
      }
      // The last line may still be being written. It counts once it reads as a whole event, and is read again
      // next time unless the run is over.
      if (run.state && run.state !== 'running') seen.ended = mtimeMs
      if (!seen.rest.length) return seen
      const preview =
        seen.ended === undefined
          ? { ...seen, steps: [...seen.steps], ids: new Map(seen.ids), legacy: [...seen.legacy] }
          : seen
      add(preview, seen.rest.toString('utf8'), run)
      return preview
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return none
  }
}
export function activity(run: Run, toolsOnly = false) {
  const { steps, tokens, stats } = trail(run)
  return { lines: (toolsOnly ? steps.filter((step) => step.tool) : steps).map(display), tokens, stats }
}
export const recordedUsage = (run?: Run) => trail(run).stats
export const progressSteps = (run: Run): readonly Step[] => trail(run).steps
const display = (step: Step) => step.line + (step.result ? '  · ' + step.result : '')
const latest = (s: Fleet, name: string): Run | undefined =>
  name === 'review'
    ? s.audits.at(-1)?.run
    : (name === 'leader' ? s.leader : s.tasks.find((t) => t.id === name))?.runs?.at(-1)
/** The latest steps of whatever a participant ran last. */
export const liveActivity = (s: Fleet, name: string, limit = 8) =>
  trail(latest(s, name)).steps.slice(-limit).map(display)
/** What a run did: every tool it called, oldest first, and how long that took once the run is over. */
export function record(run: Run): { calls: string[]; ms?: number } {
  const { steps, ended } = trail(run),
    began = Date.parse(run.startedAt ?? '')
  return {
    calls: steps.filter((step) => step.tool).map(display),
    ms: ended !== undefined && began ? Math.max(0, ended - began) : undefined,
  }
}

// A background reservation precedes both the worker record and its output files.
async function awaitSource(dir: string, name: string, a: Fields) {
  const until = Date.now() + 5000
  let expected: string | undefined = a.attempt
  for (;;) {
    const s = read(dir)
    const owner = name === 'review' ? s.audits.at(-1) : name === 'leader' ? s.leader : task(s, name)
    const run = name === 'review' ? owner?.run : owner?.runs.at(-1)
    const id = owner?.dispatch?.id ?? (name === 'review' ? owner?.id : run?.id)
    need(id && (!expected || id === expected), 'No managed log or dispatch changed')
    expected = id
    if (!owner.dispatch && run?.log && fs.existsSync(run.log + (a.stderr ? '.err' : ''))) return id
    need(owner.dispatch || owner.state === 'running', 'No managed log')
    need(Date.now() < until, 'Log not ready. Check fleet status before retrying.')
    await wait(80)
  }
}

function open(dir: string, name: string, a: Fields, expected?: string) {
  const { run, running } = attempt(dir, name)
  need(!expected || run.id === expected, 'Dispatch changed')
  const file = run.log + (a.stderr ? '.err' : '')
  need(path.dirname(fs.realpathSync(file)) === dir, 'Invalid log path')
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
  const buf = Buffer.alloc(65536)
  let offset = Math.max(0, fs.fstatSync(fd).size - buf.length)
  let pending = Buffer.alloc(0),
    truncated = false
  if (offset) {
    fs.readSync(fd, buf, 0, 1, offset - 1)
    truncated = buf[0] !== 10
  }
  function batch(final: boolean, initial = false) {
    const n = fs.readSync(fd, buf, 0, buf.length, offset)
    offset += n
    const bytes = Buffer.concat([pending, buf.subarray(0, n)])
    const end = final && (initial || !n) ? bytes.length : bytes.lastIndexOf(10) + 1
    const lines = end ? bytes.subarray(0, end).toString().replace(/\n$/, '').split('\n') : []
    const clipped = truncated
    truncated = (!end && truncated) || bytes.length - end > buf.length
    pending = bytes.subarray(Math.max(end, bytes.length - buf.length))
    return {
      n,
      lines: lines.map((line, i) => {
        if (a.raw || a.stderr) return clean(line)
        return clipped && !i ? '[truncated event omitted]' : clean(describe(line, run))
      }),
    }
  }
  function initial() {
    const { lines } = batch(!a.follow || !running, true)
    return lines.slice(-(a.tail ?? 100))
  }
  return { fd, run, batch, initial }
}

export function recent(dir: string, name: string, a: Fields = {}) {
  const log = open(dir, name, a)
  try {
    return log.initial().join('\n')
  } finally {
    fs.closeSync(log.fd)
  }
}

export async function follow(dir: string, name: string, a: Fields, write: (line: string) => void) {
  const log = open(dir, name, a, await awaitSource(dir, name, a))
  try {
    log.initial().forEach(write)
    for (;;) {
      const { run, running, pid } = attempt(dir, name)
      let done = !running || run.id !== log.run.id
      if (!done && pid) {
        try {
          process.kill(pid, 0)
        } catch (e) {
          done = (e as NodeJS.ErrnoException).code === 'ESRCH'
        }
      }
      const { n, lines } = log.batch(done)
      lines.forEach(write)
      if (!n && done) return
      if (!n) await wait(300)
    }
  } finally {
    fs.closeSync(log.fd)
  }
}
