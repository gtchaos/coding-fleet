import type { DatabaseSync } from 'node:sqlite'
import type { Message } from '../../../types.ts'
import { isDeepStrictEqual as equal } from 'node:util'
import { need } from '../../../governance/git.ts'
import { linkedConversation } from '../conversations.ts'
import { recordReceipt } from '../mutation-receipts/mutation-receipt-store.ts'
import { saveDelivery } from './mailbox-delivery.ts'

function content({ attempt, turn, previousTurns, status, ack, ...rest }: Message) {
  return rest
}
// Compare history before taking the profile writer. The Run revision must
// still match the snapshot before any delivery change can be applied.
export function messageChanges(mail: Message[], previous: Message[]) {
  const changes: { message: Message; previous?: Message }[] = []
  need(mail.length >= previous.length, 'Cannot remove messages')
  for (const [i, m] of mail.entries()) {
    const old = previous[i]
    if (old) {
      if (equal(m, old)) continue
      need(equal(content(m), content(old)), 'Cannot rewrite message content')
    }
    changes.push({ message: m, previous: old })
  }
  return changes
}

export function saveMessages(db: DatabaseSync, run: string, changes: ReturnType<typeof messageChanges>) {
  for (const { message: m, previous: old } of changes) {
    if (!old) {
      const { id, from, to, kind, type, body, at, key, subject, priority, threadId, reply, payload, ...runtime } =
        content(m)
      db.prepare(`INSERT INTO messages(run_id,id,request_id,from_handle,to_handle,type,body,created_at,
        subject,priority,thread_id,reply_to,payload,runtime_fields)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        run,
        id,
        key ?? null,
        from,
        to,
        kind,
        body,
        at,
        subject ?? '',
        priority ?? 'normal',
        threadId ?? null,
        reply ?? null,
        payload ? JSON.stringify(payload) : null,
        JSON.stringify(runtime),
      )
      recordReceipt(db, run, m)
      if (kind === 'question' && from === 'leader' && to === 'user') {
        // Only the linked conversation may receive the question. Keep its
        // text in the Run so deleting the source revokes access to the body.
        const conversation = linkedConversation(db, run)
        need(conversation, 'Missing conversation for owner question')
        db.prepare(`INSERT INTO conversation_items(id,conversation_id,kind,body,message_id)
          VALUES(?,?,'question','',?)`).run('question:' + id, conversation, id)
      }
    }
    saveDelivery(db, run, m, old)
  }
}
