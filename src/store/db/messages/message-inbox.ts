import type { Fleet, Message } from '../../../types.ts'
import { need } from '../../../governance/git.ts'
import { locked } from '../../store.ts'
import { loadRun, snapshot } from '../runs/run-store.ts'
import { transaction } from '../orchestration-connection.ts'
import { loadMessages, type MailFilter } from './message-store.ts'

export function readInbox(dir: string, filter: MailFilter) {
  return loadRun(dir, filter).state
}

// Like Orca's check --ack, commit the prior receipts and next take together.
// Only mark explicitly processed IDs. A retry may overlap earlier receipts.
export function exchangeDeliveries(
  dir: string,
  ids: string[],
  authorize: (s: Fleet) => string,
  take?: { filter: MailFilter; select: (s: Fleet) => Message[] },
) {
  return locked(dir, () =>
    transaction((db) => {
      const { id, state } = snapshot(db, dir, ids.length ? { ids } : 'none')
      need(state.mail.length === ids.length, 'Unknown or foreign message')
      const who = authorize(state)
      const pending = state.mail.filter((m) => !m.ack)
      const at = new Date().toISOString()
      if (pending.length) {
        const result = db
          .prepare(`UPDATE deliveries INDEXED BY current_delivery SET phase='processed',status='acknowledged',
        ack_by=?,acknowledged_at=?,delivered_at=coalesce(delivered_at,?)
        WHERE run_id=? AND mailbox_handle=? AND status!='fenced' AND status='outstanding'
        AND message_id IN (SELECT value FROM json_each(?))`)
          .run(who, at, at, id, who, JSON.stringify(pending.map((m) => m.id)))
        need(result.changes === pending.length, 'Stale delivery')
        for (const message of pending) {
          message.status = 'processed'
          message.ack = { by: who, at }
        }
      }
      const byId = new Map(state.mail.map((m) => [m.id, m]))
      let claimed: Message[] = []
      if (take) {
        state.mail = loadMessages(db, id, take.filter)
        claimed = take.select(state)
        if (claimed.length) {
          const result = db
            .prepare(`UPDATE deliveries INDEXED BY current_delivery SET phase='claimed',consumer=?,delivered_at=?
          WHERE run_id=? AND mailbox_handle=? AND status!='fenced' AND status='outstanding' AND phase='queued'
          AND consumer IS NULL AND message_id IN (SELECT value FROM json_each(?))`)
            .run(claimed[0].turn!, at, id, who, JSON.stringify(claimed.map((m) => m.id)))
          need(result.changes === claimed.length, 'Stale delivery')
        }
      }
      if (pending.length || claimed.length)
        db.prepare('UPDATE runs SET revision=revision+1,updated_at=? WHERE id=?').run(at, id)
      return take ? claimed : ids.map((id) => byId.get(id)!)
    }),
  )
}
