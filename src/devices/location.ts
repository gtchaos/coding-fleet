import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
export const remoteDirectory = () => path.join(os.homedir(), '.coding-fleet', 'remote')
export const hash = (value: string) => createHash('sha256').update(value).digest('hex')
