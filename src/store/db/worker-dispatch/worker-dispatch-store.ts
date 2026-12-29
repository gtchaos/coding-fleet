import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual as equal } from 'node:util'
import type { Task } from '../../../types.ts'
import { need } from '../../../governance/git.ts'

export function saveAttempts(db: DatabaseSync, id: string, task: Task, prior?: Task) {
  if (!equal(task.dispatch, prior?.dispatch)) {
    if (prior?.dispatch)
      need(
        db.prepare('DELETE FROM task_claims WHERE task_id=? AND id=?').run(id, prior.dispatch.id).changes === 1,
        'Stale task claim',
      )
    const claim = task.dispatch
    if (claim)
      db.prepare('INSERT INTO task_claims(id,task_id,pid,started_at) VALUES(?,?,?,?)').run(
        claim.id,
        id,
        claim.pid,
        claim.startedAt,
      )
  }
  const old = prior?.attempts ?? []
  need(
    old.every((r, i) => r.id === task.attempts[i]?.id),
    'Cannot rewrite task attempt history',
  )
  task.attempts.forEach((r, i) => {
    if (equal(r, old[i])) return
    const { id: attempt, state, ...data } = r
    if (old[i])
      need(
        db
          .prepare('UPDATE worker_dispatches SET status=?,data=? WHERE id=? AND task_id=?')
          .run(state ?? null, JSON.stringify(data), attempt, id).changes === 1,
        'Stale task attempt',
      )
    else
      db.prepare('INSERT INTO worker_dispatches(id,task_id,position,status,data) VALUES(?,?,?,?,?)').run(
        attempt,
        id,
        i,
        state ?? null,
        JSON.stringify(data),
      )
  })
}
