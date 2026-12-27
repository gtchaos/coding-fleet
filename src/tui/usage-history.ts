import { localDay, type UsageSample, type workspaceUsage } from '../store/usage.ts'
import { fit, tokenCount } from './format.ts'
import { paint } from './theme.ts'

const groups = ['agent', 'model', 'role', 'run'] as const
type Group = (typeof groups)[number]
const colors = ['accent', 'tip', 'ok', 'warn', 'muted'] as const
const marks = '█▓▒░▪'
const date = (day: number) => new Date(day * 86400000).toISOString().slice(0, 10)
const total = (rows: UsageSample[]) => rows.reduce((sum, row) => sum + row.tokens, 0)
function ranked(rows: UsageSample[], group: Group) {
  const counts = new Map<string, number>()
  for (const row of rows) counts.set(row[group], (counts.get(row[group]) ?? 0) + row.tokens)
  return [...counts].sort((a, b) => b[1] - a[1])
}

function statistics(rows: UsageSample[], group: Group, days: number, today: number, offset: number, width: number) {
  const daily = Map.groupBy(rows, (r) => r.day)
  const ranking = ranked(rows, group)
  const top = ranking.slice(0, 4).map(([key]) => key)
  const slot = (key: string) => (top.includes(key) ? top.indexOf(key) : 4)
  const visible = Math.min(days, Math.max(1, width - 8))
  const selected = today - offset
  const start = Math.min(selected, today - visible + 1)
  const step = Math.max(1, Math.min(8, Math.floor((width - 8) / visible)))
  const columns = Array.from({ length: visible }, (_, i) => {
    const amounts = [0, 0, 0, 0, 0]
    const items = daily.get(start + i) ?? []
    for (const item of items) amounts[slot(item[group])] += item.tokens
    return { amounts, sum: total(items) }
  })
  const peak = Math.max(...columns.map((c) => c.sum))
  const lines = ['Daily tokens · Group by ' + group + (group === 'model' ? ' · ~ configured' : '')]
  for (let y = 6; y >= 0; y--) {
    let line = (y === 6 ? tokenCount(peak) : '').padStart(7) + '│'
    for (const { amounts } of columns) {
      let level = (y * peak) / 7
      const index = amounts.findIndex((n) => (level -= n) < 0)
      const size = Math.max(1, step - 1)
      line += index < 0 ? ' '.repeat(size) : paint(marks[index].repeat(size), colors[index])
      if (step > 1) line += ' '
    }
    lines.push(line)
  }
  lines.push('      0└' + columns.map((_, i) => (start + i === selected ? '▲' : '─') + '─'.repeat(step - 1)).join(''))
  lines.push(
    '        ' +
      (step >= 6
        ? columns
            .map((_, i) =>
              date(start + i)
                .slice(5)
                .padEnd(step),
            )
            .join('')
        : date(start).slice(5) + ' → ' + date(start + visible - 1).slice(5)),
  )
  const items = daily.get(selected) ?? []
  const selectedCounts = new Map(ranked(items, group))
  lines.push(
    '',
    paint(
      date(selected) + ' · ' + (items.length ? total(items).toLocaleString('en-US') + ' tokens' : 'No records'),
      'strong',
    ),
  )
  const nameWidth = Math.max(6, Math.min(36, width - 25))
  lines.push('  ' + fit(group, nameWidth) + '       Day      ' + days + 'd')
  for (const [key, n] of ranking) {
    const i = slot(key)
    const count = selectedCounts.get(key)
    lines.push(
      paint(marks[i], colors[i]) +
        ' ' +
        fit(key, nameWidth) +
        (count === undefined ? '—' : tokenCount(count)).padStart(10) +
        tokenCount(n).padStart(9),
    )
  }
  return lines
}

