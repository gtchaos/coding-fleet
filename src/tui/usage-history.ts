import { localDay, type UsageSample, type UsageScope, type workspaceUsage } from '../store/usage.ts'
import { fit, tokenCount } from './format.ts'
import { quota } from './usage.ts'
import { paint } from './theme.ts'

const groups = ['agent', 'model', 'role', 'run', 'provider', 'project'] as const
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
    counts.size +
      ' active days · ' +
      new Set(rows.map((r) => r.run)).size +
      (rows.some((r) => r.role === 'External') ? ' Runs / sessions' : ' Runs'),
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
export function usageHistory(
  load: (scope: UsageScope) => Usage | Promise<Usage>,
  now = Date.now(),
  redraw?: () => void,
) {
  let scope: UsageScope = 'project'
  const cache: Partial<Record<UsageScope, { data?: Usage; failed?: boolean }>> = {}
  function history(key: UsageScope) {
    const entry = (cache[key] ??= {})
    try {
      const result = load(key)
      if (result instanceof Promise) {
        void result
          .then(
            (data) => {
              entry.data = data
            },
            () => {
              entry.failed = true
            },
          )
          .finally(() => redraw?.())
      } else entry.data = result
    } catch {
      entry.failed = true
    }
    return entry
  }
  let tab = 0,
    offset = 0
  const group = { project: 0, global: groups.indexOf('project') }
  let days = 7
  const tabs = ['Overview', 'Statistics']
  let focused = false
  let help = false
  let model: string | undefined
  return {
    title(width: number) {
      return tabs
        .map((name, i) => {
          const label = i + 1 + ' ' + (width < 28 ? name.slice(0, 4) : name)
          return i === tab ? paint('[' + label + ']', 'accent') : label
        })
        .join('  ')
    },
    hint() {
      if (help) return 'Esc/? close help'
      if (!tab) return '←→/Tab tabs  ↑↓ scroll  ? help  Esc back'
      return focused ? '←→ day  ? help  Esc unfocus' : '←→ tabs  Enter focus  s scope  r range  ? help  Esc back'
    },
    handle(key: string) {
      if (key === '?' || (help && key === 'escape')) {
        help = !help
        return true
      }
      if (help) return false
      const prev = key === 'left' || key === 'h'
      const next = key === 'right' || key === 'l'
      if (key === 'tab' || key === 'shift+tab' || key === '1' || key === '2' || (!focused && (prev || next))) {
        tab = key === '1' || key === '2' ? Number(key) - 1 : 1 - tab
        focused = false
      } else if (!tab) return false
      else if (key === 'enter' || key === 'z' || (focused && key === 'escape')) focused = !focused
      else if (key === 's') {
        scope = scope === 'project' ? 'global' : 'project'
        model = undefined
      } else if (key === 'R' || key === 'shift+r') {
        const entry = cache[scope]
        if (entry && !entry.data && !entry.failed) return true
        delete cache.project
        delete cache.global
        now = Date.now()
        model = undefined
      } else if (key === 'm') {
        const options = [...new Set(cache[scope]?.data?.samples.map((row) => row.model))].sort()
        model = options[model === undefined ? 0 : options.indexOf(model) + 1]
      } else if (key === 'r') {
        days = days === 7 ? 30 : days === 30 ? 365 : 7
        offset = 0
      } else if (key === 'g')
        group[scope] = (group[scope] + 1) % (scope === 'global' ? groups.length : groups.length - 1)
      else if (key === '[' || prev) offset = Math.min(days - 1, offset + 1)
      else if (key === ']' || next) offset = Math.max(0, offset - 1)
      else return false
      return true
    },
    render(width: number) {
      if (help)
        return [
          'Usage shortcuts',
          'Tab / Shift+Tab · switch tabs',
          '1 Overview · 2 Statistics',
          '← → or h l · switch tabs or select a focused day',
          '↑ ↓ or k j · scroll',
          'Statistics',
          'Enter / z · toggle chart focus',
          '[ ] · previous / next day',
          's · project / global',
          'r · range   g · group   m · model',
          'R · refresh history and clear model filter',
          'Esc · close help, leave focus or return to chat',
        ].join('\n')
      if (!tab) return
      const current = new Date(now)
      const today = localDay(current)
      const month = localDay(new Date(current.getFullYear(), current.getMonth(), 1))
      const year = localDay(new Date(current.getFullYear(), 0, 1))
      const week = today - ((current.getDay() + 6) % 7)
      const label = scope === 'global' ? 'Global' : 'Project'
      const { data, failed } = cache[scope] ?? history(scope)
      if (failed) return 'Cannot read ' + label.toLowerCase() + ' history. Reopen /usage to retry.'
      if (!data) return 'Loading ' + label.toLowerCase() + ' history…'
      const samples = model === undefined ? data.samples : data.samples.filter((row) => row.model === model)
      const rows = samples.filter((r) => r.day > today - days && r.day <= today)
      const lines = [
        paint(label + ' · ' + days + 'd · ' + total(rows).toLocaleString('en-US') + ' recorded tokens', 'strong'),
      ]
      if (model !== undefined) lines.push('Model · ' + fit(model, Math.max(1, width - 8)))
      const sumSince = (start: number) =>
        tokenCount(total(samples.filter((row) => row.day >= start && row.day <= today)))
      const recent = 'Today ' + sumSince(today) + '  Week ' + sumSince(week)
      const longer = 'Month ' + sumSince(month) + '  Year ' + sumSince(year)
      lines.push(recent + (recent.length + longer.length + 2 > width ? '\n' : '  ') + longer)
      if (!focused)
        for (const report of data.reports ?? []) {
          lines.push(paint(report.agent + ' · last reported ' + new Date(report.time).toLocaleString(), 'muted'))
          for (const limit of report.limits) lines.push(quota(limit, now, width))
        }
      if (data.skipped) lines.push(paint('Incomplete history · ' + data.skipped + ' skipped records', 'warn'))
      if (!rows.length) lines.push('No recorded usage in this range.')
      else
        lines.push(
          ...statistics(rows, groups[group[scope]], days, today, offset, width),
          ...(focused ? [] : ['', ...models(rows, days, today, width)]),
        )
      return lines.join('\n')
    },
  }
}
