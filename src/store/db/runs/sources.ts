import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { need } from '../../../governance/git.ts'
import type { ProjectTask } from '../../../types.ts'
import { generateId } from '../generated-id.ts'

export function projectedTask(db: DatabaseSync, run: string, parent: string, marker: unknown) {
  if (marker === null) {
    need(!db.prepare('SELECT 1 FROM run_task_folders WHERE run_id=?').get(run), 'Missing Run task folder binding')
    return
  }
  need(marker === run && parent, 'Invalid Run task folder')
  return taskProjection(db, run, parent)
}

function taskProjection(db: DatabaseSync, run: string, parent: string) {
  const folder = db.prepare('SELECT * FROM run_task_folders WHERE run_id=?').get(run)
  const rows = db.prepare('SELECT * FROM run_sources WHERE run_id=? ORDER BY ordinal').all(run)
  need(
    folder && rows.length === folder.member_count && rows.every((row, i) => row.ordinal === i),
    'Incomplete Run sources',
  )
  const project: ProjectTask = {
    parent,
    identity: String(folder.identity),
    branch: String(folder.branch),
    members: rows.map((row) => ({
      name: String(row.name),
      source: String(row.source),
      base: String(row.base),
      checkout: String(row.checkout),
      identity: String(row.identity),
    })),
  }
  return { root: String(folder.path), project }
}

export function insertTaskFolder(db: DatabaseSync, run: string, root: string, project: ProjectTask) {
  need(
    typeof project?.parent === 'string' && project.parent && Array.isArray(project.members),
    'Invalid Run task folder',
  )
  db.prepare('INSERT INTO run_task_folders(run_id,path,identity,branch,member_count) VALUES(?,?,?,?,?)').run(
    run,
    root,
    project.identity,
    project.branch,
    project.members.length,
  )
  const add = db.prepare(
    'INSERT INTO run_sources(id,run_id,ordinal,name,source,base,checkout,identity) VALUES(?,?,?,?,?,?,?,?)',
  )
  for (const [i, member] of project.members.entries())
    add.run(generateId('source'), run, i, member.name, member.source, member.base, member.checkout, member.identity)
  need(isDeepStrictEqual(taskProjection(db, run, project.parent), { root, project }), 'Cannot preserve Run sources')
}

export function verifySources(db: DatabaseSync) {
  need(
    !db
      .prepare(`SELECT 1 FROM runs r LEFT JOIN run_task_folders f ON r.id=f.run_id
    WHERE r.task_folder IS NOT f.run_id OR json_type(r.metadata,'$.project') IS NOT NULL
    OR (f.run_id IS NOT NULL AND (json_type(r.metadata,'$.root') IS NOT 'text'
      OR f.member_count!=(SELECT count(*) FROM run_sources s WHERE s.run_id=r.id)
      OR f.member_count<=(SELECT max(ordinal) FROM run_sources s WHERE s.run_id=r.id))) LIMIT 1`)
      .get(),
    'Incomplete Run sources',
  )
}
