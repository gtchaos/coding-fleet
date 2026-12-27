import type { Run } from '../types.ts'
import { optionalRun, savedRuns } from './store.ts'

// Number local calendar days independently of DST and the length of a day.
export function localDay(date: Date) {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86400000
}
export interface UsageSample {
  day: number
  tokens: number
  agent: string
  model: string
  role: string
  run: string
}

// The saved attempt already has a token count. Replaying its log could count session snapshots twice.
export function workspaceUsage(ws: Parameters<typeof savedRuns>[0]) {
  const { list, runDir } = savedRuns(ws)
  const samples: UsageSample[] = []
  let skipped = 0
  for (const run of list) {
    const state = optionalRun(runDir(run), 'none')
    if (!state) {
      skipped++
      continue
    }
    function add(role: string, r: Run, fallback?: string) {
      const time = r?.startedAt ?? fallback
      const day = localDay(new Date(typeof time === 'string' ? time : ''))
      const tokens = r?.tokens
      if (
        !Number.isFinite(day) ||
        tokens === undefined ||
        !Number.isSafeInteger(tokens) ||
        tokens < 0 ||
        r.evidence === 'mismatch'
      ) {
        skipped++
        return
      }
      const agent = typeof r.agent?.tool === 'string' ? r.agent.tool : '?'
      const configured = r.agent?.model
      const model =
        typeof r.actual === 'string' && r.actual
          ? r.actual
          : typeof configured === 'string' && configured
            ? '~' + configured
            : agent + ' · ?'
      samples.push({ run, role, day, tokens, agent, model })
    }
    for (const r of state.leader?.runs ?? []) add('Leader', r)
    for (const t of state.tasks) for (const r of t.runs) add(t.type === 'verify' ? 'Verifier' : 'Developer', r)
    for (const a of state.audits) if (a.run) add('Review', a.run, a.startedAt)
  }
  return { samples, skipped }
}
