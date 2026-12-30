import { user_settings } from './db/schema/optional.ts'
import type { DatabaseSync } from 'node:sqlite'
import { query, transaction } from './db/orchestration-connection.ts'

export type WorkMode = 'self' | 'workers'
export interface Settings {
  workMode?: WorkMode
  chatPermissions?: 'ask' | 'auto'
  notify?: { events: string[] }
}

// Preferences belong to the OS profile. Opening a blank dashboard must not create a database.
export function readSettings(db: DatabaseSync): Settings {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='user_settings'").get()) return {}
  const row = db.prepare('SELECT chat_permissions, work_mode, notify FROM user_settings WHERE id=1').get()
  const saved: Settings = {}
  if (row?.work_mode === 'workers') saved.workMode = 'workers'
  if (row?.chat_permissions === 'auto' || row?.chat_permissions === 'ask') saved.chatPermissions = row.chat_permissions
  if (typeof row?.notify === 'string') {
    const { events } = JSON.parse(row.notify)
    if (Array.isArray(events)) saved.notify = { events }
  }
  return saved
}

export function settings(): Settings {
  return query(readSettings) ?? {}
}

export function chatPermissions() {
  return settings().chatPermissions
}

export function update(change: (current: Settings) => void) {
  return transaction((db) => updateSettings(db, change))
}

export function updateSettings(db: DatabaseSync, change: (current: Settings) => void) {
  db.exec(user_settings)
  const next = readSettings(db)
  change(next)
  db.prepare(`INSERT INTO user_settings(id,chat_permissions,notify,work_mode) VALUES(1,?,?,?)
      ON CONFLICT(id) DO UPDATE SET chat_permissions=excluded.chat_permissions,notify=excluded.notify,work_mode=excluded.work_mode`).run(
    next.chatPermissions ?? null,
    next.notify ? JSON.stringify(next.notify) : null,
    next.workMode ?? 'self',
  )
}
