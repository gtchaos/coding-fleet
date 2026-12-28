import type { Fields, Message } from '../types.ts'
import { cleanEnv } from '../agents/stream.ts'
import { workspace } from '../store/workspace.ts'
import { setTimeout as delay } from 'node:timers/promises'
import { callRuntime, undelivered } from '../runtime/rpc/client.ts'
import type { MailboxMethod } from '../runtime/rpc/protocol.ts'

export async function mailboxCommand(method: MailboxMethod, name: string | undefined, a: Fields, sub?: string) {
  const caller = {
    workspace: workspace(a.repo ?? '.'),
    fleet: a.fleet,
    role: process.env.FLEET_ROLE,
    turn: process.env.FLEET_TURN,
  }
  const canWake =
    (method === 'ask' && !a.human) ||
    (method === 'gates' && sub === 'resolve') ||
    (method === 'send' && name === 'leader' && a.note === undefined)
  const { value, wake, notice } = await callRuntime({
    ...caller,
    method,
    name,
    args: { ...a, sub },
    wakeEnv: canWake ? cleanEnv() : undefined,
  })
  if (wake) {
    const { background } = await import('../runtime/jobs/client.ts')
    background(wake, 'wake')
  }
  if (notice) {
    const { notifyUser } = await import('../runtime/jobs/actions.ts')
    await notifyUser(notice)
  }
  if (method !== 'ask') return console.log(JSON.stringify(value, null, 2))
  const question = value as Message
  const end = Date.now() + a.timeout * 1000
  do {
    const { value } = await callRuntime({
      ...caller,
      method: 'answer',
      args: { id: question.id, wait: end - Date.now() },
    }).catch(async (error) => {
      // Asking for the answer again changes nothing, so a Runtime that went away does not end the wait.
      if (!undelivered(error)) throw error
      await delay(500)
      return { value: null }
    })
    if (!value) continue
    if (question.approval && (value as Message).body === 'reject') throw Error('Human approval rejected. Stop work.')
    return console.log(JSON.stringify(value, null, 2))
  } while (Date.now() < end)
  throw Error('Question timed out. Inspect fleet inbox.')
}
