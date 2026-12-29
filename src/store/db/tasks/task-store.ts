import { saveAttempts } from '../worker-dispatch/worker-dispatch-store.ts'
import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual as equal } from 'node:util'
import type { Fields, Task } from '../../../types.ts'
import { need } from '../../../governance/git.ts'
import { generateId } from '../generated-id.ts'

export function loadTasks(db: DatabaseSync, run: string) {
  const tasks = new Map<string, Task>()
  for (const row of db
    .prepare(`SELECT t.id,t.name,t.status,t.data,c.id AS claim,c.pid,c.started_at
    FROM tasks t LEFT JOIN task_claims c ON c.task_id=t.id WHERE run_id=? ORDER BY position`)
    .all(run) as Fields[]) {
    const task: Task = { ...JSON.parse(row.data), id: row.name, state: row.status, after: [], attempts: [] }
    if (row.claim) task.dispatch = { id: row.claim, pid: row.pid, startedAt: row.started_at }
    tasks.set(row.id, task)
  }
  if (!tasks.size) return []
  for (const row of db
    .prepare(`SELECT e.task_id,d.name FROM task_dependencies e
    JOIN tasks t ON t.id=e.task_id JOIN tasks d ON d.id=e.dependency WHERE t.run_id=? ORDER BY e.position`)
    .all(run) as Fields[])
    tasks.get(row.task_id)!.after.push(row.name)
  for (const row of db
    .prepare(`SELECT w.* FROM worker_dispatches w JOIN tasks t ON t.id=w.task_id
    WHERE t.run_id=? ORDER BY w.position`)
    .all(run) as Fields[])
    tasks
      .get(row.task_id)!
      .attempts.push({ ...JSON.parse(row.data), id: row.id, ...(row.status === null ? {} : { state: row.status }) })
  return [...tasks.values()]
}

export function saveTasks(db: DatabaseSync, run: string, tasks: Task[], previous: Task[]) {
  if (equal(tasks, previous)) return
  const prior = new Map(previous.map((t) => [t.id, t]))
  const ids = new Map(
    (db.prepare('SELECT name,id FROM tasks WHERE run_id=?').all(run) as Fields[]).map((r) => [r.name, r.id]),
  )
  const names = new Set(tasks.map((t) => t.id))
  need(names.size === tasks.length, 'Duplicate task')
  // A design revision can replace pending tasks. Rebuild its edges after both ends exist.
  for (const t of previous)
    if (!names.has(t.id) || !equal(t.after, tasks.find((n) => n.id === t.id)?.after))
      db.prepare('DELETE FROM task_dependencies WHERE task_id=?').run(ids.get(t.id))
  for (const t of previous)
    if (!names.has(t.id)) {
      need(t.state === 'pending' && !t.attempts.length, 'Cannot remove an assigned task')
      db.prepare('DELETE FROM tasks WHERE id=?').run(ids.get(t.id))
      ids.delete(t.id)
    }
  tasks.forEach((t, i) => {
    if (equal(t, previous[i])) return
    const { id: name, state, after, attempts, dispatch, ...data } = t
    const id = ids.get(name) ?? generateId('task')
    ids.set(name, id)
    db.prepare(`INSERT INTO tasks(id,run_id,name,position,status,data) VALUES(?,?,?,?,?,?)
      ON CONFLICT(run_id,name) DO UPDATE SET position=excluded.position,status=excluded.status,data=excluded.data`).run(
      id,
      run,
      name,
      i,
      state,
      JSON.stringify(data),
    )
    saveAttempts(db, id, t, prior.get(name))
  })
  const edge = db.prepare('INSERT INTO task_dependencies(task_id,dependency,position) VALUES(?,?,?)')
  for (const t of tasks)
    if (!equal(t.after, prior.get(t.id)?.after))
      t.after.forEach((dep, i) => {
        need(ids.has(dep), 'Unknown dependency')
        edge.run(ids.get(t.id), ids.get(dep), i)
      })
}
