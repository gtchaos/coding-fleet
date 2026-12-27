import type { Fields, Fleet, Message, Run } from '../types.ts'
import fs from 'node:fs'
import path from 'node:path'
import { verification } from '../store/view.ts'
import { deliveryReport, reportLines } from '../store/report.ts'
import { busy, quiet } from '../store/rules.ts'
import { clean, hung } from './format.ts'
import type { Block } from './chat.ts'
import { heading } from './words.ts'

// A worker thread includes its coordination with the leader. The leader view
// keeps direct user mail separate from unrelated worker traffic.
export function thread(mail: Message[], name: string) {
  return mail.filter((m) =>
    name === 'leader'
      ? (m.from === 'user' && m.to === 'leader') || (m.from === 'leader' && m.to === 'user')
      : m.from === name || m.to === name,
  )
}

export const lasted = (ms: number) => {
  const s = Math.round(ms / 1000)
  return s < 60 ? s + 's' : Math.floor(s / 60) + 'm ' + (s % 60) + 's'
}
/** What a finished turn did, as it stands in the thread: how many steps it took and how long, with the steps hung
 *  below. Several steps stay folded away until they are asked for. A turn that only talked leaves nothing. */
export function recap({ calls, ms }: { calls: string[]; ms?: number }, unfolded: boolean) {
  if (!calls.length) return ''
  const many = calls.length > 1
  const title = (many && !unfolded ? '▸ ' : '▾ ') + (many ? calls.length + ' tool calls' : '1 tool call')
  const header = [
    title,
    ms === undefined ? '' : lasted(ms),
    many ? 'Ctrl+O to ' + (unfolded ? 'collapse' : 'expand') : '',
  ]
    .filter(Boolean)
    .join(' · ')
  return [header, ...(many && !unfolded ? [] : hung(calls))].join('\n')
}

/** A thread as chat blocks: its messages, and what `work` has to say about each of the participant's runs.
 *  What a person typed is shown verbatim; agents write Markdown. */
export function transcript(
  mail: Message[],
  name: string,
  runs: Run[] = [],
  work: (run: Run) => string | { body: string; foldable: boolean } = () => '',
): Block[] {
  const started = new Map(runs.map((r) => [r.id, r.startedAt]))
  // A message sent while the leader was busy is read in a later turn. It sorts by the start of that turn,
  // so each reply follows what it answers. One still waiting goes below the reply being written.
  const list = thread(mail, name).map((m, i) => {
    const mine = name === 'leader' && m.from === 'user',
      turn = mine && m.turn ? started.get(m.turn) : undefined
    return { m, i, at: String(turn ?? m.at ?? ''), moved: turn ? 1 : 0, late: mine && !m.turn && m.status === 'queued' }
  })
  if (name === 'leader')
    list.sort(
      (a, b) =>
        Number(a.late) - Number(b.late) || (a.at < b.at ? -1 : a.at > b.at ? 1 : 0) || a.moved - b.moved || a.i - b.i,
    )
  const blocks: { at: string; block: Block }[] = list.map(({ m, at, late }) => ({
    at,
    block: {
      id: m.id,
      body: m.body,
      markdown: m.from !== 'user',
      mine: m.from === 'user',
      late,
      ...(m.images?.length ? { images: m.images.map((i) => i.index) } : {}),
      head:
        m.from === 'user' && (m.status === 'processed' || (m.status === 'unconfirmed' && !m.required))
          ? ''
          : heading(m, name),
    },
  }))
  // What a turn did stands where the turn began: after the messages it read, before whatever came later.
  for (const run of runs) {
    const result = work(run),
      body = typeof result === 'string' ? result : result.body
    const foldableRun = typeof result !== 'string' && result.foldable ? run.id : undefined
    const at = String(run.startedAt ?? '')
    if (!body) continue
    const next = blocks.findIndex((b) => b.block.late || b.at > at)
    blocks.splice(next < 0 ? blocks.length : next, 0, {
      at,
      block: { id: 'work:' + run.id, head: '', body, quiet: true, foldableRun },
    })
  }
  return blocks.map((b) => b.block)
}

