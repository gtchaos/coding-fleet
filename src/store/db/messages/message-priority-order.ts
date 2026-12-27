// Adapted from stablyai/orca fe38095e, MIT (see ../ORCA-LICENSE).
import type { Message } from '../../../types.ts'

export const MAIL_PRIORITY_RANK = { urgent: 0, high: 1, normal: 2 }

// The index and the query must use the same expression.
export const MAIL_PRIORITY_RANK_SQL = "CASE priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 ELSE 2 END"

export const MAIL_PRIORITY_ORDER_SQL = `${MAIL_PRIORITY_RANK_SQL}, sequence`

// In-memory batches arrive in sequence order. Stable sort preserves ties.
export function byPriority(a: Message, b: Message) {
  return MAIL_PRIORITY_RANK[a.priority ?? 'normal'] - MAIL_PRIORITY_RANK[b.priority ?? 'normal']
}
