import { views } from '../runtime.ts'
import type { conversationScreen } from './conversations.ts'
import type { Input } from '@earendil-works/pi-tui'
import type { TokenUsage } from '../../agents/usage.ts'
import type { Fields, Run, Route } from '../../types.ts'
import type { View } from '../board.ts'
import type { Block, Choice, Conversation } from '../chat.ts'
import { channel } from '../thread.ts'
import type { Runtime } from './host.ts'

/** The blank chat, shaped as a Run with an unstarted leader. */
export const emptyView = (agent?: Route): View => ({
  run: 'new',
  head: '        ',
  pr: undefined,
  slots: 0,
  audit: 'reserved',
  progress: {
    nextAction: 'ready',
    running: [],
    stopped: [],
    exhausted: [],
    login: [],
    ready: [],
    blocked: [],
    input: [],
    inspect: [],
    integrate: [],
    unacked: 0,
  },
  tasks: [
    {
      task: 'leader',
      vendor: '• ' + (agent?.vendor ?? '—'),
      tool: agent?.tool ?? '/agents',
      model: agent?.model ? '~' + agent.model : '?',
      effort: agent?.effort ? '~' + agent.effort : '?',
      state: 'ready',
      tokens: '?',
      goal: 'Enter a message to start a conversation',
    },
  ],
})
export const emptyRun = (agent?: Route) =>
  ({
    name: 'new',
    mail: [],
    tasks: [],
    audits: [],
    leader: { id: 'leader', agent, attempts: [], state: 'ready' },
  }) as unknown as Run

/** A one-line question under the roster. */
export interface Prompt {
  field: Input
  to?: string
  gate?: string
  options?: string[]
}
interface Start {
  repo: string
  cmd: string
  dir: string
  options: Fields
  catalog: Partial<Pick<Catalog, 'workMode' | 'permissions' | 'hasConversations'>> &
    Pick<Catalog, 'names' | 'prior' | 'access'>
  draftAgent?: Route
  saved?: { state: Run; next: View }
}
type Catalog = Awaited<ReturnType<Runtime['catalog']>>

export const attention = (row: Fields): string | undefined => row.attention

/** What the dashboard shows and where its keyboard is. Anything only one part of it needs stays in that part. */
export class DashboardState {
  readonly repo: string
  readonly cmd: string

  // Only a Run has a directory. A saved Conversation has a thread instead.
  dir: string
  options: Fields
  catalog: Start['catalog']
  draftAgent: Route | undefined
  snapshot: Run
  data: View
  unread = new Map<string, string>()
  absent: Block | undefined

  // The selected participant and the conversation open for it. No conversation means the roster.
  index = 0
  thread?: ReturnType<typeof conversationScreen>
  get blank() {
    return !this.dir && !this.thread
  }
  choosePermissions = false
  managedDraft = false
  get startsConversation() {
    return this.blank && !this.managedDraft && !this.options.members && !this.options.publish
  }
  chat = ''
  conversations = new Map<string, Conversation>()
  activeChat: Conversation | undefined
  renderedRow: Fields | undefined
  tokenStats: TokenUsage | undefined

  // What stands over the conversation or takes its keys.
  menu: Choice | undefined
  input: Prompt | undefined
  confirm = ''
  chord = false
  shortcutsOpen = false
  reading = false

  notice = ''
  // Announce a commit with its refreshed view. The previous frame can still show the old gate or PR.
  noticeOnRefresh = ''

  /** Counts the Runs shown. Slow work compares it to tell whether the person has moved to another one. */
  navigation = 0
  /** Counts key presses, for work that any later key makes unwanted. */
  inputSequence = 0
  /** The navigation a first message was sent from, until its thread opens. */
  opening: number | undefined
  /** A native CLI has the terminal. */
  attaching = false

  constructor({ repo, cmd, dir, options, catalog, draftAgent, saved }: Start) {
    this.repo = repo
    this.cmd = cmd
    this.dir = dir
    this.options = options
    this.catalog = catalog
    this.draftAgent = draftAgent
    this.snapshot = saved?.state ?? emptyRun(draftAgent)
    this.data = saved?.next ?? emptyView(draftAgent)
  }

  get row() {
    return this.data.tasks[this.index]
  }
  /** The open conversation belongs to an assignment its participant no longer has. */
  changed() {
    return this.chat !== channel(this.row)
  }
  needsLogin() {
    return !!this.dir && this.row.failure === 'login_required'
  }
  /** The open conversation cannot take a message. */
  locked() {
    return this.changed() || (!!this.dir && views.chatReadOnly(this.row) && !this.needsLogin())
  }
  currentWorker() {
    if (!this.dir || this.changed()) return
    return this.snapshot.tasks.find((t) => t.id === this.row.task)
  }
  participant(task: string): Route | undefined {
    if (task === 'leader') return this.snapshot.leader?.agent
    if (task === 'review') return this.snapshot.reviewer
    return this.snapshot.tasks.find((t) => t.id === task)?.agent
  }
}