// Show only evidence for this attempt. An older verdict can be stale on a new HEAD.
export function outcome(s: Fleet, name: string, head: string, compact = false): string[] {
  const audit = s.audits.at(-1)
  // The full view of a code review is the delivery report. A design review has no commit to deliver yet.
  if (name === 'review' && !compact && audit && !audit.plan && s.ref)
    return reportLines(deliveryReport(s, head)).map(clean)
  const t = s.tasks.find((t) => t.id === name)
  const record = name === 'review' ? audit : t && verification(t)
  const lines: string[] = []
  if (record) {
    if (compact && name === 'review' && (record.commit !== head || record.state === 'superseded'))
      return [
        'Previous review · ' +
          record.commit.slice(0, 8) +
          ' · ' +
          (record.commit !== head ? 'different HEAD' : 'superseded'),
      ]
    const review = record.review
    lines.push(
      (record.plan ? 'Design review · ' : 'Checks · ') +
        record.commit?.slice(0, 8) +
        (head !== record.commit ? ' (different HEAD)' : ''),
    )
    const checks = record.checks.filter((c: Fields) => !compact || c.state !== 'passed')
    if (compact && !review && record.checks.length)
      lines.push(record.checks.length - checks.length + '/' + record.checks.length + ' checks passed')
    for (const c of checks) lines.push('  ' + c.name + '  ' + c.state + '  exit ' + (c.code ?? '?'))
    if (review) {
      lines.push('Review · ' + review.verdict)
      for (const finding of review.findings) lines.push('Finding · ' + finding)
      lines.push('Coverage · ' + review.coverage)
      if (!compact) for (const [key, value] of Object.entries(review.simplicity)) lines.push(key + ' · ' + value)
    }
    if (record.error) lines.push('Error · ' + record.error)
  }
  const last = t?.runs.at(-1)
  const report =
    name === 'leader'
      ? s.leader?.runs.at(-1)?.answer
      : t && last && !['claimed', 'dispatching', 'dispatch_failed', 'pending'].includes(t.state)
        ? s.mail?.findLast((m) => m.kind === 'worker_done' && m.from === name && m.attempt === last.id)?.body
        : undefined
  if (t?.state === 'done' && t.changed?.length) lines.push('Changed · ' + t.changed.join(', '))
  if (report) lines.push('Agent report · ' + report)
  return lines.map(clean)
}

export function channel(row: Fields) {
  return JSON.stringify([
    row.task,
    row.tool,
    row.vendor,
    row.task === 'leader' ? row.transferId : (row.dispatchId ?? row.attempt),
  ])
}

// Local read positions are independent of protocol ACKs and the run's state lock.
// One small file holds the last message read from each sender.
const cursors = (dir: string) => path.join(dir, 'read.json')
function positions(dir: string): Record<string, string> {
  try {
    const value = JSON.parse(fs.readFileSync(cursors(dir), 'utf8'))
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  } catch {
    return {}
  }
}
/** Senders whose latest message to the user is unread, with that message's id. */
export function unreadMail(dir: string, mail: Message[]) {
  const latest = new Map<string, string>()
  for (const m of mail) if (m.to === 'user' && m.kind === 'message') latest.set(m.from, m.id)
  if (!latest.size) return latest
  const read = positions(dir)
  for (const [name, id] of latest) if (read[name] === id) latest.delete(name)
  return latest
}
const span = (ms: number) => {
  const m = Math.floor(ms / 60000),
    h = Math.floor(m / 60),
    d = Math.floor(h / 24)
  return d ? d + 'd ' + (h % 24) + 'h' : h ? h + 'h ' + (m % 60) + 'm' : m + 'm'
}
/** What happened since the Run was last on screen, as one block. Nothing after a short break or when nothing changed. */
export function away(since: number | undefined, s: Fleet, now = Date.now()): Block | undefined {
  if (!since || now - since < 60000) return
  const fresh = (s.mail ?? []).filter((m) => m.from !== 'user' && Date.parse(m.at) > since)
  if (!fresh.length) return
  const reported = new Set(fresh.filter((m) => m.kind === 'worker_done').map((m) => m.from))
  const replies = fresh.filter((m) => m.from === 'leader' && m.to === 'user').length
  const gates = [s.leader, ...s.tasks].filter((t) => t?.gate).length
  const audit = s.audits.at(-1)
  const rows: [string, string | false | undefined][] = [
    [
      'Leader',
      s.leader &&
        [
          s.leader.state,
          s.leader.state === 'blocked' && s.leader.error,
          replies && (replies > 1 ? replies + ' replies' : '1 reply') + ' above',
        ]
          .filter(Boolean)
          .join(' · '),
    ],
    [
      'Reported',
      s.tasks
        .filter((t) => reported.has(t.id))
        .map((t) => t.id + ' ' + t.state.replaceAll('_', ' '))
        .join(' · '),
    ],
    [
      'Working',
      s.tasks
        .filter(busy)
        .map((t) => t.id)
        .join(' · '),
    ],
    ['Review', audit && audit.state.replaceAll('_', ' ') + ' on ' + String(audit.commit).slice(0, 8)],
    ['Needs you', gates > 0 && gates + (gates > 1 ? ' decisions' : ' decision') + ' · press !'],
    ['Next', !gates && quiet(s) && 'Nothing is running. Your move.'],
  ]
  return {
    id: 'away',
    frame: true,
    head: 'While you were away · ' + span(now - since),
    body: rows
      .filter(([, value]) => value)
      .map(([key, value]) => key.padEnd(10) + value)
      .join('\n'),
  }
}
export function markRead(dir: string, name: string, id: string) {
  const tmp = cursors(dir) + '.' + process.pid + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify({ ...positions(dir), [name]: id }), { mode: 0o600 })
  fs.renameSync(tmp, cursors(dir))
}
