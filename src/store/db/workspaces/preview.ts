import { query } from '../orchestration-connection.ts'
import { queued } from '../conversations.ts'
import { projectedTask } from '../runs/sources.ts'

// Startup only needs to know whether to offer the local report.
export function hasWorkspaceHistory() {
  try {
    return !!query((db) => db.prepare('SELECT 1 FROM conversations UNION ALL SELECT 1 FROM runs LIMIT 1').get())
  } catch {
    // Access errors are reported separately by the dashboard and doctor.
    return false
  }
}

export function previewRecords() {
  return query((db) => {
    const chats = db
      .prepare(`SELECT c.workspace,
      (SELECT count(*) FROM conversation_items i WHERE i.conversation_id=c.id AND ${queued}) AS inputs,
      (SELECT count(*) FROM automations a WHERE a.conversation_id=c.id AND a.revoked=0) AS rules
      FROM conversations c`)
      .all()
      .map((row) => {
        const [root, identity, home, repository] = JSON.parse(String(row.workspace))
        return {
          root: String(root),
          identity: String(identity),
          home: String(home),
          repository: Boolean(repository),
          inputs: Number(row.inputs),
          rules: Number(row.rules),
        }
      })
    const tasks =
      db.prepare(`SELECT json_extract(data,'$.worktree') AS worktree,json_extract(data,'$.retained') AS retained,json_extract(data,'$.branch') AS branch,
      json_extract(data,'$.gate') IS NOT NULL AS waiting FROM tasks WHERE run_id=?`)
    const runs = db
      .prepare(`SELECT id,home,directory,COALESCE(data_key,name) AS key,task_folder,
      json_extract(metadata,'$.root') AS root,json_extract(metadata,'$.ref') AS ref,
      json_extract(metadata,'$.leader.gate') IS NOT NULL AS waiting,
      json_extract(metadata,'$.pr.head') AS published,
      (SELECT count(*) FROM deliveries d WHERE d.run_id=r.id AND d.status='outstanding' AND d.phase='queued' AND d.mailbox_handle!='user') AS inputs
      FROM runs r`)
      .all()
      .map((row) => {
        const root = String(row.root)
        const key = String(row.home)
        const [home, homeIdentity] = key.startsWith('[') ? JSON.parse(key) : [key]
        const workers = tasks.all(row.id)
        return {
          root,
          home: String(home),
          homeIdentity: homeIdentity as string | undefined,
          key: String(row.key),
          identity: String(row.directory),
          task: projectedTask(db, String(row.id), root, row.task_folder),
          decisions: Number(row.waiting) + workers.filter((t) => t.waiting).length,
          inputs: Number(row.inputs),
          published: row.published,
          ref: row.ref ? String(row.ref) : undefined,
          worktrees: workers.flatMap((t) => [
            ...(t.worktree ? [String(t.worktree)] : []),
            ...(t.retained ? (JSON.parse(String(t.retained)) as string[]) : []),
          ]),
          refs: [
            ...(row.ref ? [String(row.ref)] : []),
            ...workers.flatMap((t) => (t.branch ? ['refs/heads/' + t.branch] : [])),
          ],
        }
      })
    return { chats, runs }
  })
}
