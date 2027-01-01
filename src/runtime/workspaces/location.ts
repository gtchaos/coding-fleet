import { workspace, folderHome } from '../../store/workspace.ts'
import { originId } from '../../store/db/workspaces/access.ts'

// A saved folder keeps its own home even if a Git checkout now shares its physical directory.
export function navigationWorkspace(repo: string, expected?: string) {
  const actual = workspace(repo)
  if (expected && actual.repository) {
    const folder = { root: actual.root, home: folderHome(actual.root), repository: false }
    if (originId(folder) === expected) return folder
  }
  return actual
}
