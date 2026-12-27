import { need, text } from '../../../../governance/git.ts'
import { onChange } from '../../../../store/store.ts'
import { news, choice } from '../../../../orchestration/notify.ts'
import { watched } from '../../../../store/presence.ts'
import { send, reply } from '../../../../orchestration/leader.ts'
import { callers } from '../../../../orchestration/caller.ts'
import { progressNote, readDelivery, inbox, ackBatch } from '../../../../orchestration/protocol.ts'
import type { RuntimeRequest, RuntimeResult } from '../../protocol.ts'

function execute(dir: string, req: RuntimeRequest): RuntimeResult {
  const { args: a, method, name, role } = req
  if (method === 'inbox') {
    if (a.id !== undefined) {
      need(!a.ack && !a.take && !a.pending && a.limit === undefined, 'Read a message ID alone')
      return { value: readDelivery(dir, a.id) }
    }
    return { value: inbox(dir, { take: a.take, pending: a.pending, limit: a.limit, ack: a.ack }) }
  }
  if (method === 'ack') {
    const batch = ackBatch(dir, a.messageIds)
    return { value: batch.length === 1 ? batch[0] : batch }
  }
  need(text(name), 'Missing recipient')
  if (method === 'reply') {
    need(!role || role === 'leader', 'Worker cannot coordinate')
    return { value: reply(dir, name, a.message) }
  }
  if (a.note !== undefined) {
    need(name === 'leader', 'Use send leader --note TEXT alone')
    return { value: progressNote(dir, a.note) }
  }
  const value = send(dir, name, a.message, {
    key: a.key,
    required: a['require-ack'],
    subject: a.subject,
    priority: a.priority,
    threadId: a['thread-id'],
    payload: a.payload,
  })
  return { value, wake: name === 'leader' && !value.ack && !value.turn ? dir : undefined }
}

export function handleRequest(req: RuntimeRequest, dir: string) {
  const { role, turn } = req
  // Notification commands and wake-ups run with the invoking shell's environment.
  let notice: RuntimeResult['notice']
  const dispose = onChange((changed, before, after) => {
    const found = news(before, after, choice().events)
    if (found && !watched(changed)) notice = { ...found, run: after.name, root: after.root }
  })
  try {
    const result = callers.run({ role, turn }, () => execute(dir, req))
    return { ...result, notice }
  } finally {
    dispose()
  }
}
