import type { DatabaseSync } from 'node:sqlite'
import { alive } from '../agents/agents.ts'
import { readActivity, updateActivity } from './db/runs/activity.ts'

function viewers(db: DatabaseSync, run: string) {
  return db.prepare('SELECT visit_id,pid,opened_at FROM run_viewers WHERE run_id=?').all(run)
}
function active(viewer: ReturnType<typeof viewers>[number]) {
  return alive(Number(viewer.pid), new Date(Number(viewer.opened_at)).toISOString())
}
function stamp(db: DatabaseSync, run: string) {
  db.prepare(`INSERT INTO run_visits(run_id,last_seen) VALUES(?,?)
    ON CONFLICT(run_id) DO UPDATE SET last_seen=excluded.last_seen`).run(run, Date.now())
}

// Each opening has its own ID. Closing an older visit must not silence or
// unregister a newer one, even when the dashboard reused the same PID.
export function watch(dir: string, visit: string, pid: number) {
  return updateActivity(dir, (db, run) => {
    let visible = false
    for (const viewer of viewers(db, run)) {
      if (active(viewer)) visible = true
      else db.prepare('DELETE FROM run_viewers WHERE run_id=? AND visit_id=?').run(run, viewer.visit_id)
    }
    const previous = db.prepare('SELECT last_seen FROM run_visits WHERE run_id=?').get(run)
    db.prepare('INSERT INTO run_viewers(run_id,visit_id,pid,opened_at) VALUES(?,?,?,?)').run(
      run,
      visit,
      pid,
      Date.now(),
    )
    stamp(db, run)
    return previous && !visible ? Number(previous.last_seen) : undefined
  })
}
export function leave(dir: string, visit: string, pid: number) {
  updateActivity(dir, (db, run) => {
    if (db.prepare('DELETE FROM run_viewers WHERE run_id=? AND visit_id=? AND pid=?').run(run, visit, pid).changes)
      stamp(db, run)
  })
}
export function watched(dir: string) {
  return readActivity(dir, (db, run) => viewers(db, run).some(active)) ?? false
}
