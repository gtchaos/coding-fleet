import { projectMembers } from './project.ts'
import { isDeepStrictEqual } from 'node:util'
import { createHash } from 'node:crypto'
import path from 'node:path'
import fs from 'node:fs'
import { gitOutput, need } from '../../governance/git.ts'
import { workspace, requireProject } from '../../store/workspace.ts'
import { deviceDirectory, devicePermissions } from '../../store/grants/devices.ts'
type Workspace = ReturnType<typeof workspace>

async function trees(ws: Workspace) {
  requireProject(ws)
  const rows = await gitOutput(ws.root, ['worktree', 'list', '--porcelain', '-z'])
  return rows.split('\0\0').flatMap((record) => {
    const [location, head, branch] = record.split('\0')
    if (!location.startsWith('worktree ') || !head?.startsWith('HEAD ')) return []
    const root = location.slice(9)
    const id = createHash('sha256').update(record).digest('hex')
    return [
      {
        id,
        root,
        head: head.slice(5),
        name: path.basename(root),
        branch: branch?.replace(/^branch refs\/heads\//, '') ?? 'detached',
      },
    ]
  })
}
export async function projects(
  ws: Workspace,
  branch: string,
  grant: { device: string; origin: string; page?: string; revision?: number },
) {
  function authorize() {
    need(
      !process.env.FLEET_ROLE && !process.env.FLEET_TURN && isDeepStrictEqual(workspace(ws.root), ws),
      'Workspace changed',
    )
    need(
      devicePermissions(ws, grant.origin, grant.device, grant.revision, grant.page).includes('projects'),
      'Access revoked',
    )
  }
  authorize()
  if (!ws.repository && branch === '') return { members: projectMembers(ws.root), trees: [] }
  if (branch !== '') {
    requireProject(ws)
    need(typeof branch === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/.test(branch), 'Invalid branch')
    const home = path.join(deviceDirectory(), 'worktrees')
    fs.mkdirSync(home, { recursive: true, mode: 0o700 })
    const dir = fs.mkdtempSync(path.join(home, branch + '-'))
    try {
      authorize()
      await gitOutput(ws.root, [
        '-c',
        'core.hooksPath=/dev/null',
        'worktree',
        'add',
        '-b',
        'mobile/' + branch,
        dir,
        'HEAD',
      ])
    } catch (e) {
      try {
        fs.rmdirSync(dir)
      } catch {}
      throw e
    }
  }
  const current = await trees(ws)
  authorize()
  return { trees: current.map(({ id, name, branch, head }) => ({ id, name, branch, head })) }
}
