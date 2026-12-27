/** Every chat command, declared once. Completion, /help and the dashboard's handlers all read this table,
 *  so a command cannot be offered without being handled or handled without being listed. */
import { channels } from '../orchestration/channels.ts'

interface Spec {
  description: string
  /** Shown after the name. A command without one takes no argument. */
  argumentHint?: string
  /** Other names that run the same command. Completion and /help show the first name only. */
  aliases?: readonly string[]
  /** Kept out of prompt history. */
  unrecalled?: true
}
const specs = {
  agents: { description: 'Switch agent or open a new chat' },
  new: { description: 'Start a new objective', argumentHint: '[goal]', aliases: ['clear'] },
  attach: { description: 'Reconnect, observe or resume a session' },
  sidebar: { description: 'Pin or unpin the team sidebar' },
  team: { description: 'Tasks, logs, diffs and decisions' },
  diff: { description: 'View changes in this worker’s worktree' },
  decide: { description: 'Answer a decision you set aside' },
  resume: { description: 'Open another run in this repository' },
  notify: {
    description: 'Show or choose how Fleet notifies you',
    argumentHint: '[--channel=' + Object.keys(channels).join('|') + ' | events LIST | test]',
  },
  help: { description: 'Show commands' },
  rename: { description: 'Rename this thread', argumentHint: '[name]', unrecalled: true },
  login: { description: 'Sign in using the native CLI', argumentHint: '[agent]', unrecalled: true },
  logout: { description: 'Sign out using the native CLI', argumentHint: '[agent]', unrecalled: true },
  model: { description: 'Choose a leader, model and reasoning effort for a new chat' },
  usage: { description: 'Reported tokens by participant in this run' },
  doctor: { description: 'Check local tools, sign-in and workspace access' },
  ps: { description: 'View a background terminal or local command' },
  stop: { description: 'Choose a terminal or local command to stop' },
  quit: { description: 'Leave the dashboard', aliases: ['exit', 'q'] },
  fork: { description: 'Branch a conversation in a separate worktree at HEAD', argumentHint: '[task]' },
} satisfies Record<string, Spec>

export type CommandName = keyof typeof specs
/** What a host of the chat must be able to do: one action per command, no more and no fewer. */
export type CommandHandlers = Record<CommandName, (arg: string) => void>

export const slashCommands = Object.entries<Spec>(specs).map(([name, spec]) => ({ name: name as CommandName, ...spec }))
const named = new Map<string, (typeof slashCommands)[number]>(
  slashCommands.flatMap((c) => [c.name, ...(c.aliases ?? [])].map((name) => [name, c] as const)),
)

/** The command a line names, if it names one. Any other line is a message. */
export function parseCommand(text: string) {
  const slash = text.match(/^\/([a-z]+)(?:\s+([\s\S]*))?$/i)
  const command = slash && named.get(slash[1].toLowerCase())
  return command ? { command, arg: (slash[2] ?? '').trim() } : undefined
}
/** Run a line that is a command. False means it is not one and belongs to whoever it was typed to. */
export function runCommand(text: string, handlers: CommandHandlers): boolean {
  const parsed = parseCommand(text)
  if (!parsed) return false
  const { command, arg } = parsed
  if (arg && !command.argumentHint) throw Error('Use /' + command.name + ' without arguments')
  handlers[command.name](arg)
  return true
}
export const commandHelp = () =>
  slashCommands.map((c) => ('/' + c.name).padEnd(12) + c.description + (c.argumentHint ? ' · ' + c.argumentHint : ''))
