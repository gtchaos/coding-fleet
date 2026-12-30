import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import type { Fields, Run, Attempt, Tool } from '../../types.ts'
import { updateUsage, type UsageHistory } from '../../agents/usage.ts'
import { adapters } from '../../agents/adapters.ts'
import { toolLabel } from '../../agents/claude.ts'
import { need } from '../../governance/git.ts'
import { loadRun } from '../../store/db/runs/run-store.ts'
import { task } from '../../store/store.ts'
import { clean } from '../../tui/format.ts'

function logOwner(s: Run, name: string) {
  if (name === 'review') {
    const audit = s.audits.at(-1)
    const attempt = audit?.reviewAttempt
    return { attempt, id: audit?.id, running: audit?.state === 'running', pid: attempt?.owner ?? audit?.owner }
  }
  const owner = name === 'leader' ? s.leader : task(s, name)
  const attempt = owner?.attempts.at(-1)
  const dispatch = owner && 'dispatch' in owner ? owner.dispatch : undefined
  return {
    attempt,
    dispatch,
    id: dispatch?.id ?? attempt?.id,
    running: owner?.state === 'running',
    pid: attempt?.owner,
  }
}

function logSource(dir: string, name: string) {
  const { attempt, running, pid } = logOwner(loadRun(dir, 'none').state, name)
  need(attempt?.log, 'No managed log')
  return { attempt, running, pid }
}

