import type { Fields } from '../types.ts'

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
export interface UsageHistory {
  tokens?: number
  stats?: TokenUsage
  piLast?: TokenUsage
  context?: { used: number; window: number }
  limits?: Record<string, UsageLimit>
  usage?: Fields
  model?: string
}

export interface UsageLimit {
  name: string
  minutes?: number
  usedPercent?: number
  resetsAt?: number
}

const count = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0
function limit(history: UsageHistory, key: string, name: string, report: Fields, minutes?: number) {
  const { usedPercent, resetsAt } = report
  // Codex explicitly permits overages. Keep the reported value and clamp only the meter.
  const valid = Number.isFinite(usedPercent) && usedPercent >= 0
  const reset = count(resetsAt) && resetsAt > 0 ? new Date(resetsAt * 1000).getTime() : undefined
  if (!valid && !reset) {
    if (history.limits?.[key]) {
      history.limits = { ...history.limits }
      delete history.limits[key]
    }
    return
  }
  // Replace only the window that was reported. A rolling update can omit the other one.
  history.limits = {
    ...history.limits,
    [key]: { name, minutes, usedPercent: valid ? usedPercent : undefined, resetsAt: reset || undefined },
  }
}

// Both live and background turns count all of Claude's input when recording the Run total.
export function claudeUsage(u?: Fields) {
  if (!u) return
  return {
    ...u,
    input_tokens: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0),
  }
}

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
function codexLimits(history: UsageHistory, limits?: Fields) {
  if (!limits || typeof limits !== 'object') return
  const rawId = limits.limitId ?? limits.limit_id
  const id = typeof rawId === 'string' ? rawId : 'codex'
  const label = limits.limitName ?? limits.limit_name
  for (const key of ['primary', 'secondary']) {
    if (!(key in limits)) continue
    const report = limits[key] ?? {}
    const minutes = report.windowDurationMins ?? report.window_minutes
    const name = typeof label === 'string' && label ? label : id === 'codex' ? '' : id
    limit(
      history,
      id + ':' + key,
      name,
      { usedPercent: report.usedPercent ?? report.used_percent, resetsAt: report.resetsAt ?? report.resets_at },
      count(minutes) && minutes ? minutes : undefined,
    )
  }
}

const claudeWindows = new Map([
  ['five_hour', { name: '', minutes: 300 }],
  ['seven_day', { name: '', minutes: 10080 }],
  ['seven_day_opus', { name: 'Opus', minutes: 10080 }],
  ['seven_day_sonnet', { name: 'Sonnet', minutes: 10080 }],
])
function claudeLimit(history: UsageHistory, info?: Fields) {
  if (!info) return
  const kind = typeof info.rateLimitType === 'string' ? info.rateLimitType : 'Account'
  const window = claudeWindows.get(kind)
  const usedPercent = Number.isFinite(info.utilization) ? info.utilization * 100 : undefined
  limit(history, 'claude:' + kind, window?.name ?? kind, { usedPercent, resetsAt: info.resetsAt }, window?.minutes)
}

// Replace cumulative snapshots. Only Pi message_end reports a separate usage per model call.
export function updateUsage(history: UsageHistory, e: Fields) {
  if (e.method === 'account/updated') {
    history.limits = undefined
    return
  }
  if (e.type === 'event_msg' && e.payload?.type === 'token_count') return codexLimits(history, e.payload.rate_limits)
  if (e.method === 'account/rateLimits/updated') return codexLimits(history, e.params?.rateLimits)
  if (e.type === 'rate_limit_event') return claudeLimit(history, e.rate_limit_info)
  if (e.type === 'usage_update' && count(e.used) && count(e.size) && e.size > 0) {
    history.context = { used: e.used, window: e.size }
    return
  }
  if (e.method === 'thread/tokenUsage/updated') {
    const reported = e.params?.tokenUsage
    const last = snapshot(reported?.last ?? e.params?.usage, 'last')
    const total = snapshot(reported?.total, 'session')
    history.tokens = last?.total
    const window = reported?.modelContextWindow
    history.context = last && count(window) && window > 0 ? { used: last.total, window } : undefined
    const stats = total ?? last
    if (stats)
      history.stats = { ...stats, hit: last?.hit, used: last?.total, window: count(window) ? window : undefined }
    return
  }
  if (e.type === 'turn.completed' || e.type === 'result') {
    // Claude's result covers the entire turn. Only its last model call describes the current context.
    const model = history.model
    if (e.type === 'result' && model && history.stats?.scope === 'last') {
      const window = e.modelUsage?.[model]?.contextWindow
      if (count(window) && window > 0) history.context = { used: history.stats.total, window }
    }
    const turn = snapshot(e.usage, 'turn')
    if (turn) history.stats = { ...turn, hit: history.stats?.hit }
    return
  }
  if (e.type === 'message_end' && e.message?.role === 'assistant') {
    const last = snapshot(e.message.usage, 'last')
    history.piLast = last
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
  if (start) history.model = typeof event.message.model === 'string' ? event.message.model : undefined
  const current = (history.usage = { ...(start ? {} : history.usage), ...u })
  history.stats = snapshot(current, 'last')
  history.tokens = history.stats?.total
}
