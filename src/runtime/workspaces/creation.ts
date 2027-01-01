import { setImmediate } from 'node:timers/promises'
import fs from 'node:fs'
import path from 'node:path'
import { gitResult, need } from '../../governance/git.ts'
import { acquire } from '../../store/lock.ts'
import { databaseFile } from '../../store/db/orchestration-connection.ts'
import { directory } from '../../store/db/runs/home.ts'
import {
  catalog,
  encoded,
  overlap,
  type CatalogRequest,
  type Location,
  type Checkout,
} from '../../store/db/workspaces/catalog.ts'
import {
  lastVisit,
  reserve,
  inspectCreation,
  startAllocation,
  recordCheckout,
  endCreation,
  publish,
  type Plan,
  type Allocation,
} from '../../store/db/workspaces/creation.ts'
import { discoverWorkspace, discoveryEnvironment } from './discovery.ts'

type State = NonNullable<ReturnType<typeof catalog>>
type Options = {
  project: string
  name: string
  parent: string
  primary?: string
  selected?: string[]
  bases?: Record<string, string>
}

function git(root: string, ...args: string[]) {
  const env = { ...discoveryEnvironment(), GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' }
  const result = gitResult(root, ['-c', 'core.hooksPath=/dev/null', '-c', 'submodule.recurse=false', ...args], env)
  need(result.status === 0, result.stderr.toString().trim() || 'Workspace Git operation failed')
  return new TextDecoder('utf8', { fatal: true }).decode(result.stdout).replace(/\n$/, '')
}

// A checkout may invoke configured clean, process or smudge drivers even with hooks disabled.
function checkFilters(root: string) {
  const result = gitResult(
    root,
    ['config', '--name-only', '--get-regexp', '^filter\\..*\\.(clean|smudge|process)$'],
    discoveryEnvironment(),
  )
  need(
    result.status === 1 && !result.stderr.length,
    'Workspace creation requires a repository without external checkout filters',
  )
}

function verify(location: Location, excluded: ReadonlySet<string>) {
  const { excluded: reserved, ...actual } = discoverWorkspace(location.root.path, excluded)
  need(!reserved && encoded(actual) === encoded(location), 'Workspace location changed or reserved')
}

export function sourceLocation(row: State['sources'][number]): Location {
  const physical = { path: String(row.path), identity: String(row.identity) }
  if (row.kind === 'folder') return { kind: 'folder', root: physical }
  need(row.main_path, 'Main checkout unavailable')
  return {
    kind: 'git',
    root: { path: String(row.main_path), identity: String(row.main_identity) },
    gitDir: { path: String(row.main_git_path), identity: String(row.main_git_identity) },
    commonDir: physical,
  }
}

function checkParent(plan: Plan) {
  const parent = plan.parent
  need(
    fs.realpathSync(parent.path) === parent.path && directory(parent.path) === parent.identity,
    'Destination parent changed',
  )
  for (const repo of plan.repositories) {
    need(
      path.dirname(repo.destination) === parent.path && path.resolve(repo.destination) === repo.destination,
      'Invalid workspace destination',
    )
  }
}

function baseOf(root: string, ref: string) {
  const base = git(root, 'rev-parse', '--verify', '--end-of-options', ref + '^{commit}')
  need(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base), 'Invalid creation base')
  return base
}

