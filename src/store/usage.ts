import { runMetadata, type RunHistoryRow } from './db/runs/leader-attempts.ts'
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Run, Attempt } from '../types.ts'
import { query } from './db/orchestration-connection.ts'
import { loadTasks } from './db/tasks/task-store.ts'
import type { nativeUsage, NativeReport } from './native-usage.ts'
import { homeKey, directory } from './db/runs/home.ts'
import { folderHome, type workspace } from './workspace.ts'

export function localDay(date: Date) {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86400000
}
export type UsageScope = 'project' | 'global'
export interface UsageSample {
  day: number
  tokens: number
  agent: string
  provider: string
  model: string
  role: string
  run: string
  project: string
}

type Workspace = ReturnType<typeof workspace>
function projects(db: DatabaseSync, ws: Workspace) {
  const homes = [ws.home]
  if (ws.repository) homes.push(folderHome(ws.root))
  return new Map(homes.filter((home) => fs.existsSync(home)).map((home) => [homeKey(db, home), home]))
}

// Native CLIs may start in a subdirectory or a linked Git worktree.
function projectRoot(cwd: string) {
  if (!path.isAbsolute(cwd)) return ''
  try {
    const root = fs.realpathSync(cwd)
    for (let dir = root; dir !== path.dirname(dir); dir = path.dirname(dir)) {
      const git = path.join(dir, '.git')
      const marker = fs.lstatSync(git, { throwIfNoEntry: false })
      if (marker?.isDirectory()) return dir
      if (marker?.isFile() && marker.size < 4096) {
        const match = /^gitdir: (.+)\/.git\/worktrees\//.exec(fs.readFileSync(git, 'utf8'))
        return match ? path.resolve(dir, match[1]) : dir
      }
    }
    return root
  } catch {
    return path.resolve(cwd)
  }
}

type Owner = { project: string; run: string; role: string; local: boolean }
export function workspaceUsage(
  ws: Workspace,
  scope: UsageScope = 'project',
  since = 0,
  native: Awaited<ReturnType<typeof nativeUsage>> = { calls: [], skipped: 0, reports: [] },
): { samples: UsageSample[]; skipped: number; reports?: NativeReport[] } {
  const global = scope === 'global'
  const roots = new Map<string, string>()
  function root(cwd: string) {
    if (!roots.has(cwd)) roots.set(cwd, projectRoot(cwd))
    return roots.get(cwd)!
  }
  const current = root(ws.root)
  const label = (key: string) =>
    global && key
      ? (path.basename(key) || '/') + ' · ' + createHash('sha256').update(key).digest('hex').slice(0, 8)
      : path.basename(key) || '?'
  const samples = new Map<string, UsageSample>()
  let skipped = native.skipped
  function add(owner: Owner, agent: string, provider: string, model: string, time: number, tokens?: number) {
    if (!global && !owner.local) return
    if (!Number.isFinite(time) || tokens === undefined || !Number.isSafeInteger(tokens) || tokens < 0) {
      skipped++
      return
    }
    if (time < since) return
    const day = localDay(new Date(time))
    const project = label(owner.project)
    const run = global ? owner.run + ' · ' + project : owner.run
    const role = owner.role
    const key = JSON.stringify([day, run, agent, provider, role, model])
    const old = samples.get(key)
    if (old) old.tokens += tokens
    else samples.set(key, { day, run, project, agent, provider, role, model, tokens })
  }

  const owners = new Map<string, Owner>()
  const reported = new Set<string>()
  const hostSessions = new Map<string, string | null>()
  for (const call of native.calls) {
    const id = call.agent + ':' + call.session
    reported.add(id)
    // A host can bind an actual CLI session instead of a host-only reference.
    const prior = hostSessions.get(call.session)
    hostSessions.set(call.session, prior === undefined || prior === id ? id : null)
  }
  // Existing Run data supplies attribution and fallback for tools without native history.
  // Never add Fleet's receipt on top of the same native session.
  query((db) => {
    const homes = projects(db, ws)
    for (const row of db
      .prepare(
        'SELECT id,home,directory,name,COALESCE(data_key,name) AS key,metadata,history_count,task_folder FROM runs',
      )
      .iterate() as Iterable<RunHistoryRow & { home: string; directory: string; name: string; key: string }>) {
      const home = homes.get(row.home)
      let local = false
      if (home) {
        try {
          local = directory(path.join(home, row.key)) === row.directory
        } catch {
          /* removed checkout */
        }
        if (!local && !global) skipped++
      }
      let state: Pick<Run, 'root' | 'audits' | 'leader' | 'tasks'>
      try {
        state = { ...runMetadata(db, row), tasks: loadTasks(db, row.id) }
        if (
          !Array.isArray(state.audits) ||
          state.audits.some((a) => !a?.id) ||
          (state.leader && !Array.isArray(state.leader.attempts))
        )
          throw Error('Invalid Run')
      } catch {
        if (global || local) skipped++
        continue
      }
      const project = local ? current : root(typeof state.root === 'string' ? state.root : '')
      const name = home && ws.repository && home !== ws.home ? row.name + ' · folder' : row.name
      const run = global ? row.name + ' · ' + row.id.slice(-8) : name
      function attempt(role: string, r: Attempt, fallback?: string) {
        if (!r || r.evidence === 'mismatch') {
          if (global || local) skipped++
          return
        }
        const owner = { project, run, role, local }
        const agent = r.agent?.tool ?? '?'
        const id = agent === 'native' && r.session ? hostSessions.get(r.session) : agent + ':' + r.session
        if (r.session && id && reported.has(id)) {
          if (agent !== 'native' || !owners.has(id)) owners.set(id, owner)
          return
        }
        const model = r.actual || (r.agent?.model ? '~' + r.agent.model : agent + ' · ?')
        add(owner, agent, r.agent?.provider ?? '?', model, Date.parse(r.startedAt ?? fallback ?? ''), r.tokens)
      }
      for (const r of state.leader?.attempts ?? []) attempt('Leader', r)
      for (const t of state.tasks)
        for (const r of t.attempts) attempt(t.type === 'verify' ? 'Verifier' : 'Developer', r)
      for (const a of state.audits) if (a.reviewAttempt) attempt('Review', a.reviewAttempt, a.startedAt)
    }
  })
  for (const c of native.calls) {
    if (c.time < since) continue
    const id = c.agent + ':' + c.session
    let owner = owners.get(id)
    if (!owner) {
      const project = root(c.cwd)
      const local = project === current || (!ws.repository && project.startsWith(current + path.sep))
      owner = {
        project,
        local,
        role: 'External',
        run: c.agent + ' · ' + createHash('sha256').update(id).digest('hex').slice(0, 10),
      }
    }
    add(owner, c.agent, c.provider || '?', c.model || '?', c.time, c.tokens)
  }
  const result = { samples: [...samples.values()], skipped }
  return global && native.reports.length ? { ...result, reports: native.reports } : result
}
