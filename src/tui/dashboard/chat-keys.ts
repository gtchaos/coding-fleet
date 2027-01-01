import { parseKey } from '@earendil-works/pi-tui'
import { clean } from '../format.ts'
import type { Sidebar } from '../sidebar.ts'
import type { chatThreads } from './chats.ts'
import type { decisionPrompts } from './decisions.ts'
import type { navigation } from './navigation.ts'
import type { runSession } from './run.ts'
import type { statusLine } from './status.ts'
import type { teamKeys } from './team-keys.ts'
import type { DashboardState } from './state.ts'
import type { Board, Host, Panes } from './host.ts'

interface Deps extends Pick<Host, 'draw' | 'refresh' | 'guard' | 'chatWidth'> {
  side: Sidebar
  panes: Panes
  board: Board
  nav: ReturnType<typeof navigation>
  run: ReturnType<typeof runSession>
  chats: ReturnType<typeof chatThreads>
  decisions: ReturnType<typeof decisionPrompts>
  status: ReturnType<typeof statusLine>
  team: ReturnType<typeof teamKeys>
  workspace: () => void
}

/** Every key press, before the focused component sees it. */
export function chatKeys(
  ui: DashboardState,
  { side, panes, board, nav, run, chats, decisions, status, team, workspace, draw, refresh, guard, chatWidth }: Deps,
) {
  // Keys that mean the same whatever part of a chat has the focus. Everything else belongs to the editor.
  function chatKey(raw: string): boolean {
    const talk = chats.current(),
      { scroll } = talk,
      k = parseKey(raw)
    if (ui.reading) {
      if (k === 'escape' || k === 'ctrl+t' || k === 'ctrl+c') ui.reading = false
      else if (k === 'up' || k === 'down') scroll.scrollBy(k === 'up' ? -1 : 1)
      return true
    }
    if (ui.shortcutsOpen) {
      ui.shortcutsOpen = false
      if (raw === '?' || k === 'escape') return true
    } else if (raw === '?' && !talk.asked && !talk.field.getText()) {
      ui.shortcutsOpen = true
      return true
    }
    if (k === 'f2') {
      const target = status.quietFooter(talk) ? undefined : status.footerTarget()
      if (target) nav.focusSidebar(target.row, target.pending)
      return true
    }
    if (k === 'ctrl+o' || k === 'f4') {
      const row = ui.row
      const owner = row.task === 'leader' ? ui.snapshot.leader : ui.snapshot.tasks.find((t) => t.id === row.task)
      talk.toggleSteps(
        chatWidth(),
        run.working(row) ? (ui.thread?.stream?.turnId ?? owner?.attempts.at(-1)?.id) : undefined,
      )
      ui.renderedRow = undefined
      return true
    }
    if (k === 'ctrl+v' && !talk.asked && !ui.locked() && !talk.editor.shellMode) {
      void talk.editor
        .paste()
        .catch((error) => {
          if (ui.activeChat === talk) ui.notice = clean(error)
        })
        .finally(() => draw())
      return true
    }
    if (k === 'ctrl+r') {
      if (ui.menu?.id === 'history') talk.choices?.handleInput('\x1b[B')
      else if (!talk.asked && !ui.locked()) chats.searchPrompts(talk)
      return true
    }
    if (!talk.asked && talk.editor.shellMode) {
      if (k === 'tab') return true
      if (k === 'escape') {
        talk.editor.setText('')
        return true
      }
    }
    if (k === 'ctrl+t' && !talk.asked) {
      ui.reading = true
      return true
    }
    if (!talk.choices && talk.field.isShowingAutocomplete()) return false
    if (k === 'left' && !talk.input && !talk.asked && !talk.field.getText()) {
      nav.focusSidebar(ui.row)
      return true
    }
    if (talk.withdrawn && (k === 'enter' || k === 'escape')) {
      talk.dismiss()
      return true
    }
    // Explicit menus can use one-key shortcuts. A decision can arrive while typing.
    const open = decisions.choice()
    if (open && k === 'escape' && (ui.menu || !ui.locked())) {
      if (ui.menu) ui.menu = undefined
      else {
        talk.setAside()
        decisions.setAside()
      }
      return true
    }
    if (open && talk.choices) {
      if (k === 's' && open.stop && talk.selectedValue !== undefined) {
        open.stop(talk.selectedValue)
        return true
      }
      if (k === 'tab' || k === 'shift+tab') {
        open.cycle?.(k === 'tab' ? 1 : -1)
        return true
      }
      const picked =
        open.id !== 'history' && !talk.filtering && /^[1-9]$/.test(raw) ? open.items[Number(raw) - 1] : undefined
      if (picked) {
        // A number can highlight a decision or confirmation. Only Enter commits it.
        if (!ui.menu || open.requireEnter) talk.highlight(Number(raw) - 1)
        else open.pick(picked.value)
        return true
      }
      if (k !== 'escape') return false
    }
    // Escape stops or steps back, and never opens another screen: it interrupts the leader's turn, reopens a thread
    // whose participant changed, and returns from a worker to the leader.
    if (k === 'escape') {
      const row = ui.row,
        leader = ui.data.tasks[0]?.task === 'leader'
      if (ui.changed()) nav.openChat(ui.index)
      else if (row.task === 'leader') {
        if (status.canInterrupt()) run.stop(row, 'chat')
      } else if (leader) nav.openChat(0)
      else nav.leaveChat()
      return true
    }
    if (k === 'ctrl+d' && !talk.field.getText()) {
      run.quit()
      return true
    }
    if (k === 'tab' && status.canQueue(talk)) {
      talk.editor.handleInput('\r')
      return true
    }
    if ((k === 'alt+left' || k === 'alt+right') && !talk.asked && !talk.field.getText()) {
      if (ui.data.tasks.length < 2) return true
      board.expand()
      nav.selectAgent((ui.index + (k === 'alt+right' ? 1 : -1) + ui.data.tasks.length) % ui.data.tasks.length)
      return true
    }
    // Up and Down belong to the editor: they move through a draft and recall what was sent before.
    // With no editor on screen they scroll the thread, as PgUp and PgDn always do.
    if ((k === 'up' || k === 'down') && ui.locked() && !talk.input) {
      scroll.scrollBy(k === 'up' ? -1 : 1)
      return true
    }
    return false
  }
  // Ctrl+C backs out one step at a time: the draft, then the leader's turn, then the dashboard on a second press.
  let leaving = false
  function cancel(again: boolean) {
    const field = ui.chat ? chats.current().field : undefined
    const talk = ui.conversations.get(ui.chat)
    if (talk?.shell.running && !talk.asked) talk.shell.stop()
    else if (field?.getText()) field.setText('')
    else if (ui.chat && ui.row.task === 'leader' && !ui.changed() && run.leaderBusy()) run.stop(ui.row, 'chat')
    else if (again) run.quit()
    else {
      leaving = true
      ui.notice = 'Press Ctrl+C again to quit · agents keep working'
    }
  }
  /** Ctrl+X, then a letter. False leaves the key to the editor. */
  function chordKey(raw: string, key?: string): boolean {
    const next = raw.replace(/^\x18/, '').toLowerCase()
    if (!ui.chord && key === 'ctrl+x') {
      ui.chord = true
      return true
    }
    ui.chord = false
    if (next === 'w' && !side.focused && !panes.active && !ui.menu) {
      workspace()
    } else if (next === 'a') {
      if (side.focused) nav.leaveSidebar()
      else {
        ui.shortcutsOpen = false
        ui.menu = undefined
        const rows = status.sidebarRows()
        nav.focusSidebar(rows[status.sidebarIndex(rows)])
      }
    } else if (next === 'f') {
      nav.leaveSidebar()
      ui.menu = undefined
      if (ui.data.tasks[0].task === 'leader') nav.openChat(0)
      else if (panes.active.startsWith('@')) panes.blur()
      else nav.leaveChat()
    } else if (next === 'j' && !side.focused && !ui.menu) {
      if (panes.active) panes.blur()
      else guard(panes.enter)()
    } else if (key !== 'escape') {
      const active = panes.current
      if (!active) return false
      active.input('\x18' + raw)
    }
    return true
  }
  function sidebarKey(raw: string, key?: string) {
    if (team.centerKey(key ?? '', raw)) return
    if (key === 'ctrl+c') return nav.leaveSidebar()
    const rows = status.sidebarRows()
    side.key(key ?? '', rows, (next) => {
      if (next < ui.data.tasks.length) nav.chooseAgent(next)
      else {
        const key = rows[next].task
        nav.leaveSidebar()
        panes.enter(key.slice(1), panes.address(key))
      }
    })
    if (side.focused) nav.preview()
    else nav.leaveSidebar()
    // Text has nowhere to go while the list has the keyboard. Say how to reach the conversation.
    if (side.focused && !/[\x00-\x1f\x7f]/.test(raw)) {
      const row = rows.find((t) => t.task === side.selected)
      if (row) ui.notice = 'Press Enter to open ' + (row.task.startsWith('@') ? '' : '@') + row.task + ', then type'
    }
  }
  /** Offer a key to whatever has the keyboard. False leaves it to the focused component. */
  function handle(raw: string): boolean {
    if (ui.attaching) return true
    ui.inputSequence++
    const again = leaving
    leaving = false
    ui.notice = ''
    const key = parseKey(raw)
    // A detail page owns input until it returns to the same highlight. Pi handles scrolling and text.
    if (side.focused && board.reading) {
      if (key !== 'escape' && key !== 'ctrl+c' && (ui.input || raw !== '?')) return false
      ui.input = undefined
      ui.confirm = ''
      board.close()
      refresh()
      return true
    }
    if (ui.chat && !ui.reading && (ui.chord || key === 'ctrl+x' || /^\x18[ajfw]$/i.test(raw))) {
      const taken = chordKey(raw, key)
      draw()
      return taken
    }
    if (ui.chat && side.focused) {
      guard(() => sidebarKey(raw, key))()
      return true
    }
    const screen = panes.current
    if (screen) {
      screen.input(raw)
      return true
    }
    if (!ui.reading && key === 'ctrl+c') {
      if (ui.chat && ui.menu) {
        ui.menu = undefined
        draw()
        return true
      }
      guard(() => cancel(again))()
      return true
    }
    if (!ui.chat) return false
    let taken = true
    guard(() => {
      taken = chatKey(raw)
    })()
    return taken
  }
  return { handle }
}
