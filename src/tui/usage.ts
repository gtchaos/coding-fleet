import type { Fields } from '../types.ts'
import type { UsageLimit } from '../agents/usage.ts'
import type { participantUsage } from '../runtime/orchestration/logs.ts'
import { paint } from './theme.ts'
import { clean } from './format.ts'

const exact = (n: number) => n.toLocaleString('en-US')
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
    minutes % 60 && (minutes % 60) + 'm',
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

function meter(used: number, width: number) {
  const size = Math.min(20, Math.max(6, Math.floor(width / 6)))
  const fill = Math.min(size, Math.round((size * used) / 100))
  const role = used >= 90 ? 'bad' : used >= 70 ? 'warn' : 'ok'
  return paint('█'.repeat(fill), role) + paint('░'.repeat(size - fill), 'muted')
}

export function quota({ name, minutes, usedPercent, resetsAt }: UsageLimit, now: number, width: number) {
  const label = [clean(name), minutes && period(minutes), 'limit'].filter(Boolean).join(' ')
  if (resetsAt && resetsAt <= now) return label + '  ? · reset time passed'
  const usage =
    usedPercent === undefined
      ? '?'
      : meter(usedPercent, width) + '  ' + Number(usedPercent.toFixed(1)) + '% used · ' + remaining(usedPercent)
  const reset = resetsAt ? resetTime(resetsAt, now) : 'reset unknown'
  return label.padEnd(12) + '  ' + usage + (width < 90 ? '\n                ' : ' · ') + paint(reset, 'muted')
}

/** One read-only snapshot. Account limits can be shared by several participants. */
export function usageView(
  entries: Array<{ row: Fields } & Partial<ReturnType<typeof participantUsage>> & { limits: UsageLimit[] }>,
  now = Date.now(),
) {
  return (width: number) => {
    const time = new Date(now).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
    const lines = [
      paint('Usage · snapshot at ' + time + ' · ? = unavailable', 'muted'),
      paint('Last reported limits · local reset times · accounts may be shared', 'muted'),
    ]
    for (const { row, context, limits, stats } of entries) {
      const title = [row.task, row.tool, row.model !== '?' && row.model].filter(Boolean).map(clean).join(' · ')
      lines.push('', paint(title, 'strong'))
      if (stats) {
        const scope = { last: 'Last call', turn: 'Turn', session: 'Session' }[stats.scope]
        const detail = [exact(stats.total) + ' tokens']
        if (stats.input !== undefined && stats.output !== undefined)
          detail.push(exact(stats.input) + ' in', exact(stats.output) + ' out')
        if (stats.read) detail.push(exact(stats.read) + ' cache read')
        if (stats.write) detail.push(exact(stats.write) + ' cache write')
        lines.push('  ' + scope + '  ' + detail.join(' · '))
      }
      const usage = context
        ? meter((100 * context.used) / context.window, width) +
          '  ' +
          exact(context.used) +
          ' / ' +
          exact(context.window) +
          ' used · ' +
          remaining((100 * context.used) / context.window)
        : '?'
      lines.push((context ? '  Context       ' : '  Context  ') + usage)
      if (!limits.length) lines.push('  Account limits  ?')
      for (const limit of limits) lines.push('  ' + quota(limit, now, width))
    }
    return lines.join('\n')
  }
}
