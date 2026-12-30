import { stdout } from 'node:process'
import { Input, truncateToWidth } from '@earendil-works/pi-tui'
import { clean } from '../format.ts'
import { type TeamActions, centerKeys, teamAction } from '../keyboard.ts'
import { runJob } from '../../runtime/jobs/client.ts'
import type { Fields } from '../../types.ts'
import { sidebarMin } from '../sidebar.ts'
import { canDiff } from '../../runtime/orchestration/workers.ts'
import { sessionActions } from '../../runtime/orchestration/attach.ts'
import type { Sidebar } from '../sidebar.ts'
import type { navigation } from './navigation.ts'
import type { runSession } from './run.ts'
import type { nativeSessions } from './sessions.ts'
import { attention, type DashboardState, type Prompt } from './state.ts'
import type { pendingWork } from './work.ts'
import type { Board, Host, Runtime } from './host.ts'

interface Deps extends Pick<Host, 'draw' | 'refresh' | 'guard' | 'chatWidth'> {
  runtime: Runtime
  side: Sidebar
  board: Board
  work: ReturnType<typeof pendingWork>
  nav: ReturnType<typeof navigation>
  run: ReturnType<typeof runSession>
  sessions: ReturnType<typeof nativeSessions>
}

/** Keys that act on a participant, in the roster and in Command Center. */
export function teamKeys(
  ui: DashboardState,
  { runtime, side, board, work, nav, run, sessions, draw, refresh, guard, chatWidth }: Deps,
) {
  let refreshing = false
  function ask(label: string, fields: Omit<Prompt, 'field'>) {
    const room = Math.max(8, (side.focused ? chatWidth() : stdout.columns) - 16)
    const field = new Input({ prompt: truncateToWidth(clean(label), room, '…') + '> ' })
    field.onEscape = () => {
      ui.input = undefined
      draw()
    }
    field.onSubmit = guard((body: string) => answer(body))
    ui.input = { field, ...fields }
  }
  function answer(body: string) {
    const { to, gate, options: offered } = ui.input!
    ui.input = undefined
    if (side.focused) board.close()
    if (!body.trim() || !gate) return
    // Command Center numbers every option. The compact roster prompt historically accepts literal values first.
    const choices = offered ?? [],
      typed = body.trim()
    const numbered = /^[1-9]\d*$/.test(typed) && (side.focused || !choices.includes(typed))
    const chosen = numbered ? (choices[Number(typed) - 1] ?? body) : body
    run.decide({ id: gate, from: to!, question: '', options: choices }, chosen)
  }
  /** What each team view key does here. The table requires an entry for every key it declares. */
  const teamActions: TeamActions = {
    quit: () => run.quit(),
    fold() {
      if (ui.data.tasks[0].task !== 'leader') return
      board.toggle()
      ui.index = 0
    },
    next() {
      const next = ui.data.tasks.findIndex((t, i) => i > ui.index && attention(t))
      const target = next < 0 ? ui.data.tasks.findIndex(attention) : next
      if (target >= 0) {
        board.expand()
        ui.index = target
      } else ui.notice = 'No pending decisions'
    },
    help: () => board.help(),
    inbox: () => board.inbox(),
    details: () => board.details(),
    logs: () => board.output(false),
    diff: () => board.output(true),
    refreshPr() {
      if (refreshing) return
      refreshing = true
      ui.notice = 'Refreshing PR'
      const destination = ui.dir
      void runJob(destination, { kind: 'view' }, runtime.runId(destination))
        .then(
          () => {
            if (ui.dir === destination) ui.noticeOnRefresh = 'PR refreshed'
          },
          (error) => {
            if (ui.dir === destination) ui.notice = clean(error)
          },
        )
        .finally(() => {
          refreshing = false
          refresh()
        })
    },
    openPr() {
      if (!ui.data.pr) return
      const destination = ui.dir
      work.queue(async () => {
        await runJob(destination, { kind: 'open' }, runtime.runId(destination))
      })
      ui.notice = 'Opening ' + ui.data.pr.url
    },
    decide() {
      const row = ui.row
      if (!row.gate) throw Error('No decision pending')
      const gate = (ui.snapshot.mail ?? []).find((m) => m.id === row.gate)
      if (!gate) throw Error('Decision no longer available')
      const choices = gate.options ?? []
      if (side.focused) board.decision(gate.body, choices)
      ask(
        'Decide ' +
          row.task +
          (!side.focused && choices.length
            ? ' [' +
              choices
                .slice(0, 9)
                .map((o, i) => i + 1 + ' ' + o)
                .join(' / ') +
              ']'
            : ''),
        { to: row.task, gate: row.gate, options: choices },
      )
    },
    chat: () => nav.openChat(ui.index),
    attach: () => sessions.attachSession(ui.row),
    resume: () => confirmAttempt('resume'),
    stop: () => confirmAttempt('stop'),
  }
  function attemptProblem(row: Fields, action: 'resume' | 'stop') {
    if (!row.attempt || row.tool === 'native' || row.task === 'review')
      return 'No managed CLI attempt. Use the native host for native tasks.'
    if (action === 'stop' && (row.phase ?? row.state) !== 'running' && !row.stale) return 'No running attempt'
    if (action === 'resume' && (!row.resumable || row.gate)) return 'No stopped session to resume'
  }
  function confirmAttempt(action: 'resume' | 'stop') {
    const problem = attemptProblem(ui.row, action)
    if (problem) {
      ui.notice = problem
      return
    }
    if (side.focused) board.details()
    ui.confirm = action
  }
  function centerKey(key: string, raw: string) {
    const help = raw === '?'
    const row = ui.row
    const actions = centerKeys.filter(({ label, action }) => {
      if (!help && key !== label) return false
      if (action === 'pin') return stdout.columns >= sidebarMin
      if (!ui.dir) return false
      if (action === 'openPr' || action === 'refreshPr') return !!ui.data.pr
      if (action === 'inbox') return true
      // Empty filters, group controls and standalone terminals have no managed assignment.
      if (!side.highlights(row) || ui.changed()) return false
      switch (action) {
        case 'diff':
          return canDiff(ui.currentWorker())
        case 'logs':
          return !!row.attempt
        case 'attach':
          return sessionActions(ui.snapshot, row.task).attach
        case 'decide':
          return !!row.gate
        case 'resume':
        case 'stop':
          return !attemptProblem(row, action)
        default:
          return true
      }
    })
    if (help) {
      board.centerHelp(actions.map(({ label, help }) => label.padEnd(12) + help))
      return true
    }
    if (!actions.length) return false
    const { action } = actions[0]
    if (action === 'pin') nav.togglePin()
    else teamActions[action]()
    return true
  }
  function boardKey(k: string, ch: string, raw: string) {
    const row = ui.row,
      action = teamAction(k, ch, ui.cmd === 'tui')
    // Leaving works from every page and prompt of the view.
    if (action === 'quit') return teamActions.quit()
    if (ui.confirm) {
      const action = ui.confirm
      ui.confirm = ''
      if (side.focused) board.close()
      if (k !== 'y' || !row.attempt) return
      if (action === 'stop') return run.stop(row, 'confirmed')
      const destination = ui.dir
      void runJob(
        destination,
        { kind: 'resume', name: row.task, attempt: row.attempt, session: row.session },
        runtime.runId(destination),
      ).then(
        ({ failed }) => {
          if (ui.dir !== destination) return
          ui.noticeOnRefresh = row.task + (failed ? ' failed, check logs' : ' returned')
          refresh()
        },
        (error) => {
          if (ui.dir !== destination) return
          ui.notice = clean(error)
          refresh()
        },
      )
      ui.notice = 'Requested one resume for ' + row.task
      return
    }
    const selection = board.navigate(raw, k)
    if (selection !== undefined) {
      ui.index = selection
      return
    }
    if (board.reading) {
      if (k !== 'escape') return
      const from = board.close()
      return from === undefined ? refresh() : nav.openChat(from)
    }
    if (ui.cmd === 'tui' && k === 'escape') return nav.openChat(ui.index)
    if (action) return teamActions[action]()
  }
  return { boardKey, centerKey }
}
