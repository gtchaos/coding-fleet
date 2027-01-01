/** Every chat command, declared once. Completion, /help and the dashboard's handlers all read this table,
 *  so a command cannot be offered without being handled or handled without being listed. */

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
  mode: { description: 'Choose who edits in new chats', argumentHint: '[self | workers]' },
  automation: {
    description: 'Automate a reply or start work in a new Run',
    argumentHint: '[--publish draft|ready|merge] [instruction]',
    unrecalled: true,
  },
  schedule: {
    description: 'Schedule a saved Workers rule',
    argumentHint: 'minutes [check JSON]',
    unrecalled: true,
  },
  work: { description: 'Start work or show linked Runs', argumentHint: '[goal]', unrecalled: true },
  follow: { description: 'Choose a linked leader for a follow-up', argumentHint: 'message', unrecalled: true },
  answer: { description: 'Choose a leader question to answer', argumentHint: 'message', unrecalled: true },
  fix: { description: 'Request repair of a linked PR' },
  project: { description: 'Choose repositories for a task or show its worktrees', argumentHint: '[web,api | -]' },
  diff: { description: 'View changes in a worker or project worktree', argumentHint: '[repository]' },
  decide: { description: 'Answer a decision you set aside' },
  resume: { description: 'Open a conversation or Run' },
  notify: {
    description: 'Show or choose how Fleet notifies you',
    argumentHint: '[test NAME | enable NAME | disable NAME | events LIST | off]',
    unrecalled: true,
  },
  help: { description: 'Show commands' },
  rename: { description: 'Rename this thread', argumentHint: '[name]', unrecalled: true },
  login: {
    description: 'Check sign-in status or sign in with the native CLI',
    argumentHint: '[agent]',
    unrecalled: true,
  },
  model: { description: 'Set the selected agent’s model and reasoning effort' },
  permissions: { description: 'Choose permissions again on the next new chat' },
  storage: {
    description: 'Manage backups, archived chats and disk space',
    argumentHint: '[backup | archive NAME | unarchive NAME | imported | clean | compact]',
    unrecalled: true,
  },
  usage: { description: 'Agent limits, project and global token history' },
  workspace: { description: 'Switch workspaces or browse sessions by tool' },
  activity: { description: 'Find pending decisions and recent work' },
  doctor: { description: 'Check local tools, sign-in and workspace access' },
  ps: { description: 'View or stop a background terminal or local command' },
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
const commandWidth = Math.max(...slashCommands.map((c) => c.name.length)) + 2

export const commandHelp = () =>
  slashCommands.map(
    (c) => ('/' + c.name).padEnd(commandWidth) + c.description + (c.argumentHint ? ' · ' + c.argumentHint : ''),
  )