export function previewCreation(options: Options, excluded: ReadonlySet<string>) {
  const state = catalog()
  const project = state?.projects.find((p) => p.id === options.project)
  need(state && project, 'Unknown Project')
  const sources = state.sources.filter((row) => row.project_id === options.project)
  const selected = options.selected ?? sources.filter((row) => row.included).map((row) => String(row.id))
  need(new Set(selected).size === selected.length && options.name.trim(), 'Invalid workspace selection')
  const parent = fs.realpathSync(options.parent)
  const plan: Plan = {
    generation: state.generation,
    project: options.project,
    revision: Number(project.revision),
    name: options.name.trim(),
    parent: { path: parent, identity: directory(parent) },
    primary: '',
    repositories: [],
    folders: [],
  }
  for (const id of selected) {
    const row = sources.find((s) => s.id === id)
    need(row, 'Unknown Project source')
    const location = sourceLocation(row)
    verify(location, excluded)
    const member = { id, name: String(row.name), revision: Number(row.revision) }
    if (location.kind === 'folder') {
      plan.folders.push({ ...member, location })
      continue
    }
    need(!member.name.includes('/') && !['.', '..'].includes(member.name), 'Invalid checkout name')
    const destination = path.join(parent, member.name)
    need(
      !fs.lstatSync(destination, { throwIfNoEntry: false }) &&
        !plan.repositories.some((r) => overlap(r.destination, destination)),
      'Workspace destination in use',
    )
    const ref = options.bases?.[id] ?? String(row.base_ref ?? 'HEAD')
    checkFilters(location.root.path)
    plan.repositories.push({ ...member, main: location, ref, base: baseOf(location.root.path, ref), destination })
  }
  const preferred = plan.repositories.find((r) => r.id === project.default_source) ?? plan.repositories[0]
  plan.primary = options.primary ?? preferred?.id
  need(
    plan.repositories.some((r) => r.id === plan.primary),
    'Select a primary repository or open a folder directly',
  )
  checkParent(plan)
  return {
    plan,
    total: sources.filter((s) => s.kind === 'git').length,
    warning: plan.folders.length ? 'Shared edits' : undefined,
  }
}

function checkedCheckout(repo: Allocation, excluded: ReadonlySet<string>, expected?: Checkout) {
  const { excluded: reserved, ...found } = discoverWorkspace(repo.destination, excluded)
  need(
    !reserved &&
      found.kind === 'git' &&
      found.root.path === repo.destination &&
      encoded(found.commonDir) === encoded(repo.main.commonDir) &&
      found.gitDir.path !== found.commonDir.path &&
      (!expected || encoded(found) === encoded(expected)),
    'Checkout identity changed',
  )
  const backlink = fs.readFileSync(path.join(found.gitDir.path, 'gitdir'), 'utf8').replace(/\n$/, '')
  need(
    fs.realpathSync(path.resolve(found.gitDir.path, backlink)) === path.join(repo.destination, '.git'),
    'Worktree link changed',
  )
  need(
    !git(repo.destination, 'branch', '--show-current') && baseOf(repo.destination, 'HEAD') === repo.base,
    'Checkout base changed',
  )
  return found
}

type Owner = { runCheckouts: ReadonlySet<string>; inUse: (destination: string) => boolean }
function rollback(plan: Plan, created: Map<string, Checkout>, owner: Owner, started: Set<string>) {
  const retained = new Set<string>()
  for (const repo of [...plan.repositories].reverse()) {
    try {
      if (!started.has(repo.id)) continue
      checkParent(plan)
      if (!fs.lstatSync(repo.destination, { throwIfNoEntry: false })) continue
      const proof = created.get(repo.id)
      need(proof && !owner.inUse(repo.destination), 'Unconfirmed or busy checkout')
      verify(repo.main, owner.runCheckouts)
      checkedCheckout(repo, owner.runCheckouts, proof)
      checkFilters(repo.destination)
      // Status and worktree remove both trust the index's assume-unchanged and skip-worktree bits.
      const files = git(repo.destination, 'ls-files', '-v', '-z').split('\0')
      need(
        files.every((file) => !file || file.startsWith('H ')),
        'Hidden worktree changes',
      )
      need(!git(repo.destination, 'status', '--porcelain', '--ignored', '--untracked-files=all'), 'Checkout has edits')
      git(repo.main.root.path, 'worktree', 'remove', repo.destination)
    } catch {
      retained.add(repo.id)
    }
  }
  return retained
}

