import type { Fields, Task, Run, PlannedRun, Route } from '../types.ts'
import { isDeepStrictEqual } from 'node:util'
import fs from 'node:fs'
import path from 'node:path'
import {
  git,
  commit,
  inside,
  text,
  need,
  unique,
  planCommands,
  gitResult,
  requireDirectBranch,
} from '../governance/git.ts'
import { route, capabilities, discover } from '../agents/agents.ts'
import { checkIntegrationBranch, loadRun } from './db/runs/run-store.ts'
import { id, location, save, edit } from './store.ts'
import { generateId } from './db/generated-id.ts'
import { requireProject, runCheckoutParent } from './workspace.ts'
import { independent } from './rules.ts'

// What a plan may contain, and how a trusted plan becomes a Run.
const strings = (a: unknown) => Array.isArray(a) && a.every(text) && unique(a).length === a.length
const conflicts = (a: string, b: string) => inside(a, b) || inside(b, a)
type PlannedTask = Pick<Task, 'id' | 'goal'> &
  Partial<Pick<Task, 'type' | 'paths' | 'after' | 'contracts' | 'skills'>> & { agent: Fields }
export function planTasks(list: PlannedTask[]) {
  need(Array.isArray(list) && list.length && list.length <= 100, 'Expected 1–100 tasks')
  const tasks: Task[] = [],
    prior = new Map<string, Set<string>>()
  for (const { id: name, goal, type = 'implement', paths = [], after = [], contracts = [], skills, agent } of list) {
    need(
      !['review', 'leader', 'user'].includes(id(name)) && !prior.has(name) && text(goal),
      'Duplicate, reserved or invalid task',
    )
    need(['implement', 'verify'].includes(type), 'Invalid task type')
    need(
      strings(paths) &&
        (type === 'verify' || paths.length) &&
        paths.every(
          (p) =>
            !/[\\:*?[\]]/.test(p) && p.split('/').every((x) => x && !['.', '..', '.git'].includes(x.toLowerCase())),
        ),
      'Use literal repository paths',
    )
    need(
      strings(contracts) && strings(after) && after.every((k) => prior.has(k)),
      'Dependencies must precede their tasks',
    )
    need(
      skills === undefined || (strings(skills) && skills.every((name) => /^[a-z0-9][a-z0-9._:-]*$/i.test(name))),
      'Use unique skill names, not paths or prompts',
    )
    const deps = new Set<string>(after.flatMap((k) => [k, ...prior.get(k)!]))
    for (const t of tasks) {
      if (deps.has(t.id)) continue
      need(
        !t.paths.some((p) => paths.some((q) => conflicts(p.toLowerCase(), q.toLowerCase()))) &&
          !contracts.some((c) => t.contracts.includes(c)),
        'Unordered scope conflict: ' + t.id + ' / ' + name,
      )
    }
    prior.set(name, deps)
    tasks.push({
      id: name,
      type,
      goal,
      paths,
      after,
      contracts,
      skills,
      agent: route(agent),
      state: 'pending',
      attempts: [],
    })
  }
  return tasks
}

