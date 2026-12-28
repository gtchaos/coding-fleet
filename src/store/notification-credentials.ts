import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'

// Keep the key outside the database and its backups. Only publish a complete
// private key, even when two Fleet processes save their first destination.
function profileKey(create: boolean) {
  const dir = path.join(os.homedir(), '.coding-fleet', 'credentials')
  const file = path.join(dir, 'notify.key')
  if (create) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const owner = process.getuid?.()
  const parent = fs.lstatSync(dir)
  if (!parent.isDirectory() || parent.uid !== owner || parent.mode & 0o077) throw Error()
  if (create && !fs.existsSync(file)) {
    const tmp = path.join(dir, randomUUID())
    fs.writeFileSync(tmp, randomBytes(32), { flag: 'wx', mode: 0o600, flush: true })
    try {
      fs.linkSync(tmp, file)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    } finally {
      fs.unlinkSync(tmp)
    }
  }
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    const st = fs.fstatSync(fd)
    if (!st.isFile() || st.uid !== owner || st.mode & 0o077 || st.size !== 32) throw Error()
    return fs.readFileSync(fd)
  } finally {
    fs.closeSync(fd)
  }
}

export function saveCredential(db: DatabaseSync, scope: string, target: string) {
  db.exec('CREATE TABLE IF NOT EXISTS notification_credentials (scope TEXT PRIMARY KEY, sealed BLOB NOT NULL) STRICT')
  if (!target) {
    db.prepare('DELETE FROM notification_credentials WHERE scope=?').run(scope)
    return
  }
  const existing = db.prepare('SELECT 1 FROM notification_credentials LIMIT 1').get()
  try {
    const nonce = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', profileKey(!existing), nonce)
    cipher.setAAD(Buffer.from(scope))
    const sealed = Buffer.concat([nonce, cipher.update(target, 'utf8'), cipher.final(), cipher.getAuthTag()])
    db.prepare('INSERT OR REPLACE INTO notification_credentials(scope,sealed) VALUES(?,?)').run(scope, sealed)
  } catch {
    throw Error(
      'Cannot save notification credential. Check ~/.coding-fleet/credentials/notify.key and its private permissions.',
    )
  }
}

export function credential(db: DatabaseSync, scope: string) {
  try {
    const bytes = db.prepare('SELECT sealed FROM notification_credentials WHERE scope=?').get(scope)?.sealed
    if (!(bytes instanceof Uint8Array)) throw Error()
    const decipher = createDecipheriv('aes-256-gcm', profileKey(false), bytes.subarray(0, 12))
    decipher.setAAD(Buffer.from(scope))
    decipher.setAuthTag(bytes.subarray(-16))
    return Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString('utf8')
  } catch {
    throw Error(
      'Cannot open notification credential. Restore the private notify.key or remove the destination and set it up again.',
    )
  }
}