// Only the local owner can enter here. No RPC or dashboard admission until the ownership cutover.
export async function createWorkspace(request: CatalogRequest, preview: Plan, owner: Owner, signal?: AbortSignal) {
  const plan = structuredClone(preview)
  const release = acquire(path.dirname(databaseFile()), 'provisioning', false)
  need(release, 'Workspace creation in progress')
  try {
    signal?.throwIfAborted()
    checkParent(plan)
    const completed = reserve(request, plan)
    if (completed) return completed
    // Only this uninterrupted attempt may compensate checkouts it allocated itself.
    const started = new Set<string>()
    const created = new Map<string, Checkout>()
    const recorded = new Map<string, Checkout>()
    for (const row of inspectCreation(request.id)!.allocations) {
      if (row.phase !== 'planned') started.add(String(row.source_id))
      if (row.evidence) recorded.set(String(row.source_id), JSON.parse(String(row.evidence)))
    }
    const recheck = () => {
      checkParent(plan)
      for (const folder of plan.folders) verify(folder.location, owner.runCheckouts)
      for (const repo of plan.repositories) {
        verify(repo.main, owner.runCheckouts)
        checkFilters(repo.main.root.path)
        need(baseOf(repo.main.root.path, repo.base) === repo.base, 'Creation base unavailable')
        need(!owner.runCheckouts.has(repo.destination), 'Reserved Run checkout')
        const proof = recorded.get(repo.id)
        if (proof) checkedCheckout(repo, owner.runCheckouts, proof)
        else
          need(
            !fs.lstatSync(repo.destination, { throwIfNoEntry: false }) && !owner.inUse(repo.destination),
            'Destination occupied',
          )
      }
    }
    try {
      recheck()
      for (const repo of plan.repositories) {
        if (recorded.has(repo.id)) continue
        signal?.throwIfAborted()
        checkParent(plan)
        verify(repo.main, owner.runCheckouts)
        checkFilters(repo.main.root.path)
        need(!owner.runCheckouts.has(repo.destination) && !owner.inUse(repo.destination), 'Destination occupied')
        startAllocation(request, plan, repo.id)
        fs.mkdirSync(repo.destination, { mode: 0o700 })
        started.add(repo.id)
        git(repo.main.root.path, 'worktree', 'add', '--no-checkout', '--detach', '--', repo.destination, repo.base)
        const location = checkedCheckout(repo, owner.runCheckouts)
        // Conditional includes can enable filters only inside the new linked worktree.
        checkFilters(repo.destination)
        git(repo.destination, 'read-tree', repo.base)
        git(repo.destination, 'checkout-index', '--all')
        recordCheckout(request, repo.id, location)
        created.set(repo.id, location)
        recorded.set(repo.id, location)
        await setImmediate()
      }
      signal?.throwIfAborted()
      recheck()
      return publish(request, plan)
    } catch (error) {
      if (signal?.aborted) throw error
      const retained = rollback(plan, created, owner, started)
      endCreation(request, retained)
      if (retained.size) throw Error('Inspect retained workspace paths for ' + request.id, { cause: error })
      throw error
    }
  } finally {
    release()
  }
}

export function openMain(generation: string, project: string, excluded: ReadonlySet<string>) {
  const state = catalog()
  need(state?.generation === generation, 'Workspace catalog changed')
  const preferred = state.projects.find((p) => p.id === project)?.default_source
  const row = state.sources.find((s) => s.id === preferred && s.project_id === project)
  need(row, 'No default source')
  const location = sourceLocation(row)
  verify(location, excluded)
  return location
}

export function openLast(generation: string, project: string, client: string, excluded: ReadonlySet<string>) {
  const id = lastVisit(generation, project, client)
  const state = catalog()
  const workspace = state?.workspaces.find((w) => w.id === id && w.project_id === project)
  need(state?.generation === generation && workspace, 'Last workspace changed')
  const links = new Set(state.folders.filter((f) => f.workspace_id === id).map((f) => f.root_id))
  for (const row of state.roots.filter((r) => r.workspace_id === id || links.has(r.id))) {
    const root = { path: String(row.path), identity: String(row.identity) }
    if (row.kind === 'folder') verify({ kind: 'folder', root }, excluded)
    else
      verify(
        {
          kind: 'git',
          root,
          gitDir: { path: String(row.git_path), identity: String(row.git_identity) },
          commonDir: { path: String(row.common_path), identity: String(row.common_identity) },
        },
        excluded,
      )
  }
  return workspace
}
