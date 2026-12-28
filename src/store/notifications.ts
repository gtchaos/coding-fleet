import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { query, transaction } from './db/orchestration-connection.ts'
import { credential, saveCredential } from './notification-credentials.ts'
import { need } from '../governance/git.ts'

function installed(db: DatabaseSync, table: string) {
  return db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table)
}

function initialize(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS notification_channels (
    channel TEXT PRIMARY KEY, enabled INTEGER NOT NULL CHECK(enabled IN (0,1)), revision TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS notification_contacts (
    channel TEXT NOT NULL REFERENCES notification_channels(channel) ON DELETE CASCADE,
    alias TEXT NOT NULL, member TEXT NOT NULL, PRIMARY KEY(channel,alias)
  ) STRICT`)
}

function readChannel(db: DatabaseSync | undefined, channel: string) {
  const row =
    db &&
    installed(db, 'notification_channels') &&
    db.prepare('SELECT enabled,revision FROM notification_channels WHERE channel=?').get(channel)
  const desktop = channel === 'desktop'
  const configured = desktop || !!row
  const enabled = row ? row.enabled === 1 : desktop
  const revision = String(row?.revision ?? '')
  const contacts = row
    ? db!.prepare('SELECT alias,member FROM notification_contacts WHERE channel=? ORDER BY alias').all(channel)
    : []
  const members: Record<string, string> = Object.fromEntries(contacts.map((c) => [String(c.alias), String(c.member)]))
  let target = '',
    locked = false
  if (row && !desktop) {
    try {
      target = credential(db!, 'channel:' + channel)
    } catch {
      locked = true
    }
  }
  return { channel, enabled, configured, revision, members, target, locked }
}

export function savedChannel(channel: string) {
  return query((db) => readChannel(db, channel)) ?? readChannel(undefined, channel)
}

export function channelList(names: string[]) {
  const read = (db?: DatabaseSync) => names.map((name) => readChannel(db, name))
  return query(read) ?? read()
}

export function enabledChannels() {
  return (
    query((db) => {
      if (!installed(db, 'notification_channels')) return ['desktop']
      const rows = db.prepare('SELECT channel,enabled FROM notification_channels ORDER BY channel').all()
      const names = rows.filter((row) => row.enabled === 1).map((row) => String(row.channel))
      if (!rows.some((row) => row.channel === 'desktop')) names.unshift('desktop')
      return names
    }) ?? ['desktop']
  )
}

type Change =
  | { action: 'save'; target: string }
  | { action: 'enable' | 'disable' | 'remove' }
  | { action: 'contact'; alias: string; id?: string }

export function changeChannel(channel: string, revision: string, change: Change) {
  transaction((db) => {
    initialize(db)
    const state = readChannel(db, channel)
    need(state.revision === revision, 'Destination changed · reopen /notify')
    if (change.action === 'remove') {
      need(channel !== 'desktop' && state.configured, 'Choose a saved destination')
      db.prepare('DELETE FROM notification_channels WHERE channel=?').run(channel)
      saveCredential(db, 'channel:' + channel, '')
      return
    }
    if (change.action === 'save') saveCredential(db, 'channel:' + channel, change.target)
    else need(state.configured && (!state.locked || change.action === 'disable'), 'Configure this channel first')
    const enabled = change.action === 'enable' || (change.action !== 'disable' && state.enabled)
    db.prepare(`INSERT INTO notification_channels VALUES(?,?,?) ON CONFLICT(channel) DO UPDATE SET
      enabled=excluded.enabled,revision=excluded.revision`).run(channel, Number(enabled), randomUUID())
    if (change.action === 'contact') {
      if (change.id)
        db.prepare('INSERT OR REPLACE INTO notification_contacts VALUES(?,?,?)').run(channel, change.alias, change.id)
      else
        need(
          db.prepare('DELETE FROM notification_contacts WHERE channel=? AND alias=?').run(channel, change.alias)
            .changes,
          'Unknown contact',
        )
    }
  })
}

export function pauseAll() {
  transaction((db) => {
    initialize(db)
    db.prepare("INSERT OR IGNORE INTO notification_channels VALUES('desktop',0,?)").run(randomUUID())
    db.prepare('UPDATE notification_channels SET enabled=0,revision=? WHERE enabled=1').run(randomUUID())
  })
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
