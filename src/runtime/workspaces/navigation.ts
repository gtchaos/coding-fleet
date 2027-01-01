import { navigationWorkspace } from './location.ts'
import { basename } from 'node:path'
import { need } from '../../governance/git.ts'
import type { workspace } from '../../store/workspace.ts'
import { origin, originId } from '../../store/db/workspaces/access.ts'
import { checkGeneration, rootId } from '../../store/db/workspaces/catalog.ts'
import { query } from '../../store/db/orchestration-connection.ts'
import { runDirectory } from '../../store/db/runs/run-store.ts'
import { conversationIndex } from '../../store/db/conversations.ts'
import { paneOwners } from '../agent-session/owners.ts'
import { localOwner } from '../conversations/actions.ts'
import { savedRoute } from '../conversations/conversation.ts'

export interface Destination {
  root: string
  path: string
  workspace?: string
  generation?: string
}

export interface Place extends Destination {
  kind: string
  name: string
  source: string
  project?: string
  projectName?: string
}

export interface Thread {
  root: string
  id: string
  run?: string
  title: string
  objective?: string
  state: string
  updated: string
  decision: boolean
  tool?: string
  participant?: string
  attempt?: string
  pane?: string
}

// List metadata in one read snapshot. No Git processes, native hosts or presence changes while browsing.
export function localNavigation(
  ws: ReturnType<typeof workspace>,
  awaitingPermission: (id: string) => boolean = () => false,
) {
  const location = origin(ws)
  const current = rootId(location)
  const folder = rootId({ kind: 'folder', root: location.root })
  const places: Place[] = []
  const threads: Thread[] = []
  const sessions: Thread[] = []
  const generation = query((db) => {
    const generation = String(db.prepare('SELECT generation FROM catalog_state').get()!.generation)
    for (const row of db
      .prepare(`SELECT o.id,o.path,o.kind,w.id AS workspace,w.name,s.name AS source,p.id AS project,p.name AS project_name
        FROM workspace_roots o JOIN workspaces w ON w.id=o.workspace_id
        JOIN project_sources s ON s.id=o.source_id LEFT JOIN projects p ON p.id=w.project_id
        WHERE w.hidden=0 OR o.id=? ORDER BY w.pinned DESC,w.name,w.id,o.id!=w.primary_root,o.path`)
      .all(current)) {
      places.push({
        generation,
        root: String(row.id),
        kind: String(row.kind),
        path: String(row.path),
        workspace: String(row.workspace),
        name: String(row.name),
        source: String(row.source),
        project: row.project ? String(row.project) : undefined,
        projectName: row.project_name ? String(row.project_name) : undefined,
      })
    }
    for (const chat of conversationIndex(db, localOwner)) {
      if (!chat.route) continue
      const thread: Thread = {
        root: chat.root,
        id: chat.conversation,
        title: chat.title,
        state: chat.state,
        updated: chat.updatedAt,
        decision: awaitingPermission(chat.conversation) || ['paused', 'uncertain', 'mismatch'].includes(chat.state),
        tool: savedRoute(chat.route).tool,
      }
      threads.push(thread)
      sessions.push(thread)
    }
    const tasks = db.prepare(`SELECT t.name,t.status,json_extract(t.data,'$.agent.tool') AS tool,
          json_extract(t.data,'$.goal') AS goal,json_extract(t.data,'$.gate') AS gate,
          d.id AS attempt,json_extract(d.data,'$.session') AS session
        FROM tasks t LEFT JOIN worker_dispatches d ON d.id=(
          SELECT id FROM worker_dispatches WHERE task_id=t.id ORDER BY position DESC LIMIT 1)
        WHERE t.run_id=? AND json_valid(t.data) ORDER BY t.position`)
    for (const row of db
      .prepare(`SELECT id,name,origin_root_id,updated_at,
        json_extract(metadata,'$.title') AS title,json_extract(metadata,'$.leader.goal') AS goal,
        json_extract(metadata,'$.leader.gate') AS gate,json_extract(metadata,'$.leader.state') AS state,
        json_extract(metadata,'$.leader.agent.tool') AS tool,json_extract(metadata,'$.leader.attempts[#-1].id') AS attempt
        FROM runs WHERE json_valid(metadata) AND id NOT IN (SELECT run_id FROM archived_runs)
        ORDER BY updated_at DESC,rowid DESC`)
      .all()) {
      const workers = tasks.all(row.id)
      const thread: Thread = {
        root: String(row.origin_root_id),
        id: String(row.id),
        run: String(row.name),
        title: String(row.title ?? row.goal ?? workers[0]?.goal ?? row.name),
        objective: row.title && row.goal ? String(row.goal) : undefined,
        state: String(row.state ?? workers[0]?.status ?? 'ready'),
        updated: String(row.updated_at),
        decision: !!row.gate || workers.some((worker) => !!worker.gate),
        tool: row.tool ? String(row.tool) : undefined,
      }
      threads.push(thread)
      if (thread.tool && row.attempt) sessions.push({ ...thread, participant: 'leader', attempt: String(row.attempt) })
      for (const worker of workers) {
        if (!worker.attempt || (!worker.session && worker.status !== 'running')) continue
        sessions.push({
          ...thread,
          participant: String(worker.name),
          attempt: String(worker.attempt),
          tool: String(worker.tool),
          state: String(worker.status),
        })
      }
    }
    return generation
  })
  if (!places.some((place) => place.root === current)) {
    const name = basename(ws.root) || ws.root
    places.unshift({ kind: location.kind, root: current, path: ws.root, name, source: name, generation })
  }
  for (const { name, dir, pane } of paneOwners()) {
    if (pane.settled || pane.runId) continue
    if (pane.origin && pane.cwd === dir)
      sessions.push({
        root: pane.origin,
        id: pane.binding.reservationId,
        pane: name,
        title: '@' + name,
        tool: pane.tool,
        state: 'terminal',
        updated: '',
        decision: false,
      })
  }
  threads.sort((a, b) => Date.parse(b.updated) - Date.parse(a.updated))
  return { current, folder, places, threads, sessions, generation }
}

export function validateDestination(ws: ReturnType<typeof workspace>, place: Destination, run?: string) {
  const actual = navigationWorkspace(ws.root, place.root)
  need(actual.root === place.path, 'Workspace changed')
  originId(actual, place.root)
  if (place.generation || place.workspace) {
    const valid = query((db) => {
      checkGeneration(db, place.generation ?? '')
      return (
        !place.workspace ||
        db.prepare('SELECT 1 FROM workspace_roots WHERE id=? AND workspace_id=?').get(place.root, place.workspace)
      )
    })
    need(valid, 'Workspace changed')
  }
  if (run) return runDirectory(actual, run, true)
}
