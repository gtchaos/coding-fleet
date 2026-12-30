import type { Choice } from '../chat.ts'
import type { DashboardState } from './state.ts'
import type { Host } from './host.ts'

// Decisions this thread can settle: its own, and in the leader's thread everyone's, the leader's first.
// Without an editor there is nothing else to do in the thread, so a decision cannot be set aside there.
export interface Decision {
  id: string
  from: string
  question: string
  options: string[]
}
interface Deps extends Pick<Host, 'guard'> {
  answer: (decision: Decision, text: string) => void
}

/** Decisions waiting for a person, and the one that has the prompt. */
export function decisionPrompts(ui: DashboardState, { guard, answer }: Deps) {
  const later = new Set<string>()
  function list(): Decision[] {
    const row = ui.row
    if (ui.thread) {
      const decision = ui.thread.decision()
      return decision ? [decision] : []
    }
    if (!ui.dir || ui.changed()) return []
    return ui.data.tasks
      .filter((t) => t.gate && (t === row || row.task === 'leader'))
      .flatMap((t) => {
        const m = (ui.snapshot.mail ?? []).find((m) => m.id === t.gate)
        return m ? [{ id: m.id, from: t.task, question: m.body, options: m.options ?? [] }] : []
      })
  }
  // What a person is typing never changes its destination. A decision takes the keyboard from an empty message box
  // only, and once on screen it stays there until it is settled or set aside.
  function current() {
    const waiting = list().filter((d) => ui.locked() || !later.has(d.id)),
      talk = ui.conversations.get(ui.chat)
    return (
      waiting.find((d) => d.id === talk?.asked?.id) ?? (!ui.locked() && talk?.editor.getText() ? undefined : waiting[0])
    )
  }
  function setAside() {
    for (const d of list()) later.add(d.id)
  }
  // What stands in the editor's place: a list the person asked for, otherwise a decision that is waiting.
  function choice(): Choice | undefined {
    const open = current()
    return (
      ui.menu ??
      (open && {
        id: open.id,
        title: open.from + ' needs your decision',
        detail: open.question,
        items: open.options.map((option) => ({ value: option, label: option })),
        hint: open.options.length
          ? '↑↓ choose · Enter confirm · Esc later'
          : 'Type your answer · Enter sends it · Esc later',
        pick: guard((text: string) => answer(open, text)),
      })
    )
  }
  return {
    list,
    current,
    choice,
    setAside,
    /** Offer every decision again, including those set aside. */
    reopen: () => later.clear(),
    /** The next decision that has not been set aside. */
    next: () => list().find((d) => !later.has(d.id)),
  }
}
