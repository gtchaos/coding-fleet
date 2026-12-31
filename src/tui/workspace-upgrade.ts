import type { Diagnosis } from '../agents/doctor.ts'
import type { Choice } from './chat.ts'
import { clean } from './format.ts'

type Preview = Diagnosis['workspaceUpgrade']
type Root = Preview['roots'][number]
export const upgradeTitle = 'Workspace upgrade preview'
const status = { ready: 'Ready to verify', missing: 'Missing or inaccessible', conflict: 'Conflicting evidence' }
const advice = {
  ready: 'Use /resume to settle decisions and finish queued or unpublished work before upgrading.',
  missing: 'Restore the mount or directory access and run doctor again.',
  conflict: 'Inspect the original directory, Git links and worktrees before resuming.',
}
function counts(row: Root) {
  return [
    row.decisions + ' pending decisions',
    row.inputs + ' queued inputs',
    row.unpublished + ' unpublished Runs',
    row.rules + ' Automation rules',
    row.checkouts + ' retained checkouts',
    row.branches + ' branches',
  ].join(' · ')
}
function notes(report: Preview) {
  const lines: string[] = []
  if (report.unavailable) lines.push('Cannot read the Fleet profile. Check Store access and retry.')
  else if (!report.roots.length) lines.push('No saved work to verify.')
  else lines.push('Estimates only. Earlier versions may not detect a replaced checkout or Git directory.')
  if (report.daemon === 'unknown')
    lines.push('Incompatible or unknown Terminal Daemon. Finish shells with the previous build before upgrading.')
  return lines
}

export function upgradeLines(report: Preview) {
  return [
    upgradeTitle,
    ...notes(report),
    ...report.roots.flatMap((row) => [
      clean(row.root) + ' · ' + status[row.status],
      '  ' + counts(row),
      '  ' + advice[row.status],
    ]),
  ]
}

export function upgradeMenu(report: Preview, show: (choice: Choice) => void): Choice {
  const items = report.roots.map((row, i) => ({
    value: String(i),
    label: clean(row.root),
    description: status[row.status],
  }))
  return {
    id: 'workspace-upgrade',
    title: upgradeTitle,
    detail: notes(report).join('\n'),
    hint: 'Enter inspect · Esc close',
    search: items.length ? 'Search roots' : undefined,
    items: items.length ? items : [{ value: 'close', label: 'Close' }],
    pick(value) {
      const row = report.roots[Number(value)]
      if (row)
        show({
          id: 'workspace-upgrade-root',
          title: status[row.status],
          detail: [clean(row.root), counts(row), advice[row.status]].join('\n'),
          hint: 'Enter back · Esc close',
          items: [{ value: 'back', label: 'All roots' }],
          pick: () => show(upgradeMenu(report, show)),
        })
    },
  }
}
