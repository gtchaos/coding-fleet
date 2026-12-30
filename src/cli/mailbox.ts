import type { Fields, Message } from '../types.ts'
import { cleanEnv } from '../agents/stream.ts'
import { workspace } from '../store/workspace.ts'
import { setTimeout as delay } from 'node:timers/promises'
import { callRuntime, undelivered } from '../runtime/rpc/client.ts'
import type { Payload, MailboxMethod } from '../runtime/rpc/protocol.ts'

function mailboxPayload(method: MailboxMethod, a: Fields, sub?: string): Payload<MailboxMethod> {
  const { message, key, option, approval, note } = a
  switch (method) {
    case 'inbox':
      return { method, args: { id: a.id, take: a.take, pending: a.pending, limit: a.limit, ack: a.ack } }
    case 'ack':
      return { method, args: { messageIds: a.messageIds } }
    case 'ask':
      return { method, args: { key, option, approval, owner: a.owner, human: a.human, timeout: a.timeout } }
    case 'reply':
      return { method, args: { message } }
    case 'send':
      return {
        method,
        args:
          note !== undefined
            ? { note }
            : {
                message,
                key,
                subject: a.subject,
                priority: a.priority,
                'thread-id': a['thread-id'],
                'require-ack': a['require-ack'],
                payload: a.payload,
              },
      }
    case 'gates':
      if (sub === 'create') return { method, args: { sub, message, key, option, approval } }
      if (sub === 'resolve') return { method, args: { sub, message } }
      return { method, args: {} }
  }
}

export async function mailboxCommand(method: MailboxMethod, name: string | undefined, a: Fields, sub?: string) {
  const caller = {
    workspace: workspace(a.repo ?? '.'),
    run: a.run,
    role: process.env.FLEET_ROLE,
    turn: process.env.FLEET_TURN,
  }
  const canWake =
    (method === 'ask' && !a.human && !a.owner) ||
    (method === 'gates' && sub === 'resolve') ||
    (method === 'send' && name === 'leader' && a.note === undefined)
  const { value, wake, notice } = await callRuntime({
    ...caller,
    ...mailboxPayload(method, a, sub),
    name,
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
  if (method !== 'ask' || a.owner) return console.log(JSON.stringify(value, null, 2))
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
