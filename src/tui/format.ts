import type { Fields } from '../types.ts'
import type { TokenUsage } from '../orchestration/logs.ts'
import { stdout } from 'node:process'
import { createRequire } from 'node:module'

export function clean(value: unknown) {
  return String(value ?? '—').replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/gu, ' ')
}
/** Sanitized text that keeps its line breaks and indentation. */
export function prose(value: unknown) {
  return String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, '    ')
    .split('\n')
    .map(clean)
    .join('\n')
}
// The runtime and JSON commands only need clean(). Load Pi on first display.
const require = createRequire(import.meta.url)
let pi: typeof import('@earendil-works/pi-tui')
const columns = () => (pi ??= require('@earendil-works/pi-tui'))
// Use the editor's cell boundaries everywhere. Strip untrusted escapes
// first and keep CLI output plain even when cutting a wide glyph.
export const measure = (value: unknown) => columns().visibleWidth(clean(value))
// Match Pi's precision for compact counts. Keep exact numbers in CLI reports.
export function tokenCount(n: number) {
  if (n < 1000) return String(n)
  const scale = n < 1_000_000 ? 1000 : 1_000_000
  return (n / scale).toFixed(n < 10 * scale ? 1 : 0) + (scale === 1000 ? 'k' : 'M')
}
export function tokenLabel(stats: TokenUsage, width: number) {
  const { scope, input, output, read, write, hit, used, window, total } = stats
  const prefix = scope === 'session' ? '' : scope + ' '
  const compact = prefix + tokenCount(total) + ' tokens'
  if (input === undefined || output === undefined) return compact
  let label = prefix + '↑' + tokenCount(input) + ' ↓' + tokenCount(output)
  if (measure(label) > width) return compact
  for (const field of [
    read ? 'R' + tokenCount(read) : '',
    write ? 'W' + tokenCount(write) : '',
    hit !== undefined ? 'CH' + hit.toFixed(1) + '%' : '',
    window && used !== undefined ? ((100 * used) / window).toFixed(1) + '%/' + tokenCount(window) : '',
  ]) {
    if (field && measure(label + ' ' + field) <= width) label += ' ' + field
  }
  return label
}
export function fit(value: unknown, width: number) {
  const { sliceByColumn, visibleWidth } = columns()
  const text = sliceByColumn(clean(value), 0, width, true)
  return text + ' '.repeat(Math.max(0, width - visibleWidth(text)))
}
/** Lines hung under the line they belong to, as the branches of a tree. */
export const hung = (lines: string[]) => lines.map((line, i) => (i < lines.length - 1 ? '├ ' : '└ ') + line)
export function prSummary(pr: Fields) {
  return (
    'PR #' +
    pr.number +
    ' ' +
    pr.state +
    (pr.draft ? ' DRAFT' : '') +
    (pr.stale ? ' STALE' : '') +
    ' · Review ' +
    pr.review +
    ' · CI ' +
    pr.ci +
    (pr.follow ? ' · ' + pr.follow.phase + ' · repairs ' + pr.follow.rounds.length + '/3' : '') +
    ' · ' +
    pr.updated
  )
}
export function prLink(pr: Fields, label = pr.url) {
  if (
    !stdout.isTTY ||
    process.env.TERM === 'dumb' ||
    !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/.test(pr.url)
  )
    return clean(label)
  return '\x1b]8;;' + pr.url + '\x1b\\' + clean(label) + '\x1b]8;;\x1b\\'
}

export function format(data: unknown) {
  if (typeof data === 'string') return data.split('\n').map(clean).join('\n')
  if (Array.isArray(data)) return data.map(clean).join('\n')
  return Object.entries(data ?? {})
    .map(([k, v]) => k.padEnd(16) + clean(v && typeof v === 'object' ? JSON.stringify(v) : v))
    .join('\n')
}
export function roster(view: Fields, width: number, style?: (key: string, value: string, row: Fields) => string) {
  const fields: [string, number][] = [
    ['task', 16],
    ['vendor', 14],
    ['state', 18],
    ['tokens', 16],
    ['left', 7],
    ['model', 20],
  ]
  const notes = view.tasks.some((t: Fields) => t.note)
  if (notes && !style) fields.push(['note', 24])
  fields.push(['effort', 8], ['session', 36])
  if (notes && style) fields.push(['note', 24])
  if (style && width < 67) {
    fields.splice(
      0,
      fields.length,
      ['task', Math.max(8, Math.min(30, width - (width >= 41 ? 31 : 28)))],
      ['state', 16],
      ['tokens', 10],
    )
    if (width >= 41) fields.unshift(['icon', 2])
  }
  let remaining = width
  const visible = fields.filter(([, w]) => {
    remaining -= w + 1
    return remaining >= -1
  })
  const padding = style
    ? ' '.repeat(
        width -
          Math.max(
            0,
            visible.reduce((n, [, size]) => n + size + 1, -1),
          ),
      )
    : ''
  const line = (row?: Fields) => {
    const cells = visible
      .map(([key, size]) => {
        if (key === 'icon') return fit(row?.vendor.split(' ')[0] ?? '', size)
        const value = row ? row[key] : key.toUpperCase()
        const cell =
          style && key === 'task' && measure(value) > size
            ? fit(columns().truncateToWidth(clean(value), size, '…'), size)
            : fit(value, size)
        return row && style ? style(key, cell, row) : cell
      })
      .join(' ')
    return style ? cells + padding : cells.trimEnd()
  }
  const title = `CODING FLEET  ${view.fleet}   ${view.head.slice(0, 8)}   ${view.slots} free   ${view.progress.nextAction}   audit ${view.audit}`
  return [
    Number.isFinite(width) ? fit(title, width).trimEnd() : title,
    line(),
    ...view.tasks.map((r: Fields) => line(r)),
  ]
}
