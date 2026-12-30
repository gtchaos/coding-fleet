import type { Conversation } from '../chat.ts'
import { sidebarStatus } from '../sidebar.ts'
import { jobLabel, footerLines } from '../footer.ts'
import { clean } from '../format.ts'
import type { Fields } from '../../types.ts'
import { startsOnMessage } from '../../runtime/orchestration/dispatch.ts'
import { chatReadOnly as readOnly, leaderBlockReason } from '../../runtime/orchestration/leader.ts'
import type { Sidebar } from '../sidebar.ts'
import type { chatThreads } from './chats.ts'
import type { decisionPrompts } from './decisions.ts'
import type { runSession } from './run.ts'
import { attention, type DashboardState } from './state.ts'
import type { Host, Panes } from './host.ts'

interface Deps extends Pick<Host, 'rows'> {
  side: Sidebar
  panes: Panes
  run: ReturnType<typeof runSession>
  chats: ReturnType<typeof chatThreads>
  decisions: ReturnType<typeof decisionPrompts>
  directory: string
  branch: string
}

/** What the lines around a chat say. A hint and the key it names share one check, so neither is offered alone. */
export function statusLine(ui: DashboardState, { side, panes, run, chats, decisions, directory, branch, rows }: Deps) {
  // Use the same target for the right-hand hint and F2. F2 only browses to it: the open thread stays open.
  const quietFooter = (talk: Conversation) => side.focused || !!talk.asked || talk.field.isShowingAutocomplete()
  function footerTarget() {
    if (ui.blank) return
    const pending = ui.data.tasks.filter(attention)
    if (pending.length) return { row: pending[0], pending: true, label: '! Needs You ' + pending.length }
    const active = sidebarRows().filter((t) => sidebarStatus(t) === 'Working')
    if (active.length) return { row: active[0], pending: false, label: active.length + ' active' }
  }
  function canQueue(talk: Conversation) {
    return (
      !talk.asked &&
      !talk.editor.shellMode &&
      !ui.locked() &&
      ui.row.task === 'leader' &&
      run.leaderBusy() &&
      !!talk.editor.getText().trim()
    )
  }
  const backgroundCount = () =>
    ui.locked() || ui.reading || quietFooter(chats.current()) ? 0 : panes.size + chats.runningShells().length
  const terminalHint = (room: number) => jobLabel(backgroundCount(), room)
  function footerMode(quiet: boolean) {
    if (ui.reading) return 'transcript'
    if (ui.chord) return 'chord'
    if (ui.shortcutsOpen) return 'shortcuts'
    if (side.focused) return 'sidebar'
    return quiet ? 'quiet' : 'chat'
  }
  function footer(width: number) {
    const talk = chats.current(),
      quiet = quietFooter(talk)
    const waiting = decisions.current() ? [] : decisions.list()
    const row = ui.row
    return footerLines(Math.max(1, width - 2), {
      row,
      notice: ui.notice,
      directory: ui.snapshot.project ? ui.snapshot.root : directory,
      mode: footerMode(quiet),
      ref:
        ui.snapshot.project?.branch ??
        (ui.options.members
          ? 'Task · ' + ui.options.members
          : ui.snapshot.base === ''
            ? 'Folder mode'
            : (ui.snapshot.ref?.replace(/^refs\/heads\//, '') ?? branch)),
      title: ui.thread ? clean(ui.thread.title) : ui.dir ? clean(ui.snapshot.title ?? row.goal ?? '').trim() : '',
      small: rows() < 18,
      tokenStats: ui.tokenStats,
      target: quiet ? undefined : footerTarget(),
      pull: ui.data.pr,
      decision: waiting.length ? { sender: decisions.next()?.from } : undefined,
      attention: row.attention && ui.locked() && !decisions.choice() ? row.attention : undefined,
      state: mode() || (quiet ? '' : talk.inlineStatus),
      shell: talk.shell.running ? 'running' : talk.editor.shellMode ? 'editing' : undefined,
      hint: ui.blank || talk.field.getText() ? (canQueue(talk) ? 'queue' : '') : 'keys',
      jobs: talk.showingLoader ? 0 : backgroundCount(),
    }).map((line) => '  ' + line)
  }
  // What a message to this worker will do, by the same rule that delivers it.
  function inboxNote(row: Fields) {
    const worker = ui.snapshot.tasks.find((t) => t.id === row.task)
    return worker && startsOnMessage(worker)
      ? 'Ready · a message starts it'
      : row.state === 'running'
        ? 'Working · messages wait for its next checkpoint'
        : ['failed', 'timed_out', 'interrupted', 'no_output'].includes(row.state)
          ? 'Stopped · messages wait for a resume'
          : ''
  }
  function mode() {
    const row = ui.row
    return !ui.dir
      ? ui.blank && ui.opening === ui.navigation
        ? 'Sending…'
        : ''
      : ui.changed()
        ? 'Target changed · Esc to reopen'
        : panes.has(ui.chat)
          ? 'Interactive · Ctrl+X J terminal'
          : panes.workerAddress(row)
            ? 'Interactive · Ctrl+X J reconnect'
            : row.interactive
              ? 'Interactive in another terminal'
              : ui.needsLogin()
                ? '/login ' + row.tool + ' to sign in' + (row.resumable ? ' · Ctrl+X A then r to resume' : '')
                : readOnly(row)
                  ? (row.task === 'leader' && leaderBlockReason(row)) || 'Read only'
                  : row.type
                    ? inboxNote(row)
                    : row.task !== 'leader'
                      ? ''
                      : row.state === 'stale'
                        ? 'Interrupted · Enter message to continue'
                        : row.state === 'blocked'
                          ? 'Paused · Enter message to continue'
                          : ''
  }
  function sidebarRows(): Fields[] {
    // The empty leader's onboarding hint is not an assignment.
    const participants = !ui.blank ? [...ui.data.tasks] : [{ ...ui.data.tasks[0], goal: undefined }]
    const leader = participants[0]
    if (leader?.task === 'leader' && leader.state === 'idle' && run.liveFor(leader)?.streaming)
      participants[0] = { ...leader, state: 'running' }
    return [...participants, ...panes.rows(side.focused)]
  }
  const sidebarIndex = (rows: Fields[]) =>
    panes.active.startsWith('@') ? rows.findIndex((t) => t.task === panes.active) : ui.index
  function canInterrupt(): boolean {
    if (ui.row.task !== 'leader' || !run.leaderBusy() || ui.changed() || ui.reading || ui.shortcutsOpen || ui.chord)
      return false
    const talk = chats.current()
    return !quietFooter(talk) && !talk.editor.shellMode
  }
  return { footer, footerTarget, quietFooter, terminalHint, canQueue, canInterrupt, sidebarRows, sidebarIndex }
}
