import path from 'node:path'
import { runtimeDirectory } from '../profile.ts'
import { cli, version } from '../../paths.ts'

const protocolVersion = 30

// macOS limits Unix socket paths to 103 bytes, even with a long home directory.
// Separate installed builds so an upgrade never sends requests to an old handler.
export function endpoint() {
  const dir = runtimeDirectory([cli, version(), protocolVersion])
  return { dir, socket: path.join(dir, 'runtime.sock') }
}

export function agentLockFile() {
  // Launcher and managed installations use the same native accounts.
  return path.join(runtimeDirectory(['agents']), 'access.db')
}
