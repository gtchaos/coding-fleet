import type { DatabaseSync } from 'node:sqlite'
import { generateId } from './generated-id.ts'
import { need } from '../../governance/git.ts'

// A report can only be released to a separately approved local Workers audience.
// Apply the same test at admission, claim, submission and delivery.
export const reportAllowed = `(rule.result_chat IS NULL OR EXISTS (
  SELECT 1 FROM conversations audience WHERE audience.id=rule.result_chat
  AND audience.owner=origin.owner AND audience.origin_root_id=origin.origin_root_id
  AND audience.route=origin.route AND audience.native_scope=origin.native_scope
  AND audience.work_mode='workers' AND audience.permissions='ask' AND audience.paused=0))`

export function approvedTargets(db: DatabaseSync, id: string) {
  return db
    .prepare(`SELECT 1 FROM automations rule JOIN conversations origin ON rule.conversation_id=origin.id
 WHERE rule.id=? AND origin.paused=0 AND origin.work_mode='workers' AND origin.permissions='ask' AND ${reportAllowed}`)
    .get(id)
}
export function checkResultTarget(db: DatabaseSync, id: string) {
  need(approvedTargets(db, id), 'Automation result destination unavailable')
}

export function deliverReports(db: DatabaseSync, id: string, source?: string) {
  const pending = db
    .prepare(`SELECT p.source_id,rule.result_chat FROM automation_reports p
 JOIN automations rule ON rule.id=p.automation_id
 JOIN conversations origin ON rule.conversation_id=origin.id
 JOIN conversation_items i ON i.id=p.source_id
 JOIN conversations execution ON execution.id=i.conversation_id
 WHERE p.automation_id=? AND p.item_id IS NULL AND (? IS NULL OR p.source_id=?)
 AND rule.revoked=0 AND origin.paused=0 AND origin.work_mode='workers' AND origin.permissions='ask'
 AND execution.origin_root_id=origin.origin_root_id AND execution.owner=origin.owner AND execution.paused=0
 AND execution.work_mode='workers' AND execution.permissions='ask'
 AND execution.route=origin.route AND execution.native_scope=origin.native_scope
 AND (i.kind='reply' OR EXISTS (SELECT 1 FROM conversation_results WHERE item_id=i.id))
 AND rule.result_chat IS NOT NULL AND ${reportAllowed}
 ORDER BY i.sequence LIMIT 50`)
    .all(id, source ?? null, source ?? null)
  for (const row of pending) {
    const item = generateId('report')
    db.prepare("INSERT INTO conversation_items(id,conversation_id,kind,body) VALUES(?,?,'report','')").run(
      item,
      row.result_chat,
    )
    db.prepare('UPDATE automation_reports SET item_id=? WHERE source_id=?').run(item, row.source_id)
  }
  return pending.length
}

export function recordReport(db: DatabaseSync, input: string, source: string) {
  const rule = db
    .prepare(`SELECT rule.id FROM conversation_items i JOIN automations rule ON rule.id=i.automation_id
 WHERE i.id=? AND rule.result_chat IS NOT NULL`)
    .get(input)
  if (!rule) return
  const id = String(rule.id)
  db.prepare('INSERT INTO automation_reports(source_id,automation_id) VALUES(?,?)').run(source, id)
  // A failed destination write must not discard the only confirmed answer.
  db.exec('SAVEPOINT report')
  try {
    deliverReports(db, id, source)
  } catch {
    db.exec('ROLLBACK TO report')
  }
  db.exec('RELEASE report')
}
