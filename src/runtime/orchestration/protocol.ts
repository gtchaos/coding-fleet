import { taskRoot } from './project.ts'
import { caller } from './caller.ts'
import type { FollowUp } from '../../store/db/conversations.ts'
import { byPriority } from '../../store/db/messages/message-priority-order.ts'
import { readInbox, exchangeDeliveries } from '../../store/db/messages/message-inbox.ts'
/** Local, fleet-scoped events. Call mutations inside the existing state lock. */
import type { CheckRecord, Fields, Attempt, Task, Message, Run } from '../../types.ts'
import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import { need, text } from '../../governance/git.ts'
import { edit, read, task, recordLeaderAction, managedLeader } from '../../store/store.ts'
import { ownCommand, autoAllow, mobileCommand } from '../../governance/approval.ts'
import { exited, answering, stalled, stalledAudit, stopRequested } from '../../agents/agents.ts'

export function actor(s: Run) {
  const { role: who, turn } = caller()
  if (!who) return 'user'
  const t = who === 'leader' ? s.leader : task(s, who)
  const last = t?.attempts.at(-1)
  need(t?.state === 'running' && !!turn && (last?.id === turn || last?.live === turn), 'Stale sender or inbox')
  return who
}

export function progressNote(dir: string, note: string) {
  need(text(note) && note.length <= 500, 'Use a one-line note of 1–500 characters')
  return edit(dir, (s) => {
    const who = actor(s)
    need(who !== 'user' && who !== 'leader', 'Only active workers can report progress')
    const t = task(s, who)
    need(!t.userStopped, 'Worker stopped')
    t.attempts.at(-1)!.note = note
    return { task: who, note }
  })
}

export function validateKey(key: string) {
  need(/^[\w.:-]{1,128}$/.test(key), 'Invalid idempotency key')
}
// Adapted from Orca's message-payload and message-agent-views (MIT, see ../store/db/ORCA-LICENSE).
export function messageFields({ subject, priority, threadId, payload }: Fields) {
  const fields: Pick<Message, 'subject' | 'priority' | 'threadId' | 'payload'> = {}
  if (subject !== undefined) {
    need(text(subject) && subject.length <= 256, 'Invalid message subject')
    fields.subject = subject
  }
  if (priority !== undefined) {
    need(['normal', 'high', 'urgent'].includes(priority), 'Use normal, high or urgent priority')
    if (priority !== 'normal') fields.priority = priority
  }
  if (threadId !== undefined) {
    validateKey(threadId)
    fields.threadId = threadId
  }
  if (payload !== undefined) {
    need(typeof payload === 'string' && Buffer.byteLength(payload) <= 16384, 'Use a JSON object up to 16 KiB')
    let value
    try {
      value = JSON.parse(payload, (_key, item) => (Object.is(item, -0) ? 0 : item))
    } catch {
      throw Error('Invalid JSON payload')
    }
    need(value && typeof value === 'object' && !Array.isArray(value), 'Use a JSON object as payload')
    const validate = (item: unknown, depth: number) => {
      need(depth <= 16, 'Payload nesting exceeds 16 levels')
      if (typeof item === 'number') need(Number.isFinite(item), 'Invalid payload number')
      if (item && typeof item === 'object') for (const child of Object.values(item)) validate(child, depth + 1)
    }
    validate(value, 0)
    fields.payload = value
  }
  return fields
}

export function editMessage(
  dir: string,
  key: string | undefined,
  fn: (s: Run, prior?: Message) => Message,
  replyId?: string,
  follow?: FollowUp,
) {
  if (key !== undefined) validateKey(key)
  return edit(dir, fn, { from: caller().role || 'user', key, replyId, follow })
}

export function duplicate(
  prior: Message | undefined,
  from: string,
  to: string,
  kind: string,
  body: string,
  target?: string,
) {
  if (!prior) return
  need(
    prior.from === from &&
      prior.to === to &&
      prior.kind === kind &&
      prior.body === body.toWellFormed() &&
      prior.task === target,
    'Key already used for a different event',
  )
  return { ...prior, duplicate: true } as Message
}

/** An agent's report as a message body. Line breaks and tabs stay, so its Markdown still renders. */
export const report = (value: string) => value.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ' ')

