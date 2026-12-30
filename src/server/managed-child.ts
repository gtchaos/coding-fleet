import { once } from 'node:events'
import { remote } from './control.ts'

if (process.connected) {
  const [{ args, installation, relaunch }] = await once(process, 'message')
  process.once('disconnect', () => process.kill(process.pid, 'SIGTERM'))
  try {
    await remote('serve', undefined, args, {
      ...installation,
      relaunch,
      activate: (activate: string) => process.send?.({ activate }),
    })
  } finally {
    process.removeAllListeners('disconnect')
    if (process.connected) process.disconnect()
  }
}
