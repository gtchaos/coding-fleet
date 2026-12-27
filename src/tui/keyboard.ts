/** The team view's keys, declared once. Its key handler and its help page both read this table,
 *  so a key cannot act without being listed. */
interface Row {
  label: string
  help: string
  /** The label lowercased is the key Pi reports. Movement belongs to the list or page. */
  action?: string
  alias?: string
  /** Only where the view can act on a Run, not where it only watches one. */
  interactive?: true
}
// Command Center uses the roster's actions, with Enter reserved for opening a conversation.
const inspect = [
  { label: 'l', help: 'Logs', action: 'logs' },
  { label: 'd', help: 'Diff', action: 'diff' },
  { label: 'i', help: 'Inbox · • new direct message', action: 'inbox' },
] as const
const manage = [
  { label: 'g', help: 'Decide · type the option or its number', action: 'decide', interactive: true },
  { label: 'a', help: 'Reconnect, observe or resume', action: 'attach', interactive: true },
  { label: 'r', help: 'Resume with confirmation', action: 'resume', interactive: true },
  { label: 's', help: 'Stop with confirmation', action: 'stop', interactive: true },
  { label: 'p', help: 'Open PR', action: 'openPr', interactive: true },
  { label: 'u', help: 'Refresh PR', action: 'refreshPr', interactive: true },
] as const
export const centerKeys = [
  { label: 't', help: 'Results and session', action: 'details' },
  ...inspect,
  ...manage,
  { label: 'b', help: 'Pin or unpin Command Center', action: 'pin' },
] as const

const rows = [
  { label: 'Space', help: 'Fold / expand managed team', action: 'fold' },
  { label: '↑↓ or j k', help: 'Select a task or scroll' },
  { label: 'PgUp PgDn', help: 'Move a page · Home / End jump' },
  { label: 'Enter', help: 'Results and session', action: 'details' },
  ...inspect,
  { label: '!', help: 'Next task needing you', action: 'next' },
  { label: '?', help: 'This page', action: 'help' },
  { label: 'Esc', help: 'Back' },
  { label: 'q', help: 'Quit · agents keep working', action: 'quit', alias: 'ctrl+d' },
  ...manage,
  { label: 'm', help: 'Chat with the selected participant', action: 'chat', interactive: true },
] as const satisfies readonly Row[]

type Keys<R> = R extends { action: infer A } ? A : never
export type TeamAction = Keys<(typeof rows)[number]>
/** What a host of the team view must be able to do: one action per key in the table. */
export type TeamActions = Record<TeamAction, () => void>

const visible = (interactive: boolean) => (rows as readonly Row[]).filter((row) => interactive || !row.interactive)
/** What a key does in the team view, if anything. */
export function teamAction(key: string, char: string, interactive: boolean): TeamAction | undefined {
  for (const { label, action, alias } of visible(interactive)) {
    const pressed = label.toLowerCase()
    if (action && (pressed === key || pressed === char || alias === key)) return action as TeamAction
  }
}
export const teamHelp = (interactive: boolean) => visible(interactive).map((row) => row.label.padEnd(12) + row.help)