/** CLI messages stay one line. The chat composer and agent reports may span several. */
export function post(
  s: Pick<Run, 'name' | 'tasks' | 'mail'>,
  from: string,
  to: string,
  body: string,
  attempt?: string,
  kind = 'message',
  fields: Partial<Message> = {},
  multiline = false,
) {
  need(
    text(multiline ? body.replace(/[\t\n]/g, ' ') : body) && body.length <= 4000,
    'Message must be ' + (multiline ? '' : 'one line (') + '1–4000 characters' + (multiline ? '' : ')'),
  )
  const target = s.tasks.find((t) => [from, to].includes(t.id))?.id
  const m: Message = {
    id: randomUUID(),
    source: s.name + '/' + from,
    from,
    to,
    // Half of a surrogate pair does not survive storage, and the receipt would no longer match.
    body: body.toWellFormed(),
    attempt,
    task: target,
    kind,
    type: kind,
    at: new Date().toISOString(),
    status: 'queued',
    ...fields,
  }
  if (m.reply) m.threadId ??= m.reply
  ;(s.mail ??= []).push(m)
  return m
}

/** A process that died without reporting leaves the leader one event, so the work does not wait for a person to notice. */
export function noteStalled(s: Run) {
  for (const t of s.tasks.filter(stalled)) {
    const key = 'stalled:' + answering(t)!.id
    if (s.mail?.some((m) => m.key === key)) continue
    post(
      s,
      t.id,
      'leader',
      t.checking
        ? 'Checks stopped before they finished and recorded nothing. Run fleet recover ' +
            t.id +
            ', then fleet finish ' +
            t.id +
            ' and wait for its result.'
        : t.dispatch
          ? 'The launcher exited before the agent started. Run fleet recover ' + t.id + ', then dispatch it again.'
          : 'The process exited without reporting. Run fleet recover ' +
            t.id +
            ' and inspect fleet diff ' +
            t.id +
            ' before resuming.',
      undefined,
      'stalled',
      { key },
    )
  }
  const audit = stalledAudit(s)
  if (audit && !s.mail?.some((m) => m.key === 'stalled:' + audit.id))
    post(
      s,
      'review',
      'leader',
      'The audit stopped without a result. Run fleet recover review, then fleet audit' +
        (audit.plan ? ' --design' : '') +
        ' again.',
      undefined,
      'stalled',
      { key: 'stalled:' + audit.id },
    )
}

/** Checks and reviews outlast the shell command that asks for them. A managed leader gets a receipt at once and the
 *  outcome as an event, the same way a worker reports. */
export interface Background {
  started(receipt: Fields): void
  /** Runs in the transaction that records the outcome, so neither is saved without the other. */
  settled(s: Run, record: CheckRecord, originatingTurn?: string): void
}
export function reportChecks(s: Run, from: string, record: CheckRecord & { reviewAttempt?: Attempt; review?: Fields }) {
  const passed = record.state === 'pass',
    findings: string[] = record.review?.findings ?? []
  post(
    s,
    from,
    'leader',
    report(
      (from === 'review' ? 'Audit ' : 'Checks ') +
        (passed ? 'passed' : 'failed') +
        ' for ' +
        record.commit +
        (passed ? '.' : ': ' + (record.error ?? 'no reason recorded')) +
        findings.map((f) => '\n- ' + f).join(''),
    ).slice(0, 4000),
    record.attempt,
    from === 'review' ? 'audit_done' : 'checks_done',
    {
      outcome: passed ? 'succeeded' : 'failed',
      phase: passed ? 'passed' : 'failed',
      failure: record.reviewAttempt?.failure,
    },
    true,
  )
}

// Match the live host's receipt policy when telling an agent how to handle mail.
export const autoReceipt = (m: Message) => m.from === 'user' && !m.required

