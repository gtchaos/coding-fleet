import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { query, transaction } from './db/orchestration-connection.ts'
import { credential, saveCredential } from './notification-credentials.ts'
import { need } from '../governance/git.ts'

function installed(db: DatabaseSync, table: string) {
  return db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table)
}

function checkRevision(db: DatabaseSync, channel: string, revision: string) {
  const current = db.prepare('SELECT revision FROM notification_groups WHERE channel=?').get(channel)
  need((current?.revision ?? '') === revision, 'PR group changed · reopen /notify')
}
export function saveGroup(channel: string, hook: string, revision: string) {
  transaction((db) => writeGroup(db, channel, hook, revision))
}

export function writeGroup(db: DatabaseSync, channel: string, hook: string, revision: string) {
  db.exec(`CREATE TABLE IF NOT EXISTS notification_groups (channel TEXT PRIMARY KEY,revision TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS notification_members (
        channel TEXT NOT NULL REFERENCES notification_groups(channel) ON DELETE CASCADE,
        alias TEXT NOT NULL, member TEXT NOT NULL, PRIMARY KEY(channel,alias)
      ) STRICT`)
  checkRevision(db, channel, revision)
  saveCredential(db, 'group:' + channel, hook)
  if (hook)
    db.prepare(
      'INSERT INTO notification_groups VALUES(?,?) ON CONFLICT(channel) DO UPDATE SET revision=excluded.revision',
    ).run(channel, randomUUID())
  else db.prepare('DELETE FROM notification_groups WHERE channel=?').run(channel)
}

export function saveMember(channel: string, revision: string, alias: string, id?: string) {
  transaction((db) => {
    need(
      installed(db, 'notification_groups') &&
        db.prepare('SELECT 1 FROM notification_groups WHERE channel=?').get(channel),
      'Set up a PR group first',
    )
    checkRevision(db, channel, revision)
    db.prepare('UPDATE notification_groups SET revision=? WHERE channel=?').run(randomUUID(), channel)
    if (id) db.prepare('INSERT OR REPLACE INTO notification_members VALUES(?,?,?)').run(channel, alias, id)
    else
      need(
        db.prepare('DELETE FROM notification_members WHERE channel=? AND alias=?').run(channel, alias).changes,
        'Unknown member',
      )
  })
}

export function savedGroup(channel: string) {
  return query((db) => {
    if (!installed(db, 'notification_groups')) return
    const group = db.prepare('SELECT revision FROM notification_groups WHERE channel=?').get(channel)
    if (!group) return
    const rows = db.prepare('SELECT alias,member FROM notification_members WHERE channel=?').all(channel)
    return {
      revision: String(group.revision),
      hook: credential(db, 'group:' + channel),
      members: Object.fromEntries(rows.map((row) => [String(row.alias), String(row.member)])),
    }
  })
}

export function groupDirectory() {
  return (
    query((db) => {
      if (!installed(db, 'notification_groups')) return []
      return db
        .prepare('SELECT channel,revision FROM notification_groups ORDER BY channel')
        .all()
        .map(({ channel, revision }) => ({
          revision: String(revision),
          channel: String(channel),
          aliases: db
            .prepare('SELECT alias FROM notification_members WHERE channel=? ORDER BY alias')
            .all(channel)
            .map((row) => String(row.alias)),
        }))
    }) ?? []
  )
}

// A receipt is metadata only. Never persist payloads, service replies or addresses.
export function beginDelivery(channel: string, kind: string, verify?: () => void) {
  return transaction((db) => {
    // Recheck the user's destination after waiting for the SQLite writer.
    verify?.()
    db.exec(`CREATE TABLE IF NOT EXISTS notification_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT, time INTEGER NOT NULL, channel TEXT NOT NULL,
      kind TEXT NOT NULL, outcome TEXT NOT NULL
    ) STRICT`)
    const id = db
      .prepare("INSERT INTO notification_history(time,channel,kind,outcome) VALUES(?,?,?,'unconfirmed')")
      .run(Date.now(), channel, kind).lastInsertRowid
    db.prepare('DELETE FROM notification_history WHERE id<=?').run(Number(id) - 100)
    return Number(id)
  })
}

export function finishDelivery(id: number, outcome: string) {
  try {
    transaction((db) =>
      db
        .prepare('UPDATE notification_history SET outcome=? WHERE id=?')
        .run(
          outcome === 'sent' || outcome === 'submitted'
            ? outcome
            : outcome.startsWith('failed')
              ? 'failed'
              : 'unconfirmed',
          id,
        ),
    )
  } catch {
    // A missing acknowledgement cannot justify a second send.
  }
}

export function deliveryHistory() {
  return (
    query((db) => {
      if (!installed(db, 'notification_history')) return []
      return db
        .prepare('SELECT time, channel, kind, outcome FROM notification_history ORDER BY id DESC LIMIT 100')
        .all()
        .map((row) => ({
          time: Number(row.time),
          channel: String(row.channel),
          kind: String(row.kind),
          outcome: String(row.outcome),
        }))
    }) ?? []
  )
}
