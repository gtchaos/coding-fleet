import { channel } from '../thread.ts'
import { clean } from '../format.ts'
import type { Fields } from '../../types.ts'
import type { Sidebar } from '../sidebar.ts'
import type { DashboardState } from './state.ts'
import type { Host, Panes } from './host.ts'

interface Deps extends Pick<Host, 'refresh'> {
  side: Sidebar
  panes: Panes
}

/** Which conversation is open, and which one Command Center is only previewing. */
export function navigation(ui: DashboardState, { side, panes, refresh }: Deps) {
  function openChat(next: number) {
    panes.blur()
    browsedFrom = undefined
    side.blur()
    ui.index = next
    ui.chat = channel(ui.row)
  }
  function selectAgent(next: number) {
    openChat(next)
    const row = ui.data.tasks[next]
    // A running protocol turn is observable but has no interactive PTY to join.
    if (panes.autoOpen(row)) {
      try {
        panes.enter()
      } catch (e) {
        ui.notice = clean(e)
      }
    }
  }
  // Browsing Command Center previews the highlighted conversation without opening it. Its unread mark stays, and
  // leaving without Enter returns to the thread that was open. A native pane keeps the screen while it is the open view.
  let browsedFrom: { task: string; chat: string } | undefined
  let sidebarPinned: boolean | undefined
  function focusSidebar(row: Fields, pending = false) {
    void panes.discover().catch((e) => {
      ui.notice = clean(e)
      refresh()
    })
    if (!side.focused && ui.chat) browsedFrom = { task: ui.row.task, chat: ui.chat }
    side.focus(row, pending)
    preview()
  }
  function preview() {
    if (!browsedFrom) return
    const origin = browsedFrom.task,
      at = ui.data.tasks.findIndex((t) => t.task === side.selected)
    ui.index = Math.max(0, at < 0 ? ui.data.tasks.findIndex((t) => t.task === origin) : at)
    ui.chat = at < 0 || side.selected === origin ? browsedFrom.chat : channel(ui.row)
  }
  /** Give the keyboard back. Unless a conversation was opened from the list, the one that was open returns. */
  function leaveSidebar() {
    if (browsedFrom) {
      ui.index = Math.max(
        0,
        ui.data.tasks.findIndex((t) => t.task === browsedFrom!.task),
      )
      ui.chat = browsedFrom.chat
      browsedFrom = undefined
    }
    side.blur()
  }
  const showSidebar = () =>
    sidebarPinned ?? (panes.local().length > 0 || ui.data.tasks.filter((t) => t.task !== 'review').length > 1)
  function togglePin() {
    leaveSidebar()
    sidebarPinned = !showSidebar()
  }
  /** Open a conversation from the list, so leaving the list does not return to the earlier one. */
  function chooseAgent(next: number) {
    browsedFrom = undefined
    selectAgent(next)
  }
  function reset() {
    browsedFrom = undefined
    side.reset()
  }
  function leaveChat() {
    panes.blur()
    if (!ui.dir) throw Error('No team yet. Send a message to start.')
    ui.chat = ''
    refresh()
  }
  return {
    openChat,
    selectAgent,
    chooseAgent,
    leaveChat,
    focusSidebar,
    leaveSidebar,
    preview,
    showSidebar,
    togglePin,
    reset,
  }
}