/** Project durable events into agent input. Never merge sender text into routing fields. */
export function agentMessages(batch: Message[], live = false) {
  return batch.map((m) => {
    const { id, source, kind, from, to, task, attempt, body, required, reply } = m
    const action = kind === 'question' ? 'reply' : live && autoReceipt(m) ? 'auto' : 'ack'
    const event = {
      id,
      source,
      type: kind,
      kind,
      from,
      to,
      task,
      attempt,
      body,
      action,
      reply,
      ...(m.subject ? { subject: m.subject } : {}),
      ...(m.priority && m.priority !== 'normal' ? { priority: m.priority } : {}),
      ...(m.threadId ? { threadId: m.threadId } : {}),
      ...(m.payload ? { payload: m.payload } : {}),
      ...(from === 'user' && m.images?.length ? { images: m.images } : {}),
      ...(from === 'user' && m.files?.length ? { files: m.files } : {}),
      required: required || undefined,
      redelivered: m.previousTurns?.length ? true : undefined,
    }
    switch (kind) {
      case 'worker_done':
      case 'dispatch_failed':
      case 'audit_done':
      case 'checks_done':
        return { ...event, outcome: m.outcome, phase: m.phase, failure: m.failure }
      case 'decision_resolved':
        return { ...event, gateId: m.gateId, question: m.question }
      case 'handoff':
        return {
          ...event,
          goal: m.goal,
          summary: m.summary,
          reason: m.reason,
          fromVendor: m.fromVendor,
          toVendor: m.toVendor,
        }
      case 'publication_allowed':
        return { ...event, grant: m.grant }
      default:
        return event
    }
  })
}

// Orca's terminal mail pointer carries a check command. Keep large bodies and
// structured payloads off argv. Read by ID because the turn already took them.
export function promptEvents(messages: Message[], stream = false, auto = false) {
  const events = agentMessages(messages, auto)
  if (stream) return events
  return events.map((event) => {
    if (!event.payload && Buffer.byteLength(JSON.stringify(event)) <= 8192) return event
    const { id, type, from, to, action, redelivered } = event
    return { id, type, from, to, action, redelivered, read: ['inbox', '--id', id, '--json'] }
  })
}

export const pointerInstructions =
  'Before handling each event with read, append its read array to the CLI argv prefix and run it. Reading does not acknowledge it.'

// Leave room for the assignment and rules in a single native CLI argument.
// Only reserve the prefix actually included in this turn.
export function promptBatch(messages: Message[], limit = Infinity) {
  let bytes = 2
  const batch: Message[] = []
  for (const message of messages) {
    if (batch.length === limit) break
    bytes += Buffer.byteLength(JSON.stringify(agentMessages([message])[0])) + 1
    if (bytes > 64 * 1024 && batch.length) break
    batch.push(message)
  }
  return batch
}

const untaken = (s: Run) =>
  (s.mail ?? []).filter((m) => m.to === 'leader' && !m.turn && !m.ack && m.status !== 'cancelled')
/** What the leader's next turn takes. An event held back starts no turn, but goes along with one that something else starts. */
export const waiting = (s: Run, now = Date.now()) => {
  const mail = untaken(s)
  return mail.some((m) => !m.notBefore || Date.parse(m.notBefore) <= now) ? mail.sort(byPriority) : []
}
/** How long until an event the leader holds back for falls due, if nothing else waits. */
export function resting(s: Run, now = Date.now()) {
  if (s.leader?.state !== 'idle' || waiting(s, now).length) return 0
  const times = untaken(s).map((m) => Date.parse(m.notBefore!))
  return times.length ? Math.max(1, Math.min(...times) - now) : 0
}

export function reserve(messages: Message[], turn: string) {
  for (const m of messages) {
    m.turn = turn
    m.status = 'claimed'
  }
}

/** Why a worker's turn cannot count as finished, if mail says so: an instruction still wants its receipt, or a message
 *  sent to this turn while it worked was never read. Resuming delivers both. */
export function owedMail(s: Run, name: string, turn: string) {
  const open = (s.mail ?? []).filter((m) => m.to === name && !m.ack)
  if (open.some((m) => m.required)) return 'Unacknowledged instruction. Resume and reconcile before finishing.'
  // An answer that came after its question timed out counts as well.
  if (open.some((m) => ['message', 'reply'].includes(m.kind) && m.status === 'queued' && m.attempt === turn))
    return 'A message arrived that this turn never read. Resume to deliver it.'
}

