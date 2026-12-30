import type { DatabaseSync } from 'node:sqlite'
import { need } from '../../../governance/git.ts'
import { version14, remoteColumn } from './014-remote-source.ts'
import { activityTables } from './create-activity-tables-sql.ts'
import { coreTables } from './create-core-tables-sql.ts'
import { conversationTables } from './create-conversation-tables-sql.ts'
import { graphTables } from './create-graph-tables-sql.ts'

// Retire when v15 becomes the minimum supported schema. A legacy PID
// cannot prove that a detached pane exited or identify a Daemon child.
export const version15 = {
  version: 15,
  source: coreTables + graphTables + activityTables + conversationTables(', ' + remoteColumn),
  verify: version14.verify,
  apply(db: DatabaseSync) {
    if (Number(db.prepare('PRAGMA user_version').get()?.user_version) >= 15) return
    const owner = db
      .prepare(`
      SELECT id AS run, 'leader' AS participant FROM runs
      WHERE json_type(metadata,'$.leader.attachment') IS NOT NULL
      UNION ALL
      SELECT run_id AS run, name AS participant FROM tasks
      WHERE json_type(data,'$.attachment') IS NOT NULL
      LIMIT 1`)
      .get()
    need(
      !owner,
      'Unresolved native attachment for ' +
        owner?.run +
        ' @' +
        owner?.participant +
        '. Close the pane and release its session with the previous Fleet build, then retry.',
    )
  },
}