export function init(
  repo: string,
  plan: Fields,
  vendors: string[] = [],
  policy: Partial<Pick<Run, 'permissions' | 'autoPublish'>> = {},
) {
  const { name, base, limit = 3 } = plan
  const ws = location(repo, id(name))
  requireProject(ws)
  const { root, dir } = ws
  need(dir, 'Missing fleet directory')
  const saved = ws.list.includes(name) ? loadRun(dir, 'none') : undefined
  need(
    path.dirname(dir) === ws.home && (!saved || saved.state.base),
    'This Run started in folder mode. Start a new Run for team work.',
  )
  const owner = saved?.id ?? generateId('run')
  const generated = 'fleet/' + owner + '/integration'
  const previous = saved?.state.ref
  const branch = plan.branch === undefined ? (previous?.slice('refs/heads/'.length) ?? generated) : plan.branch
  need(text(branch) && text(base), 'Supply a trusted base and integration branch')
  need(
    branch === generated || !/^fleet(?:\/|$)/i.test(branch),
    'Reserved Fleet branch. Choose a name outside fleet/ and avoid fleet itself.',
  )
  git(root, 'check-ref-format', '--branch', branch)
  const ref = 'refs/heads/' + branch
  need(!previous || previous === ref, 'Keep the recorded integration branch')
  const sha = commit(root, base)
  function prepareBranch() {
    checkIntegrationBranch(ws.home, owner, ref)
    need(gitResult(root, ['symbolic-ref', '-q', ref]).status === 1, 'Use a direct integration branch')
    const existing = gitResult(root, ['rev-parse', '--verify', '--quiet', '--end-of-options', ref])
    if (existing.status === 1) {
      need(!previous, 'Restore the recorded integration branch')
      git(root, 'update-ref', '--no-deref', ref, sha, '')
    } else {
      need(existing.status === 0, 'Cannot verify the integration branch')
      need(
        branch !== generated || previous === ref,
        'Generated integration branch already exists. Inspect it and choose a separate branch for this plan.',
      )
    }
    requireDirectBranch(root, ref)
    need(commit(root, ref) === sha, 'Start with a dedicated integration branch at the base commit')
  }
  const tasks = planTasks(plan.tasks)
  const reviewer = route(plan.reviewer)
  const authors = tasks.filter((t) => t.type === 'implement')
  const complex = plan.design !== undefined || plan.complexity === 'complex'
  const complexity = complex ? 'complex' : (plan.complexity ?? 'small')
  need(
    plan.complexity === undefined || ['small', 'standard', 'complex'].includes(plan.complexity),
    'Invalid complexity',
  )
  if (complex)
    need(
      text(plan.design) && plan.design.length <= 4000 && authors.length,
      'Complex work needs a one-line design and implementation tasks. Include approach, risks and tests.',
    )
  need(Number.isInteger(limit) && limit > 0 && limit <= 100, 'Invalid concurrency limit')
  const { checks, setup } = planCommands(root, sha, plan.checks, plan.setup)
  const routes: Route[] = [...tasks.map((t) => t.agent), reviewer, ...(plan.alternates ?? []).map(route)].map((r) =>
    JSON.parse(JSON.stringify(r)),
  )
  const cross = unique(routes.map((a) => a.vendor)).length > 1
  need(
    !cross || (reviewer.tool !== 'native' && independent(tasks, reviewer)),
    'Reserve an independent CLI reviewer spanning vendors',
  )
  need(
    unique(routes.filter((a) => a.tool === 'native').map((a) => a.vendor)).length <= 1,
    'Only one native host vendor',
  )
  const found = discover()
  const state: Omit<PlannedRun, 'mail' | 'updated' | 'permissions' | 'workspace'> = {
    vendors,
    name,
    root,
    ref,
    complexity,
    design: plan.design,
    base: sha,
    limit,
    setup,
    checks,
    tasks,
    reviewer,
    cross,
    routes,
    audits: [],
    detected: Object.keys(found),
  }
  function authorize(allowed: string[] = []) {
    const detected = capabilities(found)
      .filter((a) => a.installed && a.vendor !== 'backend')
      .map((a) => a.vendor)
    need(!allowed.length || routes.every((r) => allowed.includes(r.vendor)), 'Route outside authorized vendors')
    if (!cross && (allowed.length || unique([...detected, reviewer.vendor]).length) > 1) {
      need(
        text(plan.singleVendorReason),
        'Use multiple authorized vendors or record singleVendorReason (installation alone does not authorize sharing)',
      )
      state.singleVendorReason = plan.singleVendorReason
    }
    state.vendors = allowed
  }
  fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 })
  if (fs.existsSync(dir)) {
    edit(dir, (waiting, _, run) => {
      const last = waiting.audits.at(-1)
      if (waiting.ref && waiting.design && !waiting.designApproval && last?.plan && last.state === 'fail') {
        need(
          complex &&
            waiting.root === root &&
            waiting.ref === ref &&
            waiting.base === sha &&
            waiting.tasks.every((t) => t.state === 'pending') &&
            isDeepStrictEqual(waiting.checks, checks) &&
            isDeepStrictEqual(waiting.setup ?? {}, setup) &&
            routes.every((r) => waiting.routes?.some((old) => isDeepStrictEqual(old, r))) &&
            !policy.permissions &&
            !policy.autoPublish,
          'Revise the design within the original branch, checks and routes',
        )
        state.audits = waiting.audits
      } else
        need(
          waiting.leader &&
            !waiting.ref &&
            waiting.root === root &&
            waiting.base === sha &&
            routes.every((r) => r.tool !== 'native' || r.vendor === waiting.leader?.agent.vendor),
          'Fleet already initialized or bootstrap base changed',
        )
      authorize(waiting.vendors)
      // Startup policy belongs to the user who launched the Run. A plan pinned later cannot change it.
      need(
        policy.permissions === undefined && policy.autoPublish === undefined,
        'Permissions and publication were set when this Run started',
      )
      need(owner === run, 'Run changed before initialization')
      prepareBranch()
      Object.assign(waiting, state, { workspace: waiting.workspace ?? runCheckoutParent(root, run) })
    })
  } else {
    authorize(vendors)
    need(!saved, 'Run directory changed')
    prepareBranch()
    save(
      dir,
      {
        ...state,
        workspace: runCheckoutParent(root, owner),
        mail: [],
        permissions: policy.permissions ?? 'auto',
        autoPublish: policy.autoPublish,
      },
      { run: owner },
    )
  }
  return { run: name, base: sha, tasks: tasks.map((t) => t.id), ...(complex ? { next: 'fleet audit --design' } : {}) }
}
