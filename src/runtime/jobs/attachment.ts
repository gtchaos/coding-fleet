import { binding } from '../../store/db/runs/binding.ts'
import { alive } from '../../agents/agents.ts'
import { setTimeout as delay } from 'node:timers/promises'
import { once } from 'node:events'
import { reserve } from '../../orchestration/attach.ts'
import { listen } from '../../orchestration/notify.ts'
import { need, text } from '../../governance/git.ts'

async function attach() {
  const [{ dir, runId, name, attempt }] = await once(process, 'message')
  need(text(name), 'Missing session name')
  if (runId) binding.enterWith({ dir, id: runId })
  listen()
  const { target, writer, release } = reserve(dir, name, attempt)
  let child: number | undefined
  try {
    if (!process.connected) return
    await new Promise<void>((resolve, reject) => {
      process.once('disconnect', resolve)
      process.on('message', (command) => {
        if (command === 'release') return resolve()
        try {
          const pid = Number(command)
          need(!child && Number.isSafeInteger(pid) && pid > 1, 'Invalid terminal process')
          child = pid
          writer?.track(pid)
        } catch (error) {
          reject(error)
        }
      })
      process.send?.({ target }, undefined, undefined, (error) => {
        if (error) reject(error)
      })
    })
  } finally {
    // The terminal child can outlive both its client and the socket. Keep the
    // reservation until its last edit is visible to the checkout inspection.
    while (child && alive(child)) await delay(200)
    release()
  }
}
if (process.connected) {
  try {
    await attach()
  } catch (error) {
    if (process.connected) process.send?.({ error: (error as Error).message }, undefined, undefined, () => {})
  } finally {
    if (process.connected) process.disconnect()
  }
}
