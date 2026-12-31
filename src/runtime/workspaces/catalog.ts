import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { need } from '../../governance/git.ts'
import { query } from '../../store/db/orchestration-connection.ts'
import {
  checkGeneration,
  findRoot,
  keepWorkspace,
  registerSource,
  type CatalogRequest,
} from '../../store/db/workspaces/catalog.ts'
import { discoverWorkspace, mainCheckout } from './discovery.ts'

type Discovery = ReturnType<typeof discoverWorkspace>

function verify(expected: Discovery, runCheckouts: ReadonlySet<string>) {
  const current = discoverWorkspace(expected.root.path, runCheckouts)
  need(!current.excluded && isDeepStrictEqual(expected, current), 'Workspace location changed or reserved by a Run')
  return current
}

function describe(expected: Discovery, runCheckouts: ReadonlySet<string>, project: string | null) {
  const location = verify(expected, runCheckouts)
  const main = location.kind === 'git' ? mainCheckout(location, runCheckouts) : undefined
  const label = (dir: string) => path.basename(dir) || dir
  return {
    location,
    main,
    name: label(location.root.path),
    sourceName: label(main?.root.path ?? location.root.path),
    project,
  }
}

export function addSource(
  request: CatalogRequest,
  expected: Discovery,
  runCheckouts: ReadonlySet<string>,
  project: string,
) {
  return registerSource(request, describe(expected, runCheckouts, project))
}

export function saveWorkspace(
  request: CatalogRequest,
  expected: Discovery,
  runCheckouts: ReadonlySet<string>,
  project: string | null = null,
) {
  return keepWorkspace(request, describe(expected, runCheckouts, project))
}

export function selectWorkspace(
  generation: string,
  id: string,
  expected: Discovery,
  runCheckouts: ReadonlySet<string>,
) {
  const location = verify(expected, runCheckouts)
  const root = query((db) => {
    checkGeneration(db, generation)
    return findRoot(db, location)
  })
  need(root?.workspace_id === id, 'Workspace root changed')
  return String(root.id)
}
