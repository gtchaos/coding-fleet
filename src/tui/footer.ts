import { basename } from 'node:path'
import { truncateToWidth, visibleWidth } from '@earendil-works/pi-tui'
import type { Fields } from '../types.ts'
import type { TokenUsage } from '../orchestration/logs.ts'
import { clean, fit, measure, prLink, prSummary, tokenCount, tokenLabel } from './format.ts'
import { paint, type Role } from './theme.ts'

function compact(width: number, items: string[]) {
  let line = ''
  for (const item of items) {
    if (!item) continue
    const next = line ? line + ' · ' + item : item
    if (!line || measure(next) <= width) line = next
  }
  return fit(line, width)
}

export function jobLabel(count: number, room: number) {
  if (!count) return ''
  const label = count + ' terminal' + (count === 1 ? '' : 's')
  return (
    [
      count + ' background terminal' + (count === 1 ? '' : 's') + ' running · /ps to view · /stop to close',
      label + ' · /ps · /stop',
      '/ps · /stop',
      '/ps',
    ].find((text) => text.length <= room) ?? ''
  )
}

interface Footer {
  row: Fields
  directory: string
  ref: string
  title: string
  small: boolean
  mode: 'transcript' | 'chord' | 'shortcuts' | 'sidebar' | 'quiet' | 'chat'
  notice: string
  tokenStats?: TokenUsage
  target?: { label: string; pending: boolean }
  pull?: Fields
  decision?: { sender?: string }
  attention?: string
  state: string
  shell?: 'running' | 'editing'
  hint: 'keys' | 'queue' | ''
  jobs: number
}

/** Layout only. The controller chooses the same target for this hint and F2. */
export function footerLines(w: number, info: Footer) {
  const {
    row,
    mode,
    notice,
    target,
    small,
    tokenStats,
    pull,
    decision,
    attention,
    state,
    shell,
    ref,
    directory,
    title,
  } = info
  const quiet = mode === 'quiet' || mode === 'sidebar'
  if (mode === 'transcript') return ['Transcript · PgUp/PgDn scroll · F3 find · Esc back']
  if (mode === 'chord') return [paint('A focus Command Center · J terminal · F Fleet · Esc cancel', 'strong'), '']
  if (mode === 'shortcuts')
    return [
      '@agent open chat or CLI · @agent message assign work',
      'Ctrl+X A focus Command Center · → back · /sidebar toggle',
      'Ctrl+X J worker terminal / chat · Ctrl+X F Fleet',
      '← focus Command Center · Alt+←/→ switch at empty prompt',
      '!command run locally · Ctrl+C interrupt',
      'Tab to queue message while busy · / commands · /team team view',
      'Ctrl+T transcript · F3 find · F4 activity',
      'Ctrl+V paste image · Ctrl+R search prompts · ↑↓ history · PgUp/PgDn scroll',
      'F2 view Needs You or active agents when shown',
      'Shift+Enter newline',
      'Ctrl+C clear · Ctrl+D quit · ? close',
    ].map((line) => paint(fit(line, w), 'muted'))
  if (notice) return [paint(fit(notice, w), 'warn')]
  const model = [row.model === '?' ? row.tool : row.model, row.effort === '?' ? '' : row.effort]
    .filter(Boolean)
    .join(' ')
  const usage = tokenStats
    ? tokenLabel(tokenStats, w - measure(model) - 3)
    : row.reportedTokens == null
      ? ''
      : tokenCount(row.reportedTokens) + (row.partial ? '+' : '') + ' tokens'
  const participant = row.task !== 'leader' ? row.task + '  ' + row.vendor : ''
  const pr = !quiet && !small && !target && pull
  const right = target
    ? paint(target.label, target.pending ? 'warn' : 'muted') +
      paint(' · ', 'muted') +
      paint('F2', 'strong') +
      paint(' to view', 'muted')
    : pr
      ? truncateToWidth(clean(prSummary(pr)), Math.max(0, w - 37), '…')
      : ''
  const size = visibleWidth(right)
  const room = right ? Math.max(0, w - size - 2) : w
  function withTail(left: string) {
    if (!right) return left
    if (size > w) return paint(fit('F2 to view', w), 'strong')
    return left + ' '.repeat(w - room - size) + (pr ? prLink(pr, right) : right)
  }
  if (decision) {
    const { sender } = decision
    const prompt = sender
      ? '◆ ' + sender + ' needs your decision · send or clear your message to answer'
      : '◆ Decision pending · /decide'
    return [withTail(paint(fit(sender && measure(prompt) > room ? '◆ Clear draft to answer' : prompt, room), 'warn'))]
  }
  if (attention) return [withTail(paint(fit(attention, room), 'warn'))]
  const local = quiet
    ? ''
    : shell === 'running'
      ? 'Local shell · Ctrl+C interrupt'
      : shell === 'editing'
        ? room < 42
          ? 'Shell · Enter run locally'
          : 'Shell · Enter run locally · Ctrl+R history'
        : ''
  const available = room - [local, state].reduce((n, s) => n + (s ? measure(s) + 3 : 0), 0)
  const queueLabel = 'Tab to queue message'
  const queue =
    !quiet && !local && info.hint === 'queue' ? (queueLabel.length <= available ? queueLabel : 'Tab to queue') : ''
  const jobs = jobLabel(info.jobs, available - (queue ? queue.length + 3 : 0))
  const hint =
    quiet || info.hint !== 'keys' || local ? '' : small ? '← agents · ? shortcuts' : '← for agents · ? for shortcuts'
  if (small)
    return [withTail(paint(compact(room, [local, state, queue, jobs, usage, participant, model, hint, ref]), 'muted'))]
  const path =
    measure([model, usage, directory, ref].filter(Boolean).join(' · ')) <= w ? directory : basename(directory)
  const subject = participant || title
  const fields: [string, Role][] = [
    [model, 'warn'],
    [path, 'ok'],
    [ref, 'accent'],
    [usage, 'muted'],
  ]
  let line = '',
    used = 0
  for (const [value, role] of fields) {
    if (!value) continue
    const size = measure(value) + (line ? 3 : 0)
    const reserve = tokenStats && (role === 'ok' || role === 'accent') ? measure(usage) + 3 : 0
    if (line && used + size + reserve > w) continue
    line += (line ? paint(' · ', 'muted') : '') + paint(clean(value), role)
    used += size
  }
  if (subject && used + 7 <= w)
    line += paint(' · ', 'muted') + paint(truncateToWidth(subject, w - used - 3, '…'), 'accent')
  if (mode === 'sidebar') return [paint(fit([model, path, ref, subject].filter(Boolean).join(' · '), w), 'muted'), '']
  if (quiet) return [line, '']
  const keys = compact(room, [local, state, queue, jobs, hint])
    .split(/(←|\?|Tab|Ctrl\+C|Ctrl\+R|Enter|esc(?= to interrupt))/)
    .map((part, i) => paint(part, i % 2 ? 'strong' : 'muted'))
    .join('')
  return [line, withTail(keys)]
}
