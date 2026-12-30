import type { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import type { Checks } from '../../types.ts'
import { need, validChecks } from '../../governance/git.ts'
import { query, transaction } from './orchestration-connection.ts'
import { approvedTargets, checkResultTarget } from './automation-reports.ts'
import { generateId } from './generated-id.ts'

export interface Schedule {
  minutes: number
  check?: Checks
  base?: string
}

export interface ScheduledRule extends Schedule {
  generation: string
  paused: boolean
  next: number
  online?: boolean
  lastAdmitted?: number
  last?: { slot: number; slots: number; outcome: string; detail?: string; finished?: number }
}

export function validateSchedule(spec: Schedule) {
  need(
    Number.isInteger(spec?.minutes) && spec.minutes >= 1 && spec.minutes <= 10080,
    'Use an interval of 1–10080 minutes',
  )
  if (spec.check === undefined) {
    need(spec.base === undefined, 'Unexpected check base')
    return
  }
  need(
    validChecks(spec.check) &&
      Object.keys(spec.check).length === 1 &&
      JSON.stringify(spec.check).length <= 4000 &&
      !/[\u007f-\u009f\u2028-\u202e\u2066-\u2069]/u.test(JSON.stringify(spec.check)),
    'Use one named check with an argv array',
  )
  need(typeof spec.base === 'string' && /^[0-9a-f]{40,64}$/.test(spec.base), 'Missing check base')
}

export function scheduleStatus(db: DatabaseSync, id: string): ScheduledRule | undefined {
  const row = db
    .prepare(`SELECT s.*,o.slot,o.slots,o.outcome,o.detail,o.finished_at,
    (SELECT finished_at FROM automation_occurrences WHERE automation_id=s.automation_id AND outcome='admitted' ORDER BY slot DESC LIMIT 1) AS last_admitted
    FROM automation_schedules s
    LEFT JOIN automation_occurrences o ON o.automation_id=s.automation_id AND o.slot=(
      SELECT max(slot) FROM automation_occurrences WHERE automation_id=s.automation_id)
    WHERE s.automation_id=?`)
    .get(id)
  if (!row) return
  return {
    minutes: Number(row.minutes),
    generation: String(row.generation),
    next: Number(row.next_at),
    paused: !!row.paused,
    ...(row.last_admitted !== null ? { lastAdmitted: Number(row.last_admitted) } : {}),
    ...(row.precheck ? { check: JSON.parse(String(row.precheck)), base: String(row.base) } : {}),
    ...(row.outcome
      ? {
          last: {
            slot: Number(row.slot),
            slots: Number(row.slots),
            outcome: String(row.outcome),
            ...(row.detail ? { detail: String(row.detail) } : {}),
            ...(row.finished_at !== null ? { finished: Number(row.finished_at) } : {}),
          },
        }
      : {}),
  }
}

export function retireCheck(db: DatabaseSync, id: string, reason: string, now: number) {
  db.prepare(`UPDATE automation_occurrences SET outcome='rejected',detail=?,finished_at=?
    WHERE automation_id=? AND outcome='checking'`).run(reason, now, id)
}

type Receipt = { conversation: string; input: string }
type Enqueue = (db: DatabaseSync, conversation: string, id: string, request: string) => Receipt
type Access = (db: DatabaseSync, conversation: string, start: boolean) => void

function skipGap(db: DatabaseSync, id: string, due: number, interval: number, now: number) {
  if (now < due) return
  const slots = Math.floor((now - due) / interval) + 1
  db.prepare(`INSERT INTO automation_occurrences(automation_id,slot,slots,outcome,detail,finished_at)
    VALUES(?,?,?,'skipped','offline',?)`).run(id, due, slots, now)
  db.prepare('UPDATE automation_schedules SET next_at=? WHERE automation_id=?').run(due + slots * interval, id)
}

// Recovery reuses the exact Run. A subsequent turn belongs to the
// leader's normal wake policy, even if the same rule runs again.
export function queuedRuns(db: DatabaseSync, source: { conversation: string } | { rule: string }) {
  const where = 'rule' in source ? 'a.id=?' : '(i.conversation_id=? OR a.conversation_id=?)'
  const args = 'rule' in source ? [source.rule] : [source.conversation, source.conversation]
  return db
    .prepare(`SELECT r.name,r.id FROM conversation_items i
 JOIN automations a ON a.id=i.automation_id JOIN runs r ON r.id=i.run_id
 WHERE i.kind='work' AND ${where} AND a.revoked=0 AND r.history_count=0
 AND json_extract(r.metadata,'$.leader.state')='queued'
 AND json_array_length(r.metadata,'$.leader.attempts')=0
 AND NOT EXISTS(SELECT 1 FROM archived_runs WHERE run_id=r.id)`)
    .all(...args)
    .map((r) => ({ name: String(r.name), run: String(r.id) }))
}

export function schedules(access: Access, enqueue: Enqueue) {
  function configure(conversation: string, id: string, spec: Schedule, previous?: string, now = Date.now()) {
    validateSchedule(spec)
    return transaction((db) => {
      access(db, conversation, true)
      need(
        db.prepare('SELECT 1 FROM automations WHERE id=? AND conversation_id=? AND revoked=0').get(id, conversation),
        'Unknown or revoked automation',
      )
      checkResultTarget(db, id)
      const current = scheduleStatus(db, id)
      const generation = randomUUID()
      const interval = spec.minutes * 60000
      if (current) {
        need(
          previous === current.generation &&
            spec.minutes === current.minutes &&
            spec.base === current.base &&
            JSON.stringify(spec.check) === JSON.stringify(current.check),
          'Schedule changed. Review it again.',
        )
        retireCheck(db, id, 'interrupted', now)
        skipGap(db, id, current.next, interval, now)
        db.prepare('UPDATE automation_schedules SET generation=?,paused=0 WHERE automation_id=?').run(generation, id)
      } else {
        need(previous === undefined, 'Unknown schedule')
        db.prepare(`INSERT INTO automation_schedules(automation_id,minutes,precheck,base,generation,next_at)
          VALUES(?,?,?,?,?,?)`).run(
          id,
          spec.minutes,
          spec.check ? JSON.stringify(spec.check) : null,
          spec.base ?? null,
          generation,
          now + interval,
        )
      }
      return scheduleStatus(db, id)!
    })
  }
  function pause(conversation: string, id: string, generation: string) {
    transaction((db) => {
      access(db, conversation, false)
      need(
        db
          .prepare(`UPDATE automation_schedules SET paused=1,generation=? WHERE automation_id=? AND generation=?
        AND automation_id IN (SELECT id FROM automations WHERE conversation_id=? AND revoked=0)`)
          .run(randomUUID(), id, generation, conversation).changes,
        'Schedule changed. Review it again.',
      )
      retireCheck(db, id, 'paused', Date.now())
    })
  }
  // A tick has no RPC entry point. Only a Runtime holding this activation can reserve it.
  function active(db: DatabaseSync, id: string, generation: string) {
    return db
      .prepare(`SELECT a.conversation_id,s.next_at,s.minutes FROM automation_schedules s
      JOIN automations a ON a.id=s.automation_id WHERE a.id=? AND a.revoked=0 AND s.paused=0 AND s.generation=?`)
      .get(id, generation)
  }
  function reserve(id: string, generation: string, now = Date.now()) {
    return transaction((db) => {
      const rule = active(db, id, generation)
      if (!rule) return
      const slot = Number(rule.next_at)
      const interval = Number(rule.minutes) * 60000
      if (now < slot) return { next: slot }
      if (now >= slot + interval) {
        skipGap(db, id, slot, interval, now)
        return { next: scheduleStatus(db, id)!.next }
      }
      db.prepare(`INSERT INTO automation_occurrences(automation_id,slot,outcome) VALUES(?,?,'checking')`).run(id, slot)
      db.prepare('UPDATE automation_schedules SET next_at=? WHERE automation_id=?').run(slot + interval, id)
      return { slot, next: slot + interval, conversation: String(rule.conversation_id) }
    })
  }
  function finish(
    id: string,
    generation: string,
    slot: number,
    refusal?: { outcome: 'skipped' | 'rejected'; detail: string },
    now = Date.now(),
  ) {
    return transaction((db) => {
      const rule = active(db, id, generation)
      if (
        !rule ||
        !db
          .prepare(`SELECT 1 FROM automation_occurrences WHERE automation_id=? AND slot=? AND outcome='checking'`)
          .get(id, slot)
      )
        return
      if (!approvedTargets(db, id)) refusal = { outcome: 'rejected', detail: 'target or approval changed' }
      const receipt = refusal ? undefined : enqueue(db, String(rule.conversation_id), id, generateId('tick'))
      db.prepare(
        `UPDATE automation_occurrences SET outcome=?,detail=?,finished_at=?,input_id=? WHERE automation_id=? AND slot=?`,
      ).run(refusal?.outcome ?? 'admitted', refusal?.detail ?? null, now, receipt?.input ?? null, id, slot)
      return receipt
    })
  }
  function pending(id: string, generation: string) {
    return (
      query((db) => {
        if (!active(db, id, generation)) return []
        return db
          .prepare(`SELECT DISTINCT i.conversation_id FROM automation_occurrences o
        JOIN conversation_items i ON i.id=o.input_id LEFT JOIN conversation_attempts t ON t.id=i.attempt_id
        WHERE o.automation_id=? AND i.kind='automation' AND (i.attempt_id IS NULL OR t.phase IN ('claimed','submitting'))`)
          .all(id)
          .map((row) => String(row.conversation_id))
      }) ?? []
    )
  }
  function pendingWork(id: string, generation: string) {
    return (
      query((db) => {
        if (!active(db, id, generation)) return []
        return queuedRuns(db, { rule: id })
      }) ?? []
    )
  }
  // Keep the restoration fence until the command has actually exited, even
  // when another request has already paused or revoked the rule.
  function supervise(id: string, generation: string, slot: number, record?: import('../../types.ts').Supervision) {
    transaction((db) => {
      if (record) {
        need(active(db, id, generation), 'Schedule changed')
        if (!record.pid) checkResultTarget(db, id)
      }
      const saved = db
        .prepare(`UPDATE automation_occurrences SET supervision=? WHERE automation_id=? AND slot=?
        AND (? IS NULL OR outcome='checking')`)
        .run(record ? JSON.stringify(record) : null, id, slot, record ? 1 : null)
      if (record) need(saved.changes, 'Scheduled check no longer active')
    })
  }
  return { configure, pause, reserve, finish, pending, pendingWork, supervise }
}
