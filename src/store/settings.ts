import { credential, saveCredential } from './notification-credentials.ts'
import type { DatabaseSync } from 'node:sqlite'
import { query, transaction } from './db/orchestration-connection.ts'

export interface Settings {
  chatPermissions?: 'ask' | 'auto'
  notify?: { channel: string; events?: string[] }
}

// Preferences belong to the OS profile. Opening a blank dashboard must not create a database.
function readSettings(db: DatabaseSync): Settings {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='user_settings'").get()) return {}
  const row = db.prepare('SELECT chat_permissions, notify FROM user_settings WHERE id=1').get()
  const saved: Settings = {}
  if (row?.chat_permissions === 'auto' || row?.chat_permissions === 'ask') saved.chatPermissions = row.chat_permissions
  if (typeof row?.notify === 'string') {
    const { channel, events } = JSON.parse(row.notify)
    saved.notify = { channel, ...(events ? { events } : {}) }
  }
  return saved
}

export function settings(): Settings {
  return query(readSettings) ?? {}
}

export function savedAlert() {
  return query((db) => {
    const saved = readSettings(db).notify
    if (!saved) return
    const target = ['desktop', 'off'].includes(saved.channel) ? '' : credential(db, 'alert:' + saved.channel)
    return { ...saved, target }
  })
}

export function saveAlert(channel: string, target: string) {
  update((s, db) => {
    if (s.notify && s.notify.channel !== channel) saveCredential(db, 'alert:' + s.notify.channel, '')
    saveCredential(db, 'alert:' + channel, target)
    s.notify = { channel, ...(s.notify?.events ? { events: s.notify.events } : {}) }
  })
}

export function chatPermissions() {
  return settings().chatPermissions
}

export function update(change: (current: Settings, db: DatabaseSync) => void) {
  transaction((db) => {
    db.exec(`CREATE TABLE IF NOT EXISTS user_settings (
      id INTEGER PRIMARY KEY CHECK (id=1),
      chat_permissions TEXT CHECK (chat_permissions IN ('ask','auto')),
      notify TEXT CHECK (notify IS NULL OR (json_valid(notify) AND json_type(notify)='object'))
    ) STRICT`)
    const next = readSettings(db)
    change(next, db)
    db.prepare(`INSERT INTO user_settings(id,chat_permissions,notify) VALUES(1,?,?)
      ON CONFLICT(id) DO UPDATE SET chat_permissions=excluded.chat_permissions,notify=excluded.notify`).run(
      next.chatPermissions ?? null,
      next.notify ? JSON.stringify(next.notify) : null,
    )
  })
}
