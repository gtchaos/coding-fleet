// Adapted from stablyai/orca fe38095e, MIT (see ../ORCA-LICENSE).
import { generateId } from '../generated-id.ts'
import type { DatabaseSync } from 'node:sqlite'
import type { Message } from '../../../types.ts'
import { need } from '../../../governance/git.ts'

// Fleet acknowledges individual messages. Each new consumer fences the old generation.
export function saveDelivery(db: DatabaseSync, run: string, m: Message, previous?: Message) {
  const history = m.previousTurns ?? []
  const generation = history.length
  const fields = [
    m.attempt ?? null,
    m.turn ?? null,
    m.status,
    m.ack ? 'acknowledged' : 'outstanding',
    m.turn || m.ack ? new Date().toISOString() : null,
    m.ack?.by ?? null,
    m.ack?.at ?? null,
  ]
  if (previous) {
    const old = previous.previousTurns ?? []
    need(!previous.ack, 'Cannot change an acknowledged delivery')
    need(
      old.every((turn, i) => turn === history[i]),
      'Cannot rewrite past consumers',
    )
    if (generation === old.length) {
      need(!previous.turn || previous.turn === m.turn, 'Delivery belongs to another turn')
      const result = db
        .prepare(`UPDATE deliveries SET attempt=?,consumer=?,phase=?,status=?,
        delivered_at=coalesce(delivered_at,?),ack_by=?,acknowledged_at=?
        WHERE run_id=? AND message_id=? AND consumer_generation=? AND consumer IS ? AND phase=? AND status='outstanding'`)
        .run(...fields, run, m.id, generation, previous.turn ?? null, previous.status)
      need(result.changes === 1, 'Stale delivery')
      return
    }
    need(generation === old.length + 1 && history[old.length] === previous.turn, 'Invalid delivery generation')
    const fenced = db
      .prepare(`UPDATE deliveries SET status='fenced' WHERE run_id=? AND message_id=?
      AND consumer_generation=? AND consumer=? AND status='outstanding'`)
      .run(run, m.id, old.length, history[old.length])
    need(fenced.changes === 1, 'Stale delivery')
  } else need(!generation, 'Cannot invent previous consumers')
  db.prepare(`INSERT INTO deliveries(id,run_id,mailbox_handle,message_id,consumer_generation,
    attempt,consumer,phase,status,delivered_at,ack_by,acknowledged_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(generateId('delivery'), run, m.to, m.id, generation, ...fields)
}
