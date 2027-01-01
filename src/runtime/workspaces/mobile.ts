import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { deviceRegistry, type Grant } from '../../devices/registry.ts'
import { hash } from '../../devices/location.ts'
import { type Workspace, scope } from '../../devices/target.ts'
import { need } from '../../governance/git.ts'
import { directory } from '../../store/db/runs/home.ts'
import { beginCatalogEdit } from '../../store/db/workspaces/catalog.ts'
import { checkParents } from '../../store/git-paths.ts'
import { folderHome } from '../../store/workspace.ts'
import { saveWorkspace } from './catalog.ts'
import { discoverWorkspace } from './discovery.ts'

export type SharedDirectories = Record<string, string>

function safeName(name: string) {
  return typeof name === 'string' && /^[\p{L}\p{N}_-][\p{L}\p{M}\p{N}._ -]{0,79}$/u.test(name) && name === name.trim()
}

function identity(root: string) {
  const stat = fs.lstatSync(root)
  need(
    stat.isDirectory() && stat.uid === process.getuid?.() && !(stat.mode & 0o022) && fs.realpathSync(root) === root,
    'Invalid workspace directory',
  )
  return directory(root)
}

// The host shares one directory of immediate children with a named Device.
// A picker key describes a particular directory, not just its display name.
export function mobileWorkspaces(home: Workspace, shared: SharedDirectories = {}) {
  const store = deviceRegistry(home)
  const parents = new Map<string, { root: string; identity: string }>()
  for (const [id, root] of Object.entries(shared)) {
    need(
      typeof root === 'string' && path.isAbsolute(root) && root !== path.parse(root).root && root !== home.root,
      'Invalid workspace directory',
    )
    try {
      checkParents(root)
      parents.set(id, { root, identity: identity(root) })
    } catch {
      // An unplugged drive must not take the primary workspace offline.
    }
  }
  function enabled(parent: Grant) {
    return parents.has(parent.id) && parent.allow.includes('create')
  }
  function location(parent: Grant) {
    const dir = parents.get(parent.id)
    need(dir && enabled(parent) && identity(dir.root) === dir.identity, 'Workspace access denied')
    return dir.root
  }
  function candidate(parent: Grant, name: string) {
    need(safeName(name), 'Invalid workspace name')
    const root = path.join(location(parent), name)
    const id = identity(root)
    const git = path.join(root, '.git')
    const repository = !!fs.lstatSync(git, { throwIfNoEntry: false })
    const gitId = repository ? identity(git) : undefined
    if (repository) need(!fs.lstatSync(path.join(git, 'commondir'), { throwIfNoEntry: false }), 'Invalid checkout')
    const ws = { root, repository, home: repository ? path.join(git, 'fleet-node') : folderHome(root) }
    const key = scope(ws, parent.origin)
    need(key !== parent.workspace, 'Already paired')
    return { ws, key, pick: hash(JSON.stringify([parent.id, name, id, gitId, key])) }
  }
  function choices(parent: Grant) {
    const root = location(parent)
    return fs.readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
      if (!entry.isDirectory() || !safeName(entry.name)) return []
      try {
        return [candidate(parent, entry.name)]
      } catch {
        return []
      }
    })
  }
  function list(parent: Grant) {
    const added = new Set(store.bindings(parent).map((item) => item.workspace))
    return {
      directory: path.basename(location(parent)),
      items: [
        { name: path.basename(home.root), key: parent.workspace, repository: home.repository, added: true },
        ...choices(parent).map(({ ws, key, pick }) => ({
          name: path.basename(ws.root),
          key,
          repository: ws.repository,
          added: added.has(key),
          pick,
        })),
      ],
    }
  }
  function select(parent: Grant, input: unknown) {
    need(input && typeof input === 'object' && Object.keys(input).length === 1, 'Invalid workspace')
    const existing = store.bindings(parent)
    const root = location(parent)
    if ('pick' in input && input.pick === parent.workspace) return parent
    let selected
    if ('name' in input) {
      const name = input.name
      need(typeof name === 'string' && safeName(name) && existing.length < 64, 'Invalid workspace name')
      checkParents(root)
      const created = path.join(root, name)
      fs.mkdirSync(created, { mode: 0o700 })
      const id = directory(created)
      try {
        return attach(parent, candidate(parent, name))
      } catch (error) {
        try {
          if (location(parent) === root && directory(created) === id) fs.rmdirSync(created)
        } catch {
          // A changed or nonempty directory must survive a failed admission.
        }
        throw error
      }
    } else if ('pick' in input) {
      selected = choices(parent).find((item) => item.pick === input.pick)
    }
    need(selected, 'Workspace unavailable')
    const prior = existing.find((entry) => entry.workspace === selected.key)
    if (prior) {
      const [grant] = deviceRegistry(selected.ws).list({ id: prior.id })
      need(grant && grant.revision === parent.revision, 'Workspace changed')
      return grant
    }
    need(existing.length < 64, 'Workspace limit reached')
    return attach(parent, selected)
  }
  function attach(parent: Grant, selected: ReturnType<typeof candidate>) {
    const { ws, pick } = selected
    const excluded = new Set<string>()
    const found = discoverWorkspace(ws.root, excluded)
    need(
      found.root.path === ws.root &&
        (found.kind === 'git'
          ? found.gitDir.path === path.join(ws.root, '.git') && found.commonDir.path === found.gitDir.path
          : !ws.repository),
      'Invalid workspace',
    )
    saveWorkspace({ generation: beginCatalogEdit(), id: randomUUID() }, found, excluded)
    need(candidate(parent, path.basename(ws.root)).pick === pick, 'Workspace changed')
    const bound = store.bindWorkspace(parent, ws)
    const grant = deviceRegistry(ws).list({ id: bound.id })[0]
    need(grant && grant.revision === parent.revision, 'Workspace changed')
    return grant
  }
  function resolve(parent: Grant, key: string) {
    const entry = store.bindings(parent).find((item) => item.workspace === key)
    need(entry && path.dirname(entry.root) === location(parent), 'Workspace access denied')
    const { ws, key: current } = candidate(parent, path.basename(entry.root))
    need(current === key, 'Workspace changed')
    return { ws, id: entry.id }
  }
  return { enabled, list, select, resolve }
}
