import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { createInterface } from 'node:readline'
import { createZstdDecompress } from 'node:zlib'
import { extractTokens } from '../agents/stream.ts'
import { claudeUsage, updateUsage, type UsageLimit, type UsageHistory } from '../agents/usage.ts'
import type { Fields } from '../types.ts'

type Agent = 'codex' | 'claude' | 'pi' | 'opencode'
interface Call {
  key: string
  session: string
  agent: Agent
  cwd: string
  model: string
  provider: string
  time: number
  tokens: number
  turn?: string
  snapshot?: boolean
}
export interface NativeReport {
  agent: Agent
  time: number
  limits: UsageLimit[]
}
interface Source {
  report?: NativeReport
  fileId: string
  size: number
  stamp: string
  tail?: string
  session: string
  cwd: string
  model: string
  provider: string
  turn?: string
  previous?: number
  calls: Call[]
  skipped: number
}

const hash = (s: string | Buffer) => createHash('sha256').update(s).digest('hex').slice(0, 32)
const text = (v: unknown) => (typeof v === 'string' ? v : '')
function parse(agent: Agent, s: Source, e: Fields) {
  const m = e.message
  let time = Date.parse(e.timestamp)
  if (
    Number.isFinite(time) &&
    ((agent === 'codex' && e.payload?.rate_limits) || (agent === 'claude' && e.type === 'rate_limit_event'))
  ) {
    const history: UsageHistory = {}
    updateUsage(history, e)
    s.report = { agent, time, limits: Object.values(history.limits ?? {}) }
  }
  let session = s.session,
    cwd = s.cwd,
    provider = s.provider,
    model = s.model
  let tokens: number | undefined,
    key: string | undefined,
    snapshot = false
  if (agent === 'codex') {
    const p = e.payload
    if (e.type === 'session_meta') {
      // Forked logs can embed the parent's earlier session metadata.
      if (s.session) return
      s.session = text(p.id) || text(p.session_id)
      s.cwd = text(p.cwd)
      s.provider = text(p.model_provider)
      return
    }
    if (e.type === 'turn_context') {
      s.turn = text(p.turn_id)
      s.cwd = text(p.cwd) || cwd
      s.model = text(p.model) || model
      return
    }
    if (e.type === 'token_usage_record') {
      session = text(p.thread_id) || session
      tokens = extractTokens(p.usage)
      model = text(p.model) || model
      key = text(p.response_id)
      s.turn = text(p.turn_id) || s.turn
    } else if (e.type === 'event_msg' && p.type === 'token_count' && p.info) {
      const usage = p.info.total_token_usage
      const total = extractTokens(usage)
      // fill_to_context_window reports occupancy with zero real input/output.
      // Legacy transcripts can also have only a total, without the window marker.
      if (total && total === p.info.model_context_window && usage.input_tokens === 0 && usage.output_tokens === 0) {
        s.previous = 0
        return
      }
      const last = extractTokens(p.info.last_token_usage)
      const prior = s.previous
      if (total !== undefined) s.previous = total
      if (total !== undefined && total === prior) return
      tokens = last ?? (total === undefined ? undefined : Math.max(0, total - (prior ?? 0)))
      snapshot = true
      key = JSON.stringify([s.turn, time, total, last])
    } else return
  } else if (agent === 'claude') {
    if (e.type !== 'assistant' || !m?.usage || e.isApiErrorMessage || m.model === '<synthetic>') return
    session = text(e.sessionId)
    cwd = text(e.cwd)
    provider = 'anthropic'
    model = text(m.model)
    key = m.id ? JSON.stringify([m.id, e.requestId]) : text(e.uuid)
    tokens = extractTokens(claudeUsage(m.usage))
  } else if (agent === 'pi') {
    if (e.type === 'session') {
      s.session = text(e.id)
      s.cwd = text(e.cwd)
      return
    }
    if (e.type !== 'message' || m?.role !== 'assistant' || !m.usage) return
    model = text(m.model)
    provider = text(m.provider)
    key = text(m.responseId) || JSON.stringify([e.id, time, model])
    tokens = extractTokens(m.usage)
  } else {
    if (e.role !== 'assistant' || !e.tokens) return
    const u = e.tokens
    session = text(e.session)
    cwd = text(e.path?.cwd) || text(e.directory)
    provider = text(e.providerID)
    model = text(e.modelID)
    time = e.time?.completed ?? e.time?.created ?? e.created
    key = text(e.id)
    tokens = extractTokens({
      input: u.input,
      output: u.output,
      cacheRead: u.cache?.read,
      cacheWrite: u.cache?.write,
    })
    if (tokens !== undefined && Number.isSafeInteger(u.reasoning)) tokens += u.reasoning
    if (Number.isSafeInteger(u.total) && u.total > 0) tokens = Math.max(tokens ?? 0, u.total)
  }
  if (tokens === 0) return
  if (!session || !Number.isFinite(time) || tokens === undefined || !Number.isSafeInteger(tokens) || tokens < 0) {
    s.skipped++
    return
  }
  s.calls.push({
    agent,
    session,
    cwd,
    model,
    provider,
    time,
    tokens,
    turn: s.turn,
    snapshot: snapshot || undefined,
    key: hash(agent + ':' + (key || JSON.stringify([time, model, tokens]))),
  })
}