function models(rows: UsageSample[], days: number, today: number, width: number) {
  const counts = new Map<number, number>()
  for (const r of rows) if (r.tokens > 0) counts.set(r.day, (counts.get(r.day) ?? 0) + r.tokens)
  const first = today - days + 1
  const sunday = (day: number) => day - new Date(day * 86400000).getUTCDay()
  const start = Math.max(sunday(first), sunday(today) - 7 * Math.max(1, width - 6))
  const peak = Math.max(1, ...counts.values())
  const lines = ['Activity · ' + date(Math.max(start, first)) + ' → ' + date(today)]
  for (let i = 0; i < 7; i++) {
    let line = ['    ', 'Mon ', '    ', 'Wed ', '    ', 'Fri ', '    '][i]
    for (let day = start + i; day <= today; day += 7) {
      const value = counts.get(day)
      line +=
        day < first ? ' ' : value ? paint('░▒▓█'[Math.ceil((4 * value) / peak) - 1], 'accent') : paint('·', 'muted')
    }
    lines.push(line)
  }
  let streak = 0,
    longest = 0
  for (let d = first; d <= today; d++) {
    streak = counts.has(d) ? streak + 1 : 0
    longest = Math.max(longest, streak)
  }
  lines.push(
    '    Less ░▒▓█ More',
    '',
    counts.size + ' active days · ' + new Set(rows.map((r) => r.run)).size + ' Runs',
    'Streak · ' + streak + ' current · ' + longest + ' longest',
    '',
    paint('Models · ~ configured · ? unknown', 'strong'),
  )
  const sum = total(rows)
  const size = Math.max(0, Math.min(18, width - 42))
  for (const [name, n] of ranked(rows, 'model')) {
    const share = sum ? n / sum : 0
    const fill = Math.round(share * size)
    const bar = paint('━'.repeat(fill), 'accent') + paint('─'.repeat(size - fill), 'muted')
    lines.push(
      fit(name, Math.max(6, Math.min(36, width - size - 19))) +
        ' ' +
        bar +
        tokenCount(n).padStart(9) +
        (share * 100).toFixed(1).padStart(7) +
        '%',
    )
  }
  return lines
}

type Usage = ReturnType<typeof workspaceUsage>
export function usageHistory(load: () => Usage | Promise<Usage>, now = Date.now(), redraw?: () => void) {
  let data: Usage | undefined
  let loading = false,
    failed = false
  let tab = 0,
    group = 0,
    offset = 0
  const ranges = [0, 7, 365]
  const tabs = ['Overview', 'Statistics', 'Models']
  const today = localDay(new Date(now))
  return {
    title(width: number) {
      return tabs
        .map((name, i) => {
          const label = i + 1 + ' ' + (width < 38 ? name.slice(0, 4) : name)
          return i === tab ? paint('[' + label + ']', 'accent') : label
        })
        .join('  ')
    },
    hint() {
      return 'Esc back  Tab switch  ' + (tab === 1 ? '←→ day  g group  ' : '') + (tab ? 'r range  ' : '') + '↑↓ scroll'
    },
    handle(key: string) {
      if (key === 'tab' || key === 'shift+tab') tab = (tab + (key === 'tab' ? 1 : 2)) % 3
      else if (['1', '2', '3'].includes(key)) tab = Number(key) - 1
      else if (tab && key === 'r') {
        ranges[tab] = ranges[tab] === 7 ? 30 : tab === 2 && ranges[tab] === 30 ? 365 : 7
        offset = 0
      } else if (tab !== 1) return false
      else if (key === 'g') group = (group + 1) % groups.length
      else if (key === 'left') offset = Math.min(ranges[1] - 1, offset + 1)
      else if (key === 'right') offset = Math.max(0, offset - 1)
      else return false
      return true
    },
    render(width: number) {
      if (!tab) return
      try {
        if (failed) throw Error()
        if (!data && !loading) {
          const sample = load()
          if (sample instanceof Promise) {
            loading = true
            void sample
              .then(
                (result) => {
                  data = result
                },
                () => {
                  failed = true
                },
              )
              .finally(() => redraw?.())
          } else data = sample
        }
        if (!data) return 'Loading workspace history…'
      } catch {
        return 'Cannot read workspace history. Reopen /usage to retry.'
      }
      const days = ranges[tab]
      const rows = data.samples.filter((r) => r.day > today - days && r.day <= today)
      const lines = [
        paint('Workspace · ' + days + 'd · ' + total(rows).toLocaleString('en-US') + ' recorded tokens', 'strong'),
      ]
      if (data.skipped)
        lines.push(paint('Incomplete history · ' + data.skipped + ' skipped records across workspace', 'warn'))
      if (!rows.length) lines.push('No recorded usage in this range.')
      else
        lines.push(
          ...(tab === 1
            ? statistics(rows, groups[group], days, today, offset, width)
            : models(rows, days, today, width)),
        )
      return lines.join('\n')
    },
  }
}
