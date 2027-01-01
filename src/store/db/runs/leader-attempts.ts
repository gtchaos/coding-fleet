import { projectedTask } from './sources.ts'
import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { need } from '../../../governance/git.ts'
import type { Attempt, Run } from '../../../types.ts'

type RunMetadata = Omit<Run, 'name' | 'tasks' | 'mail' | 'updated' | 'startRequest'>
export type RunHistoryRow = {
  origin_path: string
  id: string
  metadata: string
  history_count: number
  task_folder: string | null
}

// The current attempt stays with the Run. Admission and backup checks need
// its identity and live status without reading the leader's entire history.
export function runMetadata(db: DatabaseSync, row: RunHistoryRow) {
  const state: RunMetadata = { ...JSON.parse(row.metadata), root: row.origin_path }
  need(!Object.hasOwn(state, 'project'), 'Unexpected embedded Run project')
  const task = projectedTask(db, row.id, state.root, row.task_folder)
  if (task) Object.assign(state, task)
  const history = db.prepare('SELECT position,data FROM leader_history WHERE run_id=? ORDER BY position').all(row.id)
  need(
    history.length === row.history_count && history.every((entry, i) => entry.position === i),
    'Incomplete leader history',
  )
  if (history.length) {
    need(state.leader?.attempts?.length === 1, 'Missing latest leader attempt')
    state.leader.attempts = history.map((entry) => JSON.parse(String(entry.data))).concat(state.leader.attempts)
  }
  return state
}

export function prepareRun(rest: Omit<RunMetadata, 'root'>, previous: Attempt[] = []) {
  const attempts: Attempt[] = rest.leader?.attempts ?? []
  const history = attempts.slice(0, -1)
  if (rest.leader && history.length) rest.leader = { ...rest.leader, attempts: attempts.slice(-1) }
  const metadata = JSON.stringify(rest)
  // Compare the snapshot and serialize changed rows before taking SQLite's
  // writer. The revision check in writeRun fences the entire prepared edit.
  const changes = history.flatMap((attempt, position) =>
    position < previous.length - 1 && isDeepStrictEqual(previous[position], attempt)
      ? []
      : [{ position, data: JSON.stringify(attempt) }],
  )
  function saveHistory(db: DatabaseSync, run: string) {
    if (previous.length - 1 > history.length)
      db.prepare('DELETE FROM leader_history WHERE run_id=? AND position>=?').run(run, history.length)
    if (!changes.length) return
    const save = db.prepare(`INSERT INTO leader_history(run_id,position,data) VALUES(?,?,?)
      ON CONFLICT(run_id,position) DO UPDATE SET data=excluded.data`)
    for (const change of changes) save.run(run, change.position, change.data)
  }
  return { metadata, historyCount: history.length, saveHistory }
}
