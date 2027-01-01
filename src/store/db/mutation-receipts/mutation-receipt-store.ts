import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Message } from '../../../types.ts'
import type { FollowUp } from '../conversations.ts'
import { query } from '../orchestration-connection.ts'
import { need } from '../../../governance/git.ts'
import { dataPath, homeKey, storedRoot, type RunLocation } from '../runs/home.ts'

export function launchReceipt({ home, root }: RunLocation, key: string) {
  return query((db) => {
    const scope = homeKey(db, home)
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='deleted_launches'").get())
      need(
        !db.prepare('SELECT 1 FROM deleted_launches WHERE home=? AND launch_key=?').get(scope, key),
        'Conversation deleted',
      )
    const row = db
      .prepare(
        `SELECT id,name,COALESCE(data_key,name) AS key,${storedRoot} AS root FROM runs WHERE home=? AND launch_key=?`,
      )
      .get(scope, key)
    if (!row) return
    need(row.root === root, 'Launch receipt unavailable. Inspect the original run before retrying')
    return { id: String(row.id), name: String(row.name), dir: dataPath(home, String(row.key)) }
  })
}

function hash(fields: unknown[]) {
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex')
}

export function caller(run: string, m: Pick<Message, 'from' | 'permission' | 'attempt'>) {
  return hash([run, m.from, m.permission ? m.attempt : null])
}

export interface RequestIdentity {
  from: string
  key?: string
  replyId?: string
  follow?: FollowUp
}
export function findReceipt(db: DatabaseSync, run: string, request: RequestIdentity) {
  if (request.key === undefined) return
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='discarded_requests'").get())
    need(
      !db
        .prepare('SELECT 1 FROM discarded_requests WHERE caller_fingerprint=? AND request_id=?')
        .get(caller(run, request), request.key),
      'Request belongs to rolled back history',
    )
  const result = db
    .prepare('SELECT message_id FROM mutation_receipts WHERE caller_fingerprint=? AND request_id=?')
    .get(caller(run, request), request.key)?.message_id as string | undefined
  if (!result)
    need(
      !db
        .prepare(`SELECT 1 FROM messages m LEFT JOIN mutation_receipts r ON r.message_id=m.id
    WHERE m.run_id=? AND m.from_handle=? AND m.request_id=? AND r.message_id IS NULL LIMIT 1`)
        .get(run, request.from, request.key),
      'Missing message receipt',
    )
  return result
}

export function receiptHash(m: Message) {
  return hash([
    m.kind,
    m.to,
    m.body,
    m.task,
    m.reply,
    !!m.required,
    !!m.approval,
    m.options,
    m.subject,
    m.priority,
    m.threadId,
    m.payload,
  ])
}

// The message is the result. Both records become visible in one commit.
export function recordReceipt(db: DatabaseSync, run: string, m: Message) {
  if (m.key === undefined) return
  db.prepare(`INSERT INTO mutation_receipts(caller_fingerprint,request_id,method,payload_hash,message_id,created_at)
    VALUES(?,?,?,?,?,?)`).run(caller(run, m), m.key, m.kind, receiptHash(m), m.id, m.at)
}
