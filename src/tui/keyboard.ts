/** The team view's keys, declared once. Its key handler and its help page both read this table,
 *  so a key cannot act without being listed. */
interface Row {
  label: string
  help: string
  /** The key pressed, as Pi names it or as the character it types, and what it does.
   *  A row without keys describes movement, which the list and its pages handle themselves. */
  keys?: Record<string, string>
  /** Only where the view can act on a Run, not where it only watches one. */
  interactive?: true
}
const rows = [
  { label: 'Space', help: 'Fold / expand managed team', keys: { space: 'fold' } },
  { label: '↑↓ or j k', help: 'Select a task or scroll' },
  { label: 'PgUp PgDn', help: 'Move a page · Home / End jump' },
  { label: 'Enter', help: 'Results and session', keys: { enter: 'details' } },
  { label: 'l / d', help: 'Logs / diff', keys: { l: 'logs', d: 'diff' } },
  { label: 'i', help: 'Inbox · • new direct message', keys: { i: 'inbox' } },
  { label: '!', help: 'Next task needing you', keys: { '!': 'next' } },
  { label: '?', help: 'This page', keys: { '?': 'help' } },
  { label: 'Esc', help: 'Back' },
  { label: 'q', help: 'Quit · agents keep working', keys: { q: 'quit', 'ctrl+d': 'quit' } },
  { label: 'g', help: 'Decide · type the option or its number', keys: { g: 'decide' }, interactive: true },
  { label: 'a', help: 'Reconnect, observe or resume', keys: { a: 'attach' }, interactive: true },
  { label: 'r / s', help: 'Resume / stop with confirmation', keys: { r: 'resume', s: 'stop' }, interactive: true },
  { label: 'p / u', help: 'Open / refresh PR', keys: { p: 'openPr', u: 'refreshPr' }, interactive: true },
  { label: 'm', help: 'Chat with the selected participant', keys: { m: 'chat' }, interactive: true },
] as const satisfies readonly Row[]

type Keys<R> = R extends { keys: infer K } ? K[keyof K] : never
export type TeamAction = Keys<(typeof rows)[number]>
/** What a host of the team view must be able to do: one action per key in the table. */
export type TeamActions = Record<TeamAction, () => void>

const visible = (interactive: boolean) => (rows as readonly Row[]).filter((row) => interactive || !row.interactive)
/** What a key does in the team view, if anything. */
export function teamAction(key: string, char: string, interactive: boolean): TeamAction | undefined {
  for (const { keys } of visible(interactive))
    for (const pressed of [key, char]) if (keys && Object.hasOwn(keys, pressed)) return keys[pressed] as TeamAction
}
export const teamHelp = (interactive: boolean) => visible(interactive).map((row) => row.label.padEnd(12) + row.help)
