import type { monitorRun } from '../../orchestration/run-monitor.ts'
import type { conversationClient } from '../../runtime/rpc/conversation.ts'
import type { teamBoard } from '../board.ts'
import type { Choice } from '../chat.ts'
import type { terminalPanes } from '../panes.ts'

export type Board = ReturnType<typeof teamBoard>
export type Monitor = ReturnType<typeof monitorRun>
export type Panes = ReturnType<typeof terminalPanes>
export type Runtime = ReturnType<typeof conversationClient>

/** What the parts of the dashboard may ask of the whole. Each part picks only what it uses. */
export interface Host {
  draw(): void
  /** Draw now and read the Run again. */
  refresh(): void
  /** Report a failure in the footer instead of losing the dashboard. */
  guard<T extends unknown[]>(run: (...args: T) => void): (...args: T) => void
  /** Put a list in the editor's place. */
  show(choice: Choice): void
  rows(): number
  chatWidth(): number
}