export function settle(s: Run, attempt: Attempt) {
  // No settled turn still owns a live session, including after its controller died.
  delete attempt.mark
  delete attempt.live
  // The ACP process is gone. Keep the request in history without fabricating a human answer.
  for (const t of [s.leader, ...s.tasks]) {
    if (!t?.gate) continue
    const q = s.mail.find((m) => m.id === t.gate)
    if (q?.permission && q.attempt === attempt.id) {
      q.status = 'cancelled'
      delete t.gate
    }
  }
  for (const m of s.mail ?? [])
    if (m.turn === attempt.id && !m.ack) m.status = attempt.state === 'passed' ? 'unconfirmed' : 'uncertain'
}

/** A turn may end without a word about something only the leader can settle, while someone still waits for it. Offer it
 *  once more. After that the silence is the answer. */
export function offerAgain(s: Run, turn: string) {
  for (const m of s.mail ?? []) {
    if (m.turn !== turn || m.ack || m.previousTurns?.length) continue
    const sender = s.tasks.find((t) => t.id === m.from)
    const attempt = sender && answering(sender)
    const waits = m.kind === 'question' && attempt?.id === m.attempt && !stalled(sender!)
    const lies =
      m.kind === 'stalled' &&
      (sender ? stalled(sender) && m.key === 'stalled:' + attempt!.id : m.key === 'stalled:' + stalledAudit(s)?.id)
    if (!waits && !lies) continue
    m.previousTurns = [turn]
    delete m.turn
    m.status = 'queued'
  }
}

export function confirm(m: Message, by: string) {
  m.ack ??= { by, at: new Date().toISOString() }
  m.status = 'processed'
  return m
}

function visible(m: Message, who: string) {
  if (m.to !== who) return false
  if (who === 'user' || who === 'leader') return true
  return m.turn ? m.turn === caller().turn : !m.attempt || m.attempt === caller().turn
}

export function readDelivery(dir: string, id: string) {
  need(text(id), 'Missing message ID')
  const state = readInbox(dir, { id })
  const who = actor(state)
  const message = state.mail[0]
  need(message, 'Unknown or foreign message')
  if (who !== 'user') {
    const owner = who === 'leader' ? state.leader : task(state, who)
    need(owner && message.to === who && message.turn === owner.attempts.at(-1)?.id, 'Unknown or foreign message')
  }
  return agentMessages([message], who === 'leader' && !!state.leader?.attempts.at(-1)?.live)[0]
}

export function inbox(dir: string, { take, pending, limit, ack: ids, replyTo }: Fields = {}) {
  if (ids !== undefined) {
    need(take, 'Use --ack with --take')
    validateIds(ids)
  }
  if (limit !== undefined) {
    need(/^[1-9]\d{0,3}$/.test(limit) && Number(limit) <= 1000, 'Limit must be 1–1000')
    limit = Number(limit)
  }
  const role = caller().role || 'user'
  const filter = {
    recipient: role === 'user' && !take ? undefined : role,
    turn: role === 'leader' || role === 'user' ? undefined : caller().turn,
    pending,
    replyTo,
    limit: take ? Math.min(limit ?? 50, 50) : limit,
    queued: take,
    exclude: take ? ['decision_gate', 'decision_resolved'] : undefined,
  }
  function select(s: Run) {
    const who = actor(s)
    need((who === 'user' && !take) || s.mail.every((m) => visible(m, who)), 'Foreign inbox')
    if (take) {
      // A live process token spans several turns. Settle mail on the active turn.
      const turn = who === 'user' ? 'user' : (who === 'leader' ? managedLeader(s) : task(s, who)).attempts.at(-1)?.id
      need(turn, 'Missing inbox owner')
      reserve(s.mail, turn)
    }
    return s.mail
  }
  return take
    ? exchangeDeliveries(dir, ids ?? [], authorizeReceipts, { filter, select })
    : select(readInbox(dir, filter))
}

function validateIds(ids: string[]) {
  need(
    Array.isArray(ids) && ids.every(text) && ids.length > 0 && ids.length <= 1000 && new Set(ids).size === ids.length,
    'Supply 1–1000 distinct message IDs',
  )
}
function authorizeReceipts(s: Run) {
  const who = actor(s)
  for (const m of s.mail) {
    need(visible(m, who), 'Unknown or foreign message')
    if (m.required && !m.ack) need(m.turn === caller().turn && m.turn, 'Claim the instruction with inbox --take first')
    need(m.ack || !['decision_gate', 'question'].includes(m.kind), 'Answer the request first')
  }
  return who
}
export function ackBatch(dir: string, ids: string[]) {
  validateIds(ids)
  return exchangeDeliveries(dir, ids, authorizeReceipts)
}

