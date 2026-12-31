import { createRequire } from 'node:module'

/** Keep the optional native binding off the startup and chat paths. */
export function loadPty(): typeof import('@lydell/node-pty') {
  try {
    return createRequire(import.meta.url)('@lydell/node-pty')
  } catch {
    throw Error('Embedded terminal unavailable. Reinstall Fleet with native dependencies for this platform.')
  }
}

// Probe this installation without opening a terminal or starting a Daemon.
export function ptyStatus() {
  try {
    loadPty()
    return 'ok'
  } catch (error) {
    return (error as Error).message
  }
}