function describe(line: string, attempt: Attempt) {
  try {
    const e = JSON.parse(line)
    const event = attempt.acp ? e : adapters[attempt.agent?.tool as Tool]?.event?.(e)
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
export const replyPreviewLimit = 2000

interface History extends Trail {
  ids: Map<string, number>
  legacy: number[]
}
function add(history: History, line: string, attempt: Attempt) {
  if (!line) return
  let e: Fields
  try {
    e = JSON.parse(line)
  } catch {
    return
  }
  if (!e || typeof e !== 'object') return
  const delta = attempt.live
    ? e.type === 'fleet.reply_delta' && e.text
    : attempt.agent?.tool === 'pi' && e.type === 'message_update' && e.assistantMessageEvent?.type === 'text_delta'
      ? e.assistantMessageEvent.delta
      : undefined
  if (!attempt.live && attempt.agent?.tool === 'pi' && e.type === 'message_start' && e.message?.role === 'assistant')
    history.reply = ''
  if (typeof delta === 'string' && (history.reply?.length ?? 0) < replyPreviewLimit)
    history.reply = ((history.reply ?? '') + delta).slice(0, replyPreviewLimit)
  updateUsage(history, e)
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
    else if (!assistant && attempt.agent?.tool === 'claude') legacy.push(steps.length)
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
  } else if (attempt.acp && typeof e?.sid === 'string') say('session ' + e.sid)
}

// What each log has shown so far. Reading goes on from where it stopped, so a log is read once however long it is
// and however often it is asked about, and a finished turn keeps every step it took. A log read after its attempt
// ended has nothing more coming: it is not opened again, and its last write is when the attempt's work ended.
interface Trail extends UsageHistory {
  steps: Step[]
  reply?: string
  ended?: number
}
const followed = new Map<string, History & { offset: number; rest: Buffer }>()
const none: Trail = { steps: [] }
function trail(attempt: Attempt | undefined): Trail {
  if (!attempt?.log) return none
  const known = followed.get(attempt.log)
  if (known?.ended !== undefined) return known
  try {
    const fd = fs.openSync(attempt.log, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
    try {
      const { size, mtimeMs } = fs.fstatSync(fd)
      let seen = followed.get(attempt.log)
      // A log that shrank is another log under the same name.
      if (!seen || size < seen.offset) {
        followed.delete(attempt.log)
        followed.set(attempt.log, (seen = { offset: 0, rest: Buffer.alloc(0), steps: [], ids: new Map(), legacy: [] }))
        if (followed.size > 256) followed.delete(followed.keys().next().value!)
      }
      const chunk = Buffer.alloc(Math.min(size - seen.offset, 1 << 20))
      while (seen.offset < size) {
        const n = fs.readSync(fd, chunk, 0, chunk.length, seen.offset)
        if (!n) break
        seen.offset += n
        const bytes = Buffer.concat([seen.rest, chunk.subarray(0, n)]),
          end = bytes.lastIndexOf(10) + 1
        for (const line of bytes.subarray(0, end).toString('utf8').split('\n')) add(seen, line, attempt)
        seen.rest = end ? Buffer.from(bytes.subarray(end)) : bytes
      }
      // The last line may still be being written. It counts once it reads as a whole event, and is read again
      // next time unless the attempt is over.
      if (attempt.state && attempt.state !== 'running') seen.ended = mtimeMs
      if (!seen.rest.length) return seen
      const preview =
        seen.ended === undefined
          ? { ...seen, steps: [...seen.steps], ids: new Map(seen.ids), legacy: [...seen.legacy] }
          : seen
      add(preview, seen.rest.toString('utf8'), attempt)
      return preview
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return none
  }
}
export function activity(attempt: Attempt, toolsOnly = false) {
  const { steps, tokens, stats } = trail(attempt)
  return { lines: (toolsOnly ? steps.filter((step) => step.tool) : steps).map(display), tokens, stats }
}
export const recordedUsage = (attempt?: Attempt) => trail(attempt).stats
export const progressSteps = (attempt: Attempt): readonly Step[] => trail(attempt).steps
export const replyPreview = (attempt: Attempt) =>
  attempt.state === 'running' && attempt.evidence !== 'mismatch' ? trail(attempt).reply : undefined
const display = (step: Step) => step.line + (step.result ? '  · ' + step.result : '')
const latest = (s: Run, name: string): Attempt | undefined =>
  name === 'review'
    ? s.audits.at(-1)?.reviewAttempt
    : (name === 'leader' ? s.leader : s.tasks.find((t) => t.id === name))?.attempts?.at(-1)
export function participantUsage(s: Run, row: Fields) {
  // A handoff keeps earlier token counts, but its context and account belong to the previous agent.
  const attempt = latest(s, row.task)
  const superseded = row.task === 'review' && s.audits.at(-1)?.state === 'superseded'
  const matches =
    attempt && attempt.id === row.attempt && attempt.evidence !== 'mismatch' && row.evidence !== 'mismatch'
  const { stats, piLast, context, limits } = matches && !superseded ? trail(attempt) : none
  // Pi reports individual calls. The chat footer separately tracks the turn sum.
  return { stats: row.tool === 'pi' ? piLast : stats, context, limits: Object.values(limits ?? {}) }
}
/** The latest steps of whatever a participant ran last. */
export const liveActivity = (s: Run, name: string, limit = 8) => trail(latest(s, name)).steps.slice(-limit).map(display)
/** What an attempt did: every tool it called, oldest first, and how long that took once the attempt is over. */
export function record(attempt: Attempt): { calls: string[]; ms?: number } {
  const { steps, ended } = trail(attempt),
    began = Date.parse(attempt.startedAt ?? '')
  return {
    calls: steps.filter((step) => step.tool).map(display),
    ms: ended !== undefined && began ? Math.max(0, ended - began) : undefined,
  }
}

// A background reservation precedes both the worker record and its output files.
async function awaitSource(dir: string, name: string, a: Fields, signal?: AbortSignal) {
  const until = Date.now() + 5000
  let expected: string | undefined = a.attempt
  for (;;) {
    const s = loadRun(dir, 'none').state
    const { attempt, id, dispatch, running } = logOwner(s, name)
    need(id && (!expected || id === expected), 'No managed log or dispatch changed')
    expected = id
    if (!dispatch && attempt?.log && fs.existsSync(attempt.log + (a.stderr ? '.err' : ''))) return id
    need(dispatch || running, 'No managed log')
    need(Date.now() < until, 'Log not ready. Check fleet status before retrying.')
    await wait(80, undefined, { signal })
  }
}

function open(dir: string, name: string, a: Fields, expected?: string) {
  const { attempt, running } = logSource(dir, name)
  need(!expected || attempt.id === expected, 'Dispatch changed')
  const file = attempt.log + (a.stderr ? '.err' : '')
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
        return clipped && !i ? '[truncated event omitted]' : clean(describe(line, attempt))
      }),
    }
  }
  function initial() {
    const { lines } = batch(!a.follow || !running, true)
    return lines.slice(-(a.tail ?? 100))
  }
  return { fd, attempt, batch, initial }
}

export function recent(dir: string, name: string, a: Fields = {}) {
  const log = open(dir, name, a)
  try {
    return log.initial().join('\n')
  } finally {
    fs.closeSync(log.fd)
  }
}

export async function follow(
  dir: string,
  name: string,
  a: Fields,
  write: (line: string) => void | Promise<void>,
  signal?: AbortSignal,
) {
  const log = open(dir, name, a, await awaitSource(dir, name, a, signal))
  try {
    for (const line of log.initial()) await write(line)
    for (;;) {
      const { attempt, running, pid } = logSource(dir, name)
      let done = !running || attempt.id !== log.attempt.id
      if (!done && pid) {
        try {
          process.kill(pid, 0)
        } catch (e) {
          done = (e as NodeJS.ErrnoException).code === 'ESRCH'
        }
      }
      const { n, lines } = log.batch(done)
      for (const line of lines) await write(line)
      if (!n && done) return
      await wait(n ? 0 : 300, undefined, { signal })
    }
  } finally {
    fs.closeSync(log.fd)
  }
}
