import { clean } from '../format.ts'
import type { Host } from './host.ts'
import type { DashboardState } from './state.ts'
import type { pendingWork } from './work.ts'

interface Deps extends Pick<Host, 'draw' | 'show'> {
  work: ReturnType<typeof pendingWork>
}

/** The /storage command: backups, archived and imported conversations, and disk space. */
export function storageMenu(ui: DashboardState, { work, draw, show }: Deps) {
  return (arg: string) => {
    const run = (action: string, target?: string) => {
      const ticket = ui.inputSequence
      work.queue(async () => {
        const { manageStorage } = await import('../../runtime/rpc/storage.ts')
        const result = await manageStorage(ui.repo, action, target)
        if (ticket !== ui.inputSequence) return
        if (action === 'status') {
          show({
            id: 'storage',
            title:
              'Storage · ' +
              result.runs +
              ' runs · ' +
              result.messages +
              ' messages · ' +
              Math.ceil(result.bytes / 1024) +
              ' KiB',
            hint: '↑↓ choose · Enter select · Esc cancel',
            items: [
              {
                value: 'backup',
                label: 'Back up now',
                description: result.error || 'Daily · keep 7 · ' + (result.lastBackup ?? 'No backup yet'),
              },
              {
                value: 'backups',
                label: 'View backups',
                description: 'Use fleet storage restore ID --confirm with dashboards closed',
              },
              {
                value: 'archived',
                label: 'Archived conversations',
                description: 'Archive with /storage archive NAME',
              },
              {
                value: 'imported',
                label: 'Imported history',
                description: 'Read-only conversations from another machine',
              },
              {
                value: 'clean',
                label: 'Preview cleanup',
                description: 'Confirmed notification records older than 30 days',
              },
              { value: 'compact', label: 'Reclaim space', description: result.reusableBytes + ' reusable bytes' },
            ],
            pick: (value) => run(value),
          })
        } else if (Array.isArray(result) && result.length) {
          show({
            id: 'storage',
            title: 'Storage · ' + action,
            search: 'Filter',
            hint: action === 'archived' ? 'Enter unarchive · Esc cancel' : 'Esc close',
            items: result.map((item, i) => ({
              value: String(i),
              label: clean(item.title ?? item.name ?? item.id ?? item.sender),
              description:
                (item.historyOnly ? 'History only · ' : '') +
                clean(item.body ?? item.file ?? item.updated ?? item.archived),
            })),
            pick: (i) => {
              const row = result[Number(i)]
              if (action === 'archived') run('unarchive', row.name)
              else if (action === 'imported') run('read', row.id)
              else ui.notice = clean(row.file ?? row.body)
            },
          })
        } else
          ui.notice = Array.isArray(result)
            ? 'Nothing here yet'
            : action === 'backup'
              ? (result.historyOnly ? 'History-only backup · ' : 'Backup saved · ') + result.file
              : action === 'clean'
                ? result.notifications + ' old notifications · fleet storage clean --confirm to delete'
                : action === 'compact'
                  ? 'Database compacted'
                  : action + ' · ' + target
        draw()
      })
    }
    const [action = 'status', target, extra] = arg.trim() ? arg.trim().split(/\s+/) : []
    if (
      extra ||
      ![
        'status',
        'backup',
        'backups',
        'archive',
        'archived',
        'unarchive',
        'imported',
        'read',
        'clean',
        'compact',
      ].includes(action)
    )
      throw Error('Use /storage or fleet storage --help')
    run(action, target)
  }
}
