import { acquire } from '../../store/lock.ts'
import { need } from '../../governance/git.ts'
import { discover, terminalDirectory } from './endpoint.ts'

// Hold while draining. Existing controllers, stop and idle retirement
// must remain usable until the last child and its receipts have gone.
export function drainTerminals() {
  const release = acquire(terminalDirectory(), 'draining', false)
  need(release, 'Terminal maintenance in progress')
  return release
}

// The supervisor outlives both builds. Serialize the last admission
// check with any older CLI that only knows the election lock.
export function fenceTerminalSwitch() {
  const dir = terminalDirectory()
  const release = acquire(dir, 'election', false)
  need(release, 'Terminal election in progress')
  try {
    need(!discover(dir), 'Terminal Daemon still active')
    return release
  } catch (error) {
    release()
    throw error
  }
}
