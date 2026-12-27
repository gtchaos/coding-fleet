import type { DatabaseSync } from 'node:sqlite'
import type { Message } from '../../../types.ts'
import { isDeepStrictEqual as equal } from 'node:util'
import { need } from '../../../governance/git.ts'
import { recordReceipt } from '../mutation-receipts/mutation-receipt-store.ts'
import { saveDelivery } from './mailbox-delivery.ts'

function content({ attempt, turn, previousTurns, status, ack, ...rest }: Message) {
  return rest
}
export function saveMessages(db: DatabaseSync, run: string, mail: Message[], previous: Message[]) {
  need(mail.length >= previous.length, 'Cannot remove messages')
  for (const [i, m] of mail.entries()) {
    const old = previous[i]
    if (old) {
      if (equal(m, old)) continue
      need(equal(content(m), content(old)), 'Cannot rewrite message content')
    } else {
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
    }
    saveDelivery(db, run, m, old)
  }
}