// Keep only attribution and counts. A checkpoint is reusable only on the
// same file and at a complete line boundary with an unchanged prefix tail.
function tail(fd: number, size: number) {
  const bytes = Buffer.alloc(Math.min(4096, size))
  fs.readSync(fd, bytes, 0, bytes.length, size - bytes.length)
  return bytes.at(-1) === 10 ? hash(bytes) : undefined
}

function validReport(report: NativeReport | undefined, agent: Agent) {
  if (report === undefined) return true
  return (
    report?.agent === agent &&
    Number.isFinite(report.time) &&
    Array.isArray(report.limits) &&
    report.limits.every(
      (limit) =>
        typeof limit?.name === 'string' &&
        [limit.usedPercent, limit.resetsAt, limit.minutes].every(
          (n) => n === undefined || (Number.isFinite(n) && n >= 0),
        ),
    )
  )
}

async function scan(file: string, agent: Agent, old?: Source) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
  try {
    const stat = fs.fstatSync(fd)
    const fileId = stat.dev + ':' + stat.ino
    const size = stat.size
    const stamp = stat.mtimeMs + ':' + stat.ctimeMs
    if (
      old &&
      (!validReport(old.report, agent) ||
        !Array.isArray(old.calls) ||
        !Number.isSafeInteger(old.size) ||
        old.size < 0 ||
        !Number.isSafeInteger(old.skipped) ||
        !old.calls.every(
          (c) =>
            c?.agent === agent &&
            typeof c.key === 'string' &&
            typeof c.model === 'string' &&
            typeof c.provider === 'string' &&
            typeof c.cwd === 'string' &&
            typeof c.session === 'string' &&
            Number.isFinite(c.time) &&
            Number.isSafeInteger(c.tokens) &&
            c.tokens >= 0,
        ))
    )
      old = undefined
    if (old?.fileId === fileId && old.stamp === stamp && old.size === size) return old
    const compressed = file.endsWith('.zst')
    const prior =
      !compressed && old?.fileId === fileId && size > old.size && old.tail && tail(fd, old.size) === old.tail
        ? old
        : undefined
    const source: Source = {
      session: '',
      cwd: '',
      model: '',
      provider: '',
      calls: [],
      skipped: 0,
      ...prior,
      fileId,
      size,
      stamp,
      tail: compressed ? undefined : tail(fd, size),
    }
    if (!size) return source
    const stream = fs.createReadStream(file, { fd, autoClose: false, start: prior?.size ?? 0, end: size - 1 })
    const input = compressed ? stream.pipe(createZstdDecompress()) : stream
    if (compressed) stream.on('error', (e) => input.destroy(e))
    for await (const line of createInterface({ input, crlfDelay: Infinity })) {
      if (
        !line.includes('"usage"') &&
        !line.includes('"rate_limit_event"') &&
        !line.includes('"token_count"') &&
        !line.includes('"session_meta"') &&
        !line.includes('"turn_context"') &&
        !line.includes('"session"')
      )
        continue
      try {
        parse(agent, source, JSON.parse(line))
      } catch {
        source.skipped++
      }
    }
    return source
  } finally {
    fs.closeSync(fd)
  }
}