export function ack(dir: string, id: string) {
  return ackBatch(dir, [id])[0]
}

export function openGate(
  dir: string,
  name: string,
  body: string,
  { key, option: options = [], approval = false }: Fields = {},
) {
  if (approval) {
    need(!options.length, 'Approval has fixed choices')
    options = ['approve', 'reject']
  }
  need(
    options.length <= 12 &&
      options.every((v: string) => text(v) && v.length <= 128) &&
      new Set(options).size === options.length,
    'Use up to 12 distinct single-line options',
  )
  return editMessage(dir, key, (s, receipt) => {
    const who = actor(s),
      t = task(s, name)
    need(['user', 'leader', name].includes(who), 'Wrong task')
    const prior = duplicate(receipt, who, 'user', 'decision_gate', body, name)
    if (prior) {
      need(who !== name || prior.attempt === caller().turn, 'Decision belongs to an earlier attempt')
      need(
        !!prior.approval === approval && JSON.stringify(prior.options) === JSON.stringify(options),
        'Decision options changed',
      )
      return prior
    }
    need(!t.rejected || (approval && who === 'user'), 'Only a human may reopen a rejection for approval')
    need(!t.gate && t.state !== 'done', 'Task completed or already waiting for input')
    const m = post(s, who, 'user', body, t.state === 'claimed' ? undefined : t.attempts.at(-1)?.id, 'decision_gate', {
      task: name,
      key,
      options,
      approval,
    })
    t.gate = m.id
    if (who === 'leader') recordLeaderAction(s)
    return m
  })
}

export function gates(dir: string) {
  const s = read(dir),
    who = actor(s)
  const owners: Fields[] = [
    ...(s.leader?.gate && who === 'user' ? [s.leader] : []),
    ...s.tasks.filter((t) => t.gate && ['user', 'leader', t.id].includes(who)),
  ]
  return owners.map((t) => s.mail.find((m) => m.id === t.gate))
}

export function resolveGate(
  dir: string,
  id: string,
  body: string,
  wake: () => void,
  source: 'local' | 'remote' | { attempt: string; device: string } = 'local',
) {
  let notify = false
  const result = edit(dir, (s) => {
    need(actor(s) === 'user', 'Human decision required')
    const q = s.mail?.find((m) => m.id === id && m.kind === 'decision_gate')
    need(q?.task, 'Unknown decision')
    if (source === 'remote') need(!q.permission && !q.approval, 'Review on host')
    if (typeof source === 'object') {
      need(
        q.permission &&
          !q.approval &&
          q.toolChoices &&
          q.options &&
          q.attempt === source.attempt &&
          q.status !== 'cancelled',
        'Stale tool request',
      )
      need(body === 'allow_once' || body === 'reject_once', 'Review on host')
      const label = q.options[q.toolChoices[body]]
      need(text(label), 'Review on host')
      body = label
    }
    const t = q.task === 'leader' ? s.leader : task(s, q.task)
    need(t, 'Unknown decision')
    if (q.ack) {
      const prior = s.mail.find((m) => m.reply === id)
      need(prior?.body === body, 'Decision already recorded')
      return { ...prior, duplicate: true } as Message
    }
    need(t.gate === id, 'Stale decision')
    if (q.permission) {
      const last = t.attempts.at(-1)
      const remote = typeof source === 'object'
      need(
        t.state === 'running' &&
          !t.userStopped &&
          last &&
          last.id === q.attempt &&
          (!remote || (!last.userStopped && !stopRequested(last))) &&
          !exited(last),
        remote ? 'Stale tool request' : 'Expired permission. The process has exited. Run fleet recover ' + q.task,
      )
    }
    need(!q.options?.length || q.options.includes(body), 'Choose a listed decision option')
    delete t.gate
    if (q.approval) {
      need('type' in t, 'Unknown approval task')
      if (body === 'reject') t.rejected = q.id
      else delete t.rejected
    }
    confirm(q, 'user')
    const fields = { task: t.id, gateId: id, question: q.body, permission: q.permission }
    const m = post(s, 'user', t.id, body, q.attempt, 'decision_resolved', { ...fields, reply: id })
    // The waiting process applies a permission answer itself. It is not a new event for any agent.
    if (q.permission) {
      if (typeof source === 'object') m.answeredByDevice = source.device
      m.turn = q.attempt
      confirm(m, t.id)
    } else if (s.leader) {
      post(s, 'user', 'leader', body, q.attempt, 'decision_resolved', fields)
      notify = true
    }
    return m
  })
  // Wake only after the decision is durable and the lock has been released.
  if (notify) wake()
  return result
}

