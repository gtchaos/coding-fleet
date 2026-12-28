import { randomBytes, createHash, timingSafeEqual, randomUUID } from 'node:crypto'
import os from 'node:os'
import { type Capability, capabilities } from './access.ts'
import fs from 'node:fs'
import path from 'node:path'
import { need } from '../governance/git.ts'
import { directory } from '../store/db/runs/home.ts'
import { folderHome, type workspace } from '../store/workspace.ts'

export const deviceDirectory = () => path.join(os.homedir(), '.coding-fleet', 'remote')
const hash = (value: string) => createHash('sha256').update(value).digest('hex')
interface Device {
  id: string
  digest: string
  paired: string
  allow?: Capability[]
}
export function scope(ws: ReturnType<typeof workspace>, origin: string) {
  for (const home of new Set([ws.home, folderHome(ws.root)])) {
    if (fs.lstatSync(home, { throwIfNoEntry: false }))
      need(fs.realpathSync(home) === home && fs.lstatSync(home).isDirectory(), 'Unsafe Run home')
  }
  return hash(
    JSON.stringify([
      origin,
      ws.root,
      directory(ws.root),
      ws.home,
      ws.repository ? directory(path.dirname(ws.home)) : null,
    ]),
  )
}

// One gateway owns the registry. Only a successful atomic replacement changes
// live grants. A restart invalidates outstanding invitations.
export function registry(dir: string, key: string) {
  const file = path.join(dir, key + '.json')
  let devices: Device[] = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : []
  need(
    Array.isArray(devices) &&
      devices.every(
        (d) =>
          typeof d.id === 'string' &&
          /^[a-f0-9]{64}$/.test(d.digest) &&
          typeof d.paired === 'string' &&
          (d.allow === undefined || (Array.isArray(d.allow) && d.allow.every((c) => capabilities.includes(c)))),
      ),
    'Invalid device registry',
  )
  const valid = (d: Device) => Date.now() < Date.parse(d.paired) + 30 * 86400000
  let offer: { code: string; expires: number; allow: Capability[] } | undefined
  function save(next: Device[]) {
    const tmp = file + '.' + randomUUID()
    fs.writeFileSync(tmp, JSON.stringify(next), { flag: 'wx', mode: 0o600, flush: true })
    fs.renameSync(tmp, file)
    devices = next
  }
  return {
    invite(allow: Capability[] = []) {
      offer = { allow, code: randomBytes(12).toString('base64url'), expires: Date.now() + 300000 }
      return offer.code
    },
    exchange(code: string, replace?: string) {
      if (
        !offer ||
        Date.now() >= offer.expires ||
        Buffer.byteLength(code) !== 16 ||
        !timingSafeEqual(Buffer.from(code), Buffer.from(offer.code))
      )
        return
      const token = randomBytes(32).toString('base64url')
      save([
        ...devices.filter((d) => valid(d) && d.id !== replace),
        { id: randomUUID(), paired: new Date().toISOString(), digest: hash(token), allow: offer.allow },
      ])
      offer = undefined
      return token
    },
    identify(token: string) {
      if (!/^[\w-]{43}$/.test(token)) return
      const digest = Buffer.from(hash(token))
      return devices.find((d) => valid(d) && timingSafeEqual(Buffer.from(d.digest), digest))?.id
    },
    active: (id: string) => devices.some((d) => d.id === id && valid(d)),
    permissions: (id: string) => devices.find((d) => d.id === id && valid(d))?.allow ?? [],
    list: () => devices.filter(valid).map(({ id, paired, allow = [] }) => ({ id, paired, allow })),
    revoke(id: string) {
      const next = devices.filter((d) => d.id !== id)
      need(next.length < devices.length, 'Unknown device')
      save(next)
    },
  }
}
