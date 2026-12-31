import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
const profile = () => path.join(os.homedir(), '.coding-fleet')
export const remoteDirectory = () => path.join(profile(), 'remote')
export const deviceFile = () => path.join(profile(), 'fleet-devices.json')
export const hash = (value: string) => createHash('sha256').update(value).digest('hex')
