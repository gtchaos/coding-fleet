import { randomBytes, timingSafeEqual, randomUUID } from 'node:crypto'
import type { Capability } from '../shared/protocol/actions.ts'
import fs from 'node:fs'
import path from 'node:path'
import { need } from '../governance/git.ts'
import { hash, readDevices, validDevice as valid, type Device } from '../store/grants/devices.ts'

// One gateway owns the registry. Only a successful atomic replacement changes
// live grants. A restart invalidates outstanding invitations.
export function registry(dir: string, key: string) {
  const file = path.join(dir, key + '.json')
  let devices = readDevices(file)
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
