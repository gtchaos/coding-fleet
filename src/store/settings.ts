import { createHash } from 'node:crypto'
import { credential, saveCredential } from './notification-credentials.ts'
import type { DatabaseSync } from 'node:sqlite'
import { query, transaction } from './db/orchestration-connection.ts'

export interface Settings {
  chatPermissions?: 'ask' | 'auto'
  notify?: { channel: string; additional?: string[]; events?: string[] }
}

// Preferences belong to the OS profile. Opening a blank dashboard must not create a database.
function readSettings(db: DatabaseSync): Settings {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='user_settings'").get()) return {}
  const row = db.prepare('SELECT chat_permissions, notify FROM user_settings WHERE id=1').get()
  const saved: Settings = {}
  if (row?.chat_permissions === 'auto' || row?.chat_permissions === 'ask') saved.chatPermissions = row.chat_permissions
  if (typeof row?.notify === 'string') {
    const { channel, additional, events } = JSON.parse(row.notify)
    saved.notify = { channel, ...(additional ? { additional } : {}), ...(events ? { events } : {}) }
  }
  return saved
}

export function settings(): Settings {
  return query(readSettings) ?? {}
}

export function enabledChannels(saved: Settings['notify']) {
  if (!saved) return ['desktop']
  return saved.channel === 'off' ? [] : [...new Set([saved.channel, ...(saved.additional ?? [])])]
}

export function setEnabled(s: Settings, names: string[]) {
  const [channel = 'off', ...additional] = names
  s.notify = {
    channel,
    ...(additional.length ? { additional } : {}),
    ...(s.notify?.events ? { events: s.notify.events } : {}),
  }
}

// Older profiles can have separate alert and PR addresses. Never silently redirect either one.
export function channelState(db: DatabaseSync | undefined, channel: string) {
  const saved = db && readSettings(db).notify
  const enabled = enabledChannels(saved).includes(channel)
  const installed = (table: string) =>
    db?.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table)
  const revision = installed('notification_groups')
    ? String(db!.prepare('SELECT revision FROM notification_groups WHERE channel=?').get(channel)?.revision ?? '')
    : ''
  const alert =
    installed('notification_credentials') &&
    db!.prepare('SELECT sealed FROM notification_credentials WHERE scope=?').get('alert:' + channel)?.sealed
  const separate = !!alert && !!revision
  const configured = channel === 'desktop' || !!alert || !!revision
  const key = createHash('sha256')
    .update(JSON.stringify([channel, enabled, revision]))
    .update(alert instanceof Uint8Array ? alert : '')
    .digest('hex')
  let target = '',
    locked = false
  if (configured && channel !== 'desktop') {
    try {
      target = credential(db!, (alert ? 'alert:' : 'group:') + channel)
    } catch {
      locked = true
    }
  }
  return { channel, enabled, configured, separate, revision, key, target, locked }
}

export function savedChannel(channel: string) {
  return query((db) => channelState(db, channel)) ?? channelState(undefined, channel)
}

export function saveAlert(channel: string, target: string) {
  update((s, db) => {
    // A direct CLI selection has always replaced the active route. Only Enable adds a recipient.
    if (target && channelState(db, channel).target !== target) saveCredential(db, 'alert:' + channel, target)
    setEnabled(s, channel === 'off' ? [] : [channel])
  })
}

export function chatPermissions() {
  return settings().chatPermissions
}

export function update<T>(change: (current: Settings, db: DatabaseSync) => T) {
  return transaction((db) => {
    db.exec(`CREATE TABLE IF NOT EXISTS user_settings (
      id INTEGER PRIMARY KEY CHECK (id=1),
      chat_permissions TEXT CHECK (chat_permissions IN ('ask','auto')),
      notify TEXT CHECK (notify IS NULL OR (json_valid(notify) AND json_type(notify)='object'))
    ) STRICT`)
    const next = readSettings(db)
    const result = change(next, db)
    db.prepare(`INSERT INTO user_settings(id,chat_permissions,notify) VALUES(1,?,?)
      ON CONFLICT(id) DO UPDATE SET chat_permissions=excluded.chat_permissions,notify=excluded.notify`).run(
      next.chatPermissions ?? null,
      next.notify ? JSON.stringify(next.notify) : null,
    )
    return result
  })
}
