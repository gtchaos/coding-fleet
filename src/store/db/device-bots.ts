import { readSettings, type Settings } from '../settings.ts'
import { deviceBotsTable } from './schema/optional.ts'
import type { DatabaseSync } from 'node:sqlite'
import { need, text } from '../../governance/git.ts'
import { requireCurrentGrant } from '../../devices/registry.ts'
import { requestKey, type RemoteSource } from '../../devices/source.ts'
import { threadTitle } from '../title.ts'
import { query, transaction } from './orchestration-connection.ts'

// A paired Device can save a role for its own chats. It grants no access,
// starts no process and never supplies a route or a workspace to the caller.
interface Profile {
  id: string
  name: string
  role: string
  route: string
  storage: string
  home?: string
}

function available(db: DatabaseSync) {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='device_bots'").get()
}
export function deviceBots(source: RemoteSource): Profile[] {
  return (
    query((db) => {
      if (!available(db)) return []
      return db
        .prepare('SELECT * FROM device_bots WHERE workspace=? AND device=? ORDER BY rowid DESC')
        .all(source.workspace, source.id)
        .map((row) => ({
          id: String(row.id),
          name: String(row.name),
          role: String(row.role),
          route: String(row.route),
          storage: String(row.storage),
          home: row.home === null ? undefined : String(row.home),
        }))
    }) ?? []
  )
}

export function saveDeviceBot(source: RemoteSource, profile: Profile, permitted?: (settings: Settings) => boolean) {
  const { id, role, route, storage } = profile
  requestKey(source, id)
  const name = threadTitle(profile.name)
  need(name.isWellFormed() && name.length <= 40, 'Invalid Bot name')
  need(
    typeof role === 'string' && role.isWellFormed() && text(role.replace(/[\n\t]/g, ' ')) && role.length <= 800,
    'Invalid role',
  )
  return transaction((db) => {
    requireCurrentGrant(source)
    db.exec(deviceBotsTable)
    const keys = [source.workspace, source.id]
    const prior = db.prepare('SELECT * FROM device_bots WHERE workspace=? AND device=? AND id=?').get(...keys, id)
    if (prior) {
      need(
        prior.name === name && prior.role === role && prior.route === route && prior.storage === storage,
        'Request changed',
      )
    } else {
      if (permitted) need(permitted(readSettings(db)), 'Agent policy changed')
      const count = db.prepare('SELECT count(*) AS n FROM device_bots WHERE workspace=? AND device=?').get(...keys)
      need(Number(count?.n) < 100, 'Too many Bots')
      db.prepare('INSERT INTO device_bots(workspace,device,id,name,role,route,storage) VALUES(?,?,?,?,?,?,?)').run(
        ...keys,
        id,
        name,
        role,
        route,
        storage,
      )
    }
    return { id }
  })
}

// Reserve Home in the same transaction as the first input and its receipt.
// The role is ordinary, visible user text, never a privileged instruction.
export function botOpening(
  db: DatabaseSync,
  source: RemoteSource,
  bot: string,
  route: string | null,
  storage: string | null,
) {
  requestKey(source, bot)
  const row =
    available(db) &&
    db
      .prepare('SELECT * FROM device_bots WHERE workspace=? AND device=? AND id=?')
      .get(source.workspace, source.id, bot)
  need(row && row.route === route && row.storage === storage, 'Unknown Bot or changed route')
  return { name: String(row.name), home: row.home, prefix: 'You are ' + row.name + '. ' + row.role + '\n\n' }
}

export function bindHome(db: DatabaseSync, source: RemoteSource, bot: string, home: string) {
  const result = db
    .prepare('UPDATE device_bots SET home=? WHERE workspace=? AND device=? AND id=? AND home IS NULL')
    .run(home, source.workspace, source.id, bot)
  need(result.changes === 1, 'Home already open')
}
export function isHome(db: DatabaseSync, home: string) {
  return available(db) && !!db.prepare('SELECT 1 FROM device_bots WHERE home=?').get(home)
}
