// Adapted from stablyai/orca fe38095e, MIT (see ORCA-LICENSE).
import { randomBytes } from 'node:crypto'

export function generateId(prefix: string) {
  return prefix + '_' + randomBytes(12).toString('hex')
}
