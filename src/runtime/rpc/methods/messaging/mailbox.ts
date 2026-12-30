import { setTimeout as delay } from 'node:timers/promises'
import { withWriteSlot } from '../../../../store/lock.ts'
import { need, text } from '../../../../governance/git.ts'
import { onChange } from '../../../../store/store.ts'
import { news, alertEvents } from '../../../../orchestration/notify.ts'
import { watched } from '../../../../store/presence.ts'
import { askOwner, send, reply } from '../../../../orchestration/leader.ts'
import { callers } from '../../../../orchestration/caller.ts'
import {
  ack,
  openGate,
  gates,
  resolveGate,
  progressNote,
  readDelivery,
  inbox,
  ackBatch,
} from '../../../../orchestration/protocol.ts'
import type { MailboxMethod, RuntimeRequest, RuntimeResult } from '../../protocol.ts'

function execute(dir: string, req: RuntimeRequest<MailboxMethod>): RuntimeResult {
  const { args: a, method, name, role } = req
  if (method === 'gates') {
    if (!a.sub) return { value: gates(dir) }
    need(text(name), 'Missing decision target')
    if (a.sub === 'create') return { value: openGate(dir, name, a.message, a) }
    need(a.sub === 'resolve' && !role, 'Human decision required')
    let wake
    const value = resolveGate(dir, name, a.message, () => {
      wake = dir
    })
    return { value, wake }
  }
  if (method === 'ask') {
    if (a.owner) {
      need(
        role === 'leader' && text(name) && text(a.key) && !a.human && !a.approval && !a.option,
        'Use fleet ask --owner --key KEY TEXT as the linked leader',
      )
      return { value: askOwner(dir, name, a.key) }
    }
    need(role && role !== 'leader', 'Only workers can ask')
    const value = a.human ? openGate(dir, role, name!, a) : send(dir, 'leader', name!, { asking: true, key: a.key })
    return { value, wake: !a.human && !value.ack && !value.turn ? dir : undefined }
  }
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

export function handleRequest(req: RuntimeRequest<MailboxMethod>, dir: string) {
  const { role, turn } = req
  return captureNotice(() => callers.run({ role, turn }, () => execute(dir, req)))
}

export function captureNotice(fn: () => RuntimeResult) {
  // Notification commands and wake-ups run with the invoking shell's environment.
  let notice: RuntimeResult['notice']
  const dispose = onChange((changed, before, after) => {
    const found = news(before, after, alertEvents())
    if (found && !watched(changed)) notice = { ...found, run: after.name, root: after.root }
  })
  try {
    const result = fn()
    return { ...result, notice }
  } finally {
    dispose()
  }
}

// A waiting worker holds no write lock. Read a bounded reply index so a busy
// conversation does not reload history on each wait.
export function waitForAnswer(dir: string, { role, turn, args }: RuntimeRequest<'answer'>, signal: AbortSignal) {
  need(role && role !== 'leader' && text(args.id) && Number.isFinite(args.wait), 'Invalid reply request')
  return callers.run({ role, turn }, async () => {
    const end = Date.now() + Math.min(args.wait, 15000)
    for (;;) {
      signal.throwIfAborted()
      const [reply] = inbox(dir, { replyTo: args.id })
      if (reply) {
        const value = reply.ack ? reply : await withWriteSlot(dir, () => ack(dir, reply.id), signal)
        return { value }
      }
      if (Date.now() >= end) return { value: null }
      await delay(Math.min(500, end - Date.now()), undefined, { signal })
    }
  })
}
