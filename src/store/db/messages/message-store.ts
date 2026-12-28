import { MAIL_PRIORITY_ORDER_SQL } from './message-priority-order.ts'
import type { DatabaseSync } from 'node:sqlite'
import { need } from '../../../governance/git.ts'
import type { Fields, Message } from '../../../types.ts'
import { receiptHash, caller } from '../mutation-receipts/mutation-receipt-store.ts'

export interface MailFilter {
  recipient?: string
  id?: string
  ids?: string[]
  replyTo?: string
  question?: string
  queued?: boolean
  pending?: boolean
  limit?: number
  conversation?: boolean
  before?: string
  exclude?: string[]
  turn?: string
}
export function loadMessages(db: DatabaseSync, run: string, filter: MailFilter = {}) {
  const where = ['m.run_id=?']
  const values = [run]
  if (filter.conversation)
    where.push(
      "(m.type='worker_done' OR (m.type IN ('message','objective') AND (m.from_handle='user' OR m.to_handle='user')))",
    )
  if (filter.before !== undefined) {
    where.push('m.sequence < (SELECT sequence FROM messages WHERE run_id=? AND id=?)')
    values.push(run, filter.before)
  }
  if (filter.recipient !== undefined) {
    where.push('m.to_handle=?')
    values.push(filter.recipient)
  }
  if (filter.replyTo !== undefined) {
    where.push('m.reply_to=?')
    values.push(filter.replyTo)
  }
  if (filter.id !== undefined) {
    where.push('m.id=?')
    values.push(filter.id)
  }
  // Start with the bounded ID list or outstanding deliveries, even when the
  // planner could avoid a sort by walking the entire Run in sequence order.
  const delivery = " LEFT JOIN deliveries d ON d.message_id=m.id AND d.status!='fenced'"
  let source = 'messages m' + delivery
  if (filter.ids) {
    source = 'json_each(?) chosen CROSS JOIN messages m ON m.id=chosen.value' + delivery
    values.unshift(JSON.stringify(filter.ids))
  } else if (filter.question) {
    source =
      '(SELECT ? AS id UNION ALL SELECT id FROM messages WHERE run_id=? AND reply_to=?) selected CROSS JOIN messages m ON m.id=selected.id' +
      delivery
    values.unshift(filter.question, run, filter.question)
  } else if (filter.queued || filter.pending) {
    source = 'deliveries d INDEXED BY pending_delivery CROSS JOIN messages m ON m.id=d.message_id'
    where.push("d.run_id=? AND d.status='outstanding' AND d.phase!='cancelled'")
    values.push(run)
    if (filter.recipient !== undefined) {
      where.push('d.mailbox_handle=?')
      values.push(filter.recipient)
    }
  }
  if (filter.turn !== undefined) {
    where.push('(d.consumer=? OR (d.consumer IS NULL AND (d.attempt IS NULL OR d.attempt=?)))')
    values.push(filter.turn, filter.turn)
  }
  if (filter.exclude?.length) {
    where.push('m.type NOT IN (' + filter.exclude.map(() => '?').join(',') + ')')
    values.push(...filter.exclude)
  }
  const newest = !!filter.limit && !filter.queued && !filter.pending
  const order = filter.queued ? MAIL_PRIORITY_ORDER_SQL : newest ? 'm.sequence DESC' : 'm.sequence'
  if (filter.queued) where.push("d.phase='queued'")
  const rows = db
    .prepare(`SELECT CASE WHEN d.consumer_generation>0 THEN (
      SELECT json_group_array(consumer ORDER BY consumer_generation) FROM deliveries
      WHERE message_id=m.id AND status='fenced') END AS history,
    m.id,m.from_handle AS sender,m.to_handle AS recipient,m.type AS kind,m.body,m.created_at,m.payload,m.runtime_fields,m.reply_to,m.thread_id,m.priority,m.subject,
    d.consumer_generation AS generation,d.attempt,d.consumer,d.phase AS status,d.ack_by,d.acknowledged_at AS ack_at,m.request_id,r.request_id AS receipt,r.payload_hash,r.method,r.caller_fingerprint
    FROM ${source}
    LEFT JOIN mutation_receipts r ON r.message_id=m.id
    WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT ?`)
    .all(...values, filter.limit ?? -1) as Fields[]
  if (newest) rows.reverse()
  return rows.map((row) => {
    const history = row.history ? JSON.parse(row.history) : undefined
    need(row.status && row.generation === (history?.length ?? 0), 'Missing delivery evidence')
    const m: Message = {
      ...JSON.parse(row.runtime_fields),
      type: row.kind,
      id: row.id,
      from: row.sender,
      to: row.recipient,
      kind: row.kind,
      body: row.body,
      at: row.created_at,
      status: row.status,
    }
    if (row.subject) m.subject = row.subject
    if (row.priority !== 'normal') m.priority = row.priority
    if (row.thread_id !== null) m.threadId = row.thread_id
    if (row.reply_to !== null) m.reply = row.reply_to
    if (row.payload !== null) m.payload = JSON.parse(row.payload)
    if (row.attempt !== null) m.attempt = row.attempt
    if (row.consumer !== null) m.turn = row.consumer
    if (row.ack_by !== null) m.ack = { by: row.ack_by, at: row.ack_at }
    if (history) m.previousTurns = history
    need(row.request_id === row.receipt, 'Missing message receipt')
    if (row.request_id !== null) {
      need(row.method === m.kind && row.caller_fingerprint === caller(run, m), 'Invalid message receipt')
      need(receiptHash(m) === row.payload_hash, 'Message does not match its receipt')
      m.key = row.request_id
    }
    return m
  })
}