export function failedDispatch(t: Task, error: string) {
  delete t.attemptLimit
  t.state = 'dispatch_failed'
  if (!t.dispatchFailures) t.separateStartFailures = true
  t.dispatchFailures = (t.dispatchFailures ?? 0) + 1
  t.dispatchError =
    error
      .replace(/[\x00-\x1f\x7f]/g, ' ')
      .slice(0, 500)
      .toWellFormed()
      .trim() || 'Launch failed'
  delete t.dispatch
  return { state: t.state, error: t.dispatchError }
}

// A handoff transfers unread mail and outstanding obligations, never uncertain effects.
export function transferMail(s: Run, t: Task) {
  for (const m of s.mail ?? []) {
    if (m.to !== t.id || m.ack || m.kind !== 'message' || (m.turn && !m.required)) continue
    if (m.turn) (m.previousTurns ??= []).push(m.turn)
    delete m.turn
    delete m.attempt
    m.status = 'queued'
  }
}

export function guidance(s: Run, t: Task) {
  const decisions = (s.mail ?? [])
    .filter((m) => m.to === t.id && m.kind === 'decision_resolved' && !m.permission)
    .map((m) => ({ question: m.question, answer: m.body }))
  const from = t.transfer?.from,
    prior = t.transfer && t.attempts.find((r) => r.id === from)
  const previous = prior && { vendor: prior.agent?.vendor, failure: prior.failure, changed: prior.changed }
  // The developer prepares its checkout and tests its own work with the commands delivery will run on the final commit.
  const commands = { setup: s.setup && Object.keys(s.setup).length ? s.setup : undefined, checks: s.checks }
  return {
    type: t.type,
    design: s.design,
    ...commands,
    suggestedSkills: t.skills?.length ? t.skills : undefined,
    previous,
    findings: t.findings,
    decisions: decisions.length ? decisions : undefined,
  }
}

/** The same human-readable choices for a native tool in a Run or a Conversation. */
export function permissionPrompt(request: Fields) {
  const offered: Fields[] = (Array.isArray(request?.options) ? request.options : []).filter((o: Fields) =>
    text(o?.optionId),
  )
  let labels: string[] = offered.map((o) => (text(o.name) ? o.name : o.optionId).slice(0, 128))
  if (new Set(labels).size !== labels.length) labels = offered.map((o) => o.optionId.slice(0, 128))
  if (!offered.length || offered.length > 12 || new Set(labels).size !== labels.length) return
  const call = request.toolCall
  // Some agents put only the tool's name in the title and the command itself in the input or the content.
  const input = call?.rawInput,
    shown = (v: unknown) => (typeof v === 'string' && v.trim() ? v : undefined)
  const line =
    shown(input?.command) ?? shown(input?.commandLine) ?? shown(input?.command_line) ?? shown(input?.CommandLine)
  const command =
    line ??
    (Array.isArray(call?.content)
      ? call.content.map((c: Fields) => shown(c?.content?.text) ?? shown(c?.text)).find(Boolean)
      : undefined)
  const head = String(call?.title ?? call?.kind ?? 'tool call')
  const description =
    (command && !head.includes(command) ? head + ': ' + command : head).replace(/[\x00-\x1f\x7f]/g, ' ').trim() ||
    'tool call'
  const title = description.slice(0, 3000)
  return { offered, labels, title, truncated: title !== description }
}

