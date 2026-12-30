import { createHash } from 'node:crypto'
import os from 'node:os'
import { type Capability, capabilities } from '../../shared/protocol/actions.ts'
import fs from 'node:fs'
import path from 'node:path'
import { need } from '../../governance/git.ts'
import { directory } from '../db/runs/home.ts'
import { folderHome, type workspace } from '../workspace.ts'

export const deviceDirectory = () => path.join(os.homedir(), '.coding-fleet', 'remote')
export const hash = (value: string) => createHash('sha256').update(value).digest('hex')
export interface Device {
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

export function readDevices(file: string) {
  const devices: Device[] = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : []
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
  return devices
}
export const validDevice = (d: Device) => Date.now() < Date.parse(d.paired) + 30 * 86400000

export function devicePermissions(ws: ReturnType<typeof workspace>, origin: string, id: string) {
  const devices = readDevices(path.join(deviceDirectory(), scope(ws, origin) + '.json'))
  return devices.find((d) => d.id === id && validDevice(d))?.allow ?? []
}
