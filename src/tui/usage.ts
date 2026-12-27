import type { Fields, Fleet } from '../types.ts'
import type { UsageLimit } from '../agents/usage.ts'
import { participantUsage } from '../orchestration/logs.ts'
import { clean, tokenCount } from './format.ts'

const remaining = (used: number) => Number(Math.max(0, 100 - used).toFixed(1)) + '% left'
function period(minutes: number) {
  if (minutes === 10080) return 'Weekly'
  if (minutes % 1440 === 0) return minutes / 1440 + 'd'
  if (minutes % 60 === 0) return minutes / 60 + 'h'
  return minutes + 'm'
}

function resetTime(reset: number, now: number) {
  const minutes = Math.ceil((reset - now) / 60000)
  const hours = Math.floor(minutes / 60)
  const duration = [
    hours >= 24 && Math.floor(hours / 24) + 'd',
    hours % 24 && (hours % 24) + 'h',
    hours < 24 && minutes % 60 && (minutes % 60) + 'm',
  ]
    .filter(Boolean)
    .join(' ')
  const time = new Date(reset).toLocaleString('en-GB', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  })
  return 'resets in ' + duration + ' (' + time + ')'
}

function quota({ name, minutes, usedPercent, resetsAt }: UsageLimit, now: number) {
  const label = [clean(name), minutes && period(minutes), 'limit'].filter(Boolean).join(' ')
  if (resetsAt && resetsAt <= now) return label + '  ? · reset time passed'
  const left = usedPercent === undefined ? '?' : remaining(usedPercent)
  return label + '  ' + left + ' · ' + (resetsAt ? resetTime(resetsAt, now) : 'reset unknown')
}

/** One read-only snapshot. Account limits can be shared by several participants. */
export function usageView(snapshot: Fleet, rows: Fields[], now = Date.now()) {
  const time = new Date(now).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
  const lines = ['Usage · snapshot at ' + time + ' · ? = unavailable', 'Account limits may be shared across agents.']
  for (const row of rows) {
    const { context, limits, stats } = participantUsage(snapshot, row)
    const title = [row.task, row.tool, row.model !== '?' && row.model].filter(Boolean).map(clean).join(' · ')
    lines.push('', title, '  Run tokens  ' + row.tokens)
    if (stats) {
      const scope = { last: 'Last call', turn: 'Turn', session: 'Session' }[stats.scope]
      const detail = [tokenCount(stats.total) + ' tokens']
      if (stats.input !== undefined && stats.output !== undefined)
        detail.push(tokenCount(stats.input) + ' in', tokenCount(stats.output) + ' out')
      if (stats.read) detail.push(tokenCount(stats.read) + ' cache read')
      if (stats.write) detail.push(tokenCount(stats.write) + ' cache write')
      lines.push('  ' + scope + '  ' + detail.join(' · '))
    }
    const usage = context
      ? context.used.toLocaleString('en-US') +
        ' / ' +
        context.window.toLocaleString('en-US') +
        ' used · ' +
        remaining((100 * context.used) / context.window)
      : '?'
    lines.push('  Context  ' + usage)
    if (!limits.length) lines.push('  Account limits  ?')
    for (const limit of limits) lines.push('  ' + quota(limit, now))
  }
  return lines.join('\n')
}