// An agent asked before acting. Only a human may answer, and only with a choice the agent offered.
export async function permission(
  dir: string,
  name: string,
  attempt: string,
  request: Fields,
  signal: AbortSignal,
  pause: () => void,
) {
  if (signal.aborted) return
  const s = read(dir)
  // The user picks the policy at startup. Under ask, only a leader's own Fleet commands need no answer.
  const own =
    s.permissions !== 'ask'
      ? autoAllow(request)
      : name === 'leader'
        ? ownCommand(request, s.name, s.project?.parent ?? s.root, s.project ? () => taskRoot(s) : undefined)
        : undefined
  if (own) {
    // Keep a count beside the attempt so history shows how much ran without a human answer.
    const current = edit(dir, (state) => {
      const t = name === 'leader' ? state.leader : task(state, name)
      const latest = t?.attempts.at(-1)
      if (!t || latest?.id !== attempt || t.state !== 'running' || t.userStopped) return false
      latest.autoApproved = (latest.autoApproved ?? 0) + 1
      return true
    })
    return current ? own : undefined
  }
  const prompt = permissionPrompt(request)
  if (!prompt) return
  const { offered, labels, title } = prompt
  // Only native requests with an unambiguous one-time pair and a complete
  // command can be reviewed remotely. Never interpret provider labels as policy.
  const allow = offered.findIndex((o) => o.kind === 'allow_once')
  const reject = offered.findIndex((o) => o.kind === 'reject_once')
  const preview = mobileCommand(request)
  const toolChoices =
    allow >= 0 &&
    reject >= 0 &&
    offered.filter((o) => o.kind === 'allow_once' || o.kind === 'reject_once').length === 2 &&
    new Set(offered.map((o) => o.optionId)).size === offered.length &&
    preview &&
    title.includes(preview)
      ? { allow_once: allow, reject_once: reject, command: preview, reason: request.reason }
      : undefined
  const answer = await askPermission(dir, name, attempt, { title, labels, signal, pause, toolChoices })
  return answer === undefined ? undefined : offered[labels.indexOf(answer)]?.optionId
}

// This path always asks a person, including when native tool use is set to auto.
export async function askPermission(
  dir: string,
  name: string,
  attempt: string,
  {
    title,
    labels,
    signal,
    pause,
    toolChoices,
    key,
  }: {
    title: string
    labels: string[]
    toolChoices?: Message['toolChoices']
    signal: AbortSignal
    pause?: () => void
    key?: string
  },
) {
  if (signal.aborted) return
  const gate = edit(dir, (s) => {
    const t = name === 'leader' ? s.leader : task(s, name)
    if (t?.state !== 'running' || t.attempts.at(-1)?.id !== attempt || t.gate || t.userStopped) return
    if (key)
      need(
        !s.mail?.some((m) => m.key === key && m.attempt === attempt && m.permission),
        'Already requested this turn. Do not retry.',
      )
    const m = post(s, name, 'user', 'Permission requested: ' + title, attempt, 'decision_gate', {
      key,
      task: name,
      options: labels,
      permission: true,
      toolChoices,
    })
    t.gate = m.id
    return m.id
  })
  if (!gate) return
  pause?.()
  const watcher = fs.watch(dir)
  let answered = false
  try {
    return await new Promise<string | undefined>((resolve) => {
      const check = () => {
        try {
          const answer = read(dir).mail.find((m) => m.reply === gate && m.kind === 'decision_resolved')
          if (answer) {
            answered = true
            resolve(answer.body)
          }
        } catch {
          /* A later change retries. */
        }
      }
      watcher.on('change', check)
      watcher.on('error', () => resolve(undefined))
      // A file watcher can miss an event on some filesystems. Without this the worker would wait for ever.
      const poll = setInterval(check, 1000)
      const cancel = () => resolve(undefined)
      signal.addEventListener('abort', cancel, { once: true })
      watcher.once('close', () => {
        clearInterval(poll)
        signal.removeEventListener('abort', cancel)
      })
      check()
    })
  } finally {
    watcher.close()
    // The agent withdrew the request or the wait ended. Leave no open decision for a person to answer.
    if (!answered)
      try {
        edit(dir, (state) => {
          const t = name === 'leader' ? state.leader : task(state, name)
          if (t?.gate !== gate) return
          const q = state.mail.find((m) => m.id === gate)
          if (q) q.status = 'cancelled'
          delete t.gate
        })
      } catch {
        /* The attempt's own settlement clears it. */
      }
  }
}
