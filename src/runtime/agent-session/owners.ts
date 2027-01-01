import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { locked } from '../../store/lock.ts'
import { need } from '../../governance/git.ts'
import type { TerminalBinding, ChildEvidence } from '../../types.ts'
export interface PaneIdentity {
  binding: TerminalBinding
  cwd: string
  directory: string
  tool: string
  origin?: string
  runId?: string
  attempt?: string
  session?: string
  storage?: string
  retained?: string
  settled?: true
  child?: ChildEvidence
}
export interface PaneOwner {
  file: string
  token: string
  dir: string
  name: string
  pane: PaneIdentity
}

export const writers = () => path.join(os.homedir(), '.coding-fleet', 'writers')
export function loadWriter(file: string) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
}
export function paneOwners(): PaneOwner[] {
  const home = writers()
  if (!fs.existsSync(home)) return []
  return fs
    .readdirSync(home)
    .filter((name) => /^[0-9a-f]{64}$/.test(name))
    .flatMap((name) => {
      const file = path.join(home, name)
      const writer = loadWriter(file)
      return writer?.pane ? [{ ...writer, file }] : []
    })
}
export function updatePane(owner: PaneOwner, child: ChildEvidence | 'check' | 'settled' | 'release') {
  const { file, token, pane } = owner
  return locked(writers(), () => {
    const current = loadWriter(file)
    if (current?.token !== token) return false
    need(isDeepStrictEqual(current.pane?.binding, pane.binding), 'Native reservation changed')
    if (child === 'check') return true
    if (child === 'release') fs.unlinkSync(file)
    else if (child === 'settled') {
      current.pane.settled = true
      saveWriter(file, current)
    } else if (current.pane.child) {
      need(
        current.pane.child.pid === child.pid && current.pane.child.startedAt === child.startedAt,
        'Native process changed',
      )
    } else {
      current.pane.child = child
      saveWriter(file, current)
    }
    return true
  })
}
export function saveWriter(file: string, record: { token: string }) {
  const tmp = file + '.' + randomUUID()
  fs.writeFileSync(tmp, JSON.stringify(record), { mode: 0o600, flag: 'wx' })
  fs.renameSync(tmp, file)
}
