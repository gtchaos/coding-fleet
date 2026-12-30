import { channel } from '../thread.ts'
import type { Conversation } from '../chat.ts'
import { clean } from '../format.ts'
import type { DashboardState } from './state.ts'
import type { Host } from './host.ts'

interface Deps extends Pick<Host, 'show'> {
  create: () => Conversation
}

/** One conversation per participant, each with its own draft, prompt history and shell. */
export function chatThreads(ui: DashboardState, { create, show }: Deps) {
  function runningShells() {
    return ui.data.tasks.flatMap((row) => {
      const key = channel(row),
        talk = ui.conversations.get(key)
      return talk?.shell.running ? [{ key, talk, task: row.task }] : []
    })
  }
  // Merge only for local recall. No shell output or command goes into the mailbox.
  function prompts(talk: Conversation) {
    const to = ui.row?.task
    const messages = (ui.snapshot.mail ?? []).filter(
      (m) => m.from === 'user' && m.to === to && ['objective', 'message'].includes(m.kind),
    )
    const prompts =
      ui.thread?.items
        .filter((item) => item.from === 'user')
        .map((item) => ({ at: item.createdAt, body: item.body ?? '' })) ?? messages
    return [...prompts, ...talk.shell.history]
      .sort((a, b) => String(a.at).localeCompare(String(b.at)))
      .map((m) => m.body)
  }
  function searchPrompts(talk: Conversation) {
    const shell = talk.editor.shellMode
    const history = shell ? talk.shell.history.map((e) => e.body) : prompts(talk)
    const items = [...new Set(history.reverse())].map((value) => ({ value, label: clean(value) }))
    if (!items.length) {
      ui.notice = shell ? 'No local commands yet' : 'No prompts yet in this chat'
      return
    }
    show({
      id: 'history',
      title: shell ? 'Shell history' : 'Prompt history',
      search: shell ? 'Search commands' : 'Search prompts',
      items,
      hint: 'Ctrl+R next · ↑↓ select · Enter edit · Esc cancel',
      pick: (value) => {
        if (talk === current() && !ui.locked()) talk.editor.setText(value)
      },
    })
  }
  function current() {
    let found = ui.conversations.get(ui.chat)
    if (!found) {
      ui.conversations.set(ui.chat, (found = create()))
      for (const prompt of prompts(found)) found.editor.addToHistory(prompt)
    }
    return found
  }
  function requireNoDrafts() {
    if ([...ui.conversations.values()].some((c) => c.editor.getText()))
      throw Error('Send or clear drafts before starting a new chat')
  }
  return { current, runningShells, searchPrompts, requireNoDrafts }
}