function* files(dir: string): Generator<string> {
  if (!fs.existsSync(dir) || !fs.lstatSync(dir).isDirectory()) return
  for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, item.name)
    if (item.isDirectory()) yield* files(file)
    else if (item.isFile() && /\.jsonl(?:\.zst)?$/.test(item.name)) yield file
  }
}

function openCode(file: string, source: Source) {
  if (!fs.existsSync(file) || !fs.lstatSync(file).isFile()) return
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    db.exec('PRAGMA trusted_schema=OFF')
    for (const row of db
      .prepare(`SELECT m.id,m.session_id,m.time_created,m.data,s.directory FROM message m
      JOIN session s ON s.id=m.session_id WHERE json_valid(m.data) AND json_extract(m.data,'$.role')='assistant'`)
      .iterate()) {
      parse('opencode', source, {
        ...JSON.parse(String(row.data)),
        id: row.id,
        session: row.session_id,
        directory: row.directory,
        created: row.time_created,
      })
    }
  } finally {
    db.close()
  }
}

export async function nativeUsage() {
  const home = os.homedir()
  const base = path.join(home, '.coding-fleet')
  const cache = path.join(base, 'usage-v1.json')
  let prior: Record<string, Source> = {}
  try {
    if (fs.lstatSync(cache).isFile()) prior = JSON.parse(fs.readFileSync(cache, 'utf8')) ?? {}
  } catch {
    /* Missing or torn caches are rebuilt from native data. */
  }
  const next: Record<string, Source> = {}
  const roots: [Agent, string][] = [
    ['codex', '.codex/sessions'],
    ['codex', '.codex/archived_sessions'],
    ['claude', '.claude/projects'],
    ['pi', '.pi/agent/sessions'],
  ]
  let skipped = 0,
    changed = false
  for (const [agent, dir] of roots) {
    try {
      for (const file of files(path.join(home, dir))) {
        const id = hash('v1:' + file)
        try {
          next[id] = await scan(file, agent, prior[id])
          if (next[id] !== prior[id]) changed = true
        } catch {
          skipped++
        }
      }
    } catch {
      skipped++
    }
  }
  if (changed || Object.keys(next).length !== Object.keys(prior).length) {
    const tmp = cache + '.' + randomUUID()
    try {
      fs.mkdirSync(base, { recursive: true, mode: 0o700 })
      fs.writeFileSync(tmp, JSON.stringify(next), { mode: 0o600, flag: 'wx' })
      fs.renameSync(tmp, cache)
    } catch {
      // History is still usable when the cache directory is read-only.
      try {
        fs.rmSync(tmp, { force: true })
      } catch {}
    }
  }
  const db: Source = {
    fileId: '',
    size: 0,
    stamp: '',
    session: '',
    cwd: '',
    model: '',
    provider: '',
    calls: [],
    skipped: 0,
  }
  try {
    openCode(path.join(home, '.local/share/opencode/opencode.db'), db)
  } catch {
    skipped++
  }
  const reports = new Map<Agent, NativeReport>()
  const calls = new Map<string, Call>()
  for (const source of [...Object.values(next), db]) {
    skipped += source.skipped
    const r = source.report
    if (r && r.time > (reports.get(r.agent)?.time ?? 0)) reports.set(r.agent, r)
    // Modern Codex emits both per-response usage and legacy snapshots.
    const exact = new Set(source.calls.filter((c) => !c.snapshot).map((c) => c.turn))
    for (const c of source.calls) {
      if (c.snapshot && exact.has(c.turn)) continue
      const old = calls.get(c.key)
      if (!old || (c.agent === 'claude' && c.tokens > old.tokens)) calls.set(c.key, c)
    }
  }
  return { calls: [...calls.values()], skipped, reports: [...reports.values()].filter((r) => r.limits.length) }
}
