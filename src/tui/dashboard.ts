import { startsOnMessage } from '../orchestration/dispatch.ts'
import { UncertainDelivery } from '../runtime/rpc/client.ts'
import { conversationClient } from '../runtime/rpc/conversation.ts'
import type { DraftImage } from '../store/images.ts'
import type { AuthState, Fields, Fleet, Route, Tool } from '../types.ts'
import {
  getKeybindings,
  Input,
  ProcessTerminal,
  TuiAltScreen,
  decodePrintableKey,
  isKeyRelease,
  parseKey,
  truncateToWidth,
  type Component,
  type TerminalColors,
} from '@earendil-works/pi-tui'
import { conversation, panel, type Block, type Choice, type Conversation } from './chat.ts'
import { adopt } from './theme.ts'
import { clean, prLink } from './format.ts'
import { capabilities, vendorList } from '../agents/agents.ts'
import { accountStatus, authenticate } from '../agents/auth.ts'
import { authPicker, confirmAction, diagnostics, modelPicker, agentPicker } from './agent-controls.ts'
import { terminalPanes } from './panes.ts'
import { attach } from '../runtime/rpc/session.ts'
import { attachMode, type newFork, sessionActions } from '../orchestration/attach.ts'
import { background, runJob, operate } from '../runtime/jobs/client.ts'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { workspace, workspaceHead } from '../store/workspace.ts'
import { git } from '../governance/git.ts'
import { historyBlocks, updateLive, welcome } from './conversation-view.ts'
import { stdin, stdout } from 'node:process'
import type { TokenUsage } from '../agents/usage.ts'
import { rowDetail } from '../runtime/rpc/conversation.ts'
import { inspector } from '../runtime/rpc/inspect.ts'
import { canDiff } from '../orchestration/workers.ts'
import { choose, chatReadOnly as readOnly, leaderBlockReason } from '../orchestration/leader.ts'
import { notificationPicker, type NotificationView } from './notify.ts'
import { away, channel, unreadMail } from './thread.ts'
import { Sidebar, sidebarMin, sidebarStatus, sideWidth } from './sidebar.ts'
import { nextLabel } from './words.ts'
import { monitorRun } from '../orchestration/run-monitor.ts'
import type { view } from '../store/view.ts'
import { footerLines, jobLabel } from './footer.ts'
import { teamBoard, type View } from './board.ts'
import { parseCommand, runCommand, slashCommands, type CommandHandlers, type CommandName } from './commands.ts'
import { centerKeys, teamAction, type TeamActions } from './keyboard.ts'

interface DashboardOptions {
  dir: string
  repo: string
  cmd: string
  options: Fields
  startInChat: boolean | 'leader'
  reconnect?: { target: string; attempt: string } | ReturnType<typeof newFork>
}
interface Prompt {
  field: Input
  to?: string
  gate?: string
  options?: string[]
}

export async function dashboard({ dir, repo, cmd, options, startInChat, reconnect }: DashboardOptions) {
  const ws = workspace(repo)
  const runtime = conversationClient(ws)
  let catalog = await runtime
    .catalog()
    .catch(() => ({ names: [] as string[], prior: [], permissions: undefined, access: 'Cannot inspect Fleet state' }))
  const side = new Sidebar()
  let chord = false
  let refreshing = false
  let draftAgent = dir ? undefined : choose(repo, { ...options, catalog }, true)
  const emptyView = (agent?: Route): View => ({
    fleet: 'new',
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
        goal: 'Enter a message to start a new Run',
      },
    ],
  })
  const emptyRun = (agent?: Route) =>
    ({
      name: 'new',
      mail: [],
      tasks: [],
      audits: [],
      leader: { id: 'leader', agent, runs: [], state: 'ready' },
    }) as unknown as Fleet
  const initial = dir ? await runtime.screen(dir) : undefined
  let snapshot: Fleet = initial?.state ?? emptyRun(draftAgent),
    data: View = initial?.next ?? emptyView(draftAgent),
    input: Prompt | undefined
  const conversations = new Map<string, Conversation>()
  let chat = (startInChat === 'leader' ? !!snapshot.leader : startInChat) && data.tasks[0] ? channel(data.tasks[0]) : ''
  let unread = dir ? unreadMail(snapshot.mail ?? [], runtime.positions(dir)) : new Map<string, string>()
  const attention = (t: Fields): string | undefined => t.attention
  // While a dashboard has the run open, nobody needs a notification about it.
  const activity = new Set<Promise<void>>()
  function trackActivity(request: Promise<void>) {
    activity.add(request)
    void request.finally(() => activity.delete(request))
  }
  function watchRun(target: string) {
    if (cmd === 'tui' && target) return runtime.watch(target).catch(() => undefined)
  }
  let navigation = 0
  let opening: number | undefined
  let visit = await watchRun(dir)
  let absent: Block | undefined = away(visit?.since, snapshot)
  function leave() {
    if (visit) trackActivity(visit.leave())
    visit = undefined
    absent = undefined
  }
  async function observedSnapshot(target: string) {
    const current = navigation
    const state = await runtime.screen(target)
    if (current === navigation && dir === target && !visit?.connected && !quitting) {
      const reopened = await watchRun(target)
      if (current === navigation && !visit?.connected && !quitting) visit = reopened
      else if (reopened) trackActivity(reopened.leave())
    }
    return state
  }
  const installed = capabilities().filter((c) => c.installed)
  const allowed = vendorList(options.vendors)
  const localTools = () =>
    installed.filter((c) =>
      [allowed, snapshot.vendors].every((vendors) => !vendors?.length || vendors.includes(c.vendor)),
    )
  // A backend CLI can only be checked against --vendors after a provider has been chosen.
  const pickerTools = () =>
    (dir ? localTools() : installed).filter(
      (c) =>
        (!options.transport || c.transports.includes(options.transport)) &&
        (!allowed.length || c.vendor === 'backend' || allowed.includes(c.vendor)),
    )
  function openChat(next: number) {
    panes.blur()
    browsedFrom = undefined
    side.blur()
    index = next
    chat = channel(data.tasks[index])
  }
  function selectAgent(next: number) {
    openChat(next)
    const row = data.tasks[next]
    // A running protocol turn is observable but has no interactive PTY to join.
    if (panes.autoOpen(row)) {
      try {
        enterTerminal()
      } catch (e) {
        notice = clean(e)
      }
    }
  }
  const monitor = monitorRun({
    snapshot: observedSnapshot,
    onStream() {
      const row = data.tasks[index]
      if (!activeChat || row?.task !== 'leader' || attaching) return
      syncLive(row, activeChat)
      tui.requestRender()
    },
    onState: refresh,
    onPoll: applyView,
    onError: stale,
    paused: () => board.reading || !!confirm || !!input || attaching,
  })
  function bindLive() {
    monitor.open(dir, snapshot.root, cmd === 'tui' && !!snapshot.leader && !deferLeader, data.tasks, runtime.runId(dir))
    if (monitor.leader) trackActivity(monitor.leader.admitted)
  }
  let index = 0,
    notice = '',
    confirm = ''
  const keys = getKeybindings()
  keys.setUserBindings({
    ...keys.getUserBindings(),
    'tui.altScreen.search': ['f3', ...keys.getKeys('tui.altScreen.search')],
  })
  // In the alternate screen, disabling mouse reporting turns wheel gestures into ↑↓ on
  // some terminals. Let Pi route wheel events to the ScrollView and keep ↑↓ for history.
  const tui = new TuiAltScreen(new ProcessTerminal(), true, undefined, { mouse: true, wheelScrollLines: 'auto' })
  const rowCount = () => Math.max(1, stdout.rows)
  // Keep Git off the streaming redraw path.
  const root = resolve(snapshot.root ?? repo)
  const directory = root.startsWith(homedir() + '/') ? '~' + root.slice(homedir().length) : root
  const access = dir ? 'ok' : catalog.access
  const branch = workspaceHead(ws) ? git(repo, 'rev-parse', '--abbrev-ref', 'HEAD').trim() : 'Folder mode'
  const chatWidth = () => Math.max(1, stdout.columns - (stdout.columns >= parts.splitAt ? sideWidth : 0))
  const panes = terminalPanes({
    root,
    tools: () => localTools().map((t) => t.tool),
    state: () => ({ dir, snapshot, tasks: data.tasks, index, chat }),
    forks: () => runtime.forks(dir),
    size: () => [chatWidth(), Math.max(1, rowCount() - 1)],
    redraw: () => tui.requestRender(),
    refresh,
    blur: () => {
      if (!board.reading) leaveSidebar()
    },
    notify: (message) => {
      notice = clean(message)
    },
  })
  const enterTerminal = panes.enter
  // Use the same target for the right-hand hint and F2. F2 only browses to it: the open thread stays open.
  const quietFooter = (talk: Conversation) => side.focused || !!talk.asked || talk.field.isShowingAutocomplete()
  function footerTarget() {
    if (!dir) return
    const pending = data.tasks.filter(attention)
    if (pending.length) return { row: pending[0], pending: true, label: '! Needs You ' + pending.length }
    const active = sidebarRows().filter((t) => sidebarStatus(t) === 'Working')
    if (active.length) return { row: active[0], pending: false, label: active.length + ' active' }
  }
  function canQueue(talk: Conversation) {
    return (
      !talk.asked &&
      !talk.editor.shellMode &&
      !locked() &&
      data.tasks[index].task === 'leader' &&
      leaderBusy() &&
      !!talk.editor.getText().trim()
    )
  }
  // The line under the prompt starts where the prompt's text does.
  let shortcutsOpen = false,
    sidebarPinned: boolean | undefined,
    reading = false
  // Browsing Command Center previews the highlighted conversation without opening it. Its unread mark stays, and
  // leaving without Enter returns to the thread that was open. A native pane keeps the screen while it is the open view.
  let browsedFrom: { task: string; chat: string } | undefined
  function focusSidebar(row: Fields, pending = false) {
    panes.discover()
    if (!side.focused && chat) browsedFrom = { task: data.tasks[index].task, chat }
    side.focus(row, pending)
    preview()
  }
  function preview() {
    if (!browsedFrom) return
    const origin = browsedFrom.task,
      at = data.tasks.findIndex((t) => t.task === side.selected)
    index = Math.max(0, at < 0 ? data.tasks.findIndex((t) => t.task === origin) : at)
    chat = at < 0 || side.selected === origin ? browsedFrom.chat : channel(data.tasks[index])
  }
  /** Give the keyboard back. Unless a conversation was opened from the list, the one that was open returns. */
  function leaveSidebar() {
    if (browsedFrom) {
      index = Math.max(
        0,
        data.tasks.findIndex((t) => t.task === browsedFrom!.task),
      )
      chat = browsedFrom.chat
      browsedFrom = undefined
    }
    side.blur()
  }
  function runningShells() {
    return data.tasks.flatMap((row) => {
      const key = channel(row),
        talk = conversations.get(key)
      return talk?.shell.running ? [{ key, talk, task: row.task }] : []
    })
  }
  const backgroundCount = () =>
    locked() || reading || quietFooter(thisChat()) ? 0 : panes.size + runningShells().length
  const terminalHint = (room: number) => jobLabel(backgroundCount(), room)
  const showSidebar = () =>
    sidebarPinned ?? (panes.local().length > 0 || data.tasks.filter((t) => t.task !== 'review').length > 1)
  let tokenStats: TokenUsage | undefined
  function footerMode(quiet: boolean) {
    if (reading) return 'transcript'
    if (chord) return 'chord'
    if (shortcutsOpen) return 'shortcuts'
    if (side.focused) return 'sidebar'
    return quiet ? 'quiet' : 'chat'
  }
  function footer(width: number) {
    const talk = thisChat(),
      quiet = quietFooter(talk)
    const waiting = deciding() ? [] : decisions()
    const next = waiting.find((d) => !later.has(d.id))
    const row = data.tasks[index]
    return footerLines(Math.max(1, width - 2), {
      row,
      notice,
      directory,
      mode: footerMode(quiet),
      ref: snapshot.base === '' ? 'Folder mode' : (snapshot.ref?.replace(/^refs\/heads\//, '') ?? branch),
      title: dir ? clean(snapshot.title ?? row.goal ?? '').trim() : '',
      small: rowCount() < 18,
      tokenStats,
      target: quiet ? undefined : footerTarget(),
      pull: data.pr,
      decision: waiting.length ? { sender: next?.from } : undefined,
      attention: row.attention && locked() && !choice() ? row.attention : undefined,
      state: mode() || (quiet ? '' : talk.inlineStatus),
      shell: talk.shell.running ? 'running' : talk.editor.shellMode ? 'editing' : undefined,
      hint: !dir || talk.field.getText() ? (canQueue(talk) ? 'queue' : '') : 'keys',
      jobs: talk.showingLoader ? 0 : backgroundCount(),
    }).map((line) => '  ' + line)
  }
  // Chat
  const changed = () => chat !== channel(data.tasks[index])
  const needsLogin = () => !!dir && data.tasks[index].failure === 'login_required'
  const locked = () => changed() || (!!dir && readOnly(data.tasks[index]) && !needsLogin())
  // What a message to this worker will do, by the same rule that delivers it.
  function inboxNote(row: Fields) {
    const worker = snapshot.tasks.find((t) => t.id === row.task)
    return worker && startsOnMessage(worker)
      ? 'Ready · a message starts it'
      : row.state === 'running'
        ? 'Working · messages wait for its next checkpoint'
        : ['failed', 'timed_out', 'interrupted', 'no_output'].includes(row.state)
          ? 'Stopped · messages wait for a resume'
          : ''
  }
  function mode() {
    const row = data.tasks[index]
    return !dir
      ? opening === navigation
        ? 'Sending…'
        : ''
      : changed()
        ? 'Target changed · Esc to reopen'
        : panes.has(chat)
          ? 'Interactive · Ctrl+X J terminal'
          : panes.workerAddress(row)
            ? 'Interactive · Ctrl+X J reconnect'
            : row.interactive
              ? 'Interactive in another terminal'
              : needsLogin()
                ? '/login ' + row.tool + ' to sign in' + (row.resumable ? ' · Ctrl+X A then r to resume' : '')
                : readOnly(row)
                  ? (row.task === 'leader' && leaderBlockReason(row)) || 'Read only'
                  : row.type
                    ? inboxNote(row)
                    : row.task !== 'leader'
                      ? ''
                      : row.state === 'stale'
                        ? 'Interrupted · Enter message to continue'
                        : row.state === 'blocked'
                          ? 'Paused · Enter message to continue'
                          : ''
  }
  function sidebarRows(): Fields[] {
    // The empty leader's onboarding hint is not an assignment.
    const participants = dir ? [...data.tasks] : [{ ...data.tasks[0], goal: undefined }]
    const leader = participants[0]
    if (leader?.task === 'leader' && leader.state === 'idle' && liveFor(leader)?.streaming)
      participants[0] = { ...leader, state: 'running' }
    return [...participants, ...panes.rows(side.focused)]
  }
  const sidebarIndex = (rows: Fields[]) =>
    panes.active.startsWith('@') ? rows.findIndex((t) => t.task === panes.active) : index
  function sideLines() {
    const rows = sidebarRows()
    return side.render(
      rows,
      sidebarIndex(rows),
      rowCount(),
      data.fleet,
      directory,
      unread,
      (task) => (dir ? rowDetail(data.tasks.find((row) => row.task === task)!)?.lines.at(-1) : undefined),
      board.reading,
      stdout.columns < sidebarMin || panes.active ? notice : '',
    )
  }
  // Decisions this thread can settle: its own, and in the leader's thread everyone's, the leader's first.
  // Without an editor there is nothing else to do in the thread, so a decision cannot be set aside there.
  interface Decision {
    id: string
    from: string
    question: string
    options: string[]
  }
  const later = new Set<string>()
  function decisions(): Decision[] {
    const row = data.tasks[index]
    if (!dir || changed()) return []
    return data.tasks
      .filter((t) => t.gate && (t === row || row.task === 'leader'))
      .flatMap((t) => {
        const m = (snapshot.mail ?? []).find((m) => m.id === t.gate)
        return m ? [{ id: m.id, from: t.task, question: m.body, options: m.options ?? [] }] : []
      })
  }
  // What a person is typing never changes its destination. A decision takes the keyboard from an empty message box
  // only, and once on screen it stays there until it is settled or set aside.
  function deciding() {
    const waiting = decisions().filter((d) => locked() || !later.has(d.id)),
      talk = conversations.get(chat)
    return (
      waiting.find((d) => d.id === talk?.asked?.id) ?? (!locked() && talk?.editor.getText() ? undefined : waiting[0])
    )
  }
  // Announce a commit with its refreshed view. The previous frame can still show the old gate or PR.
  let noticeOnRefresh = ''
  function decide({ id, from }: Decision, chosen: string) {
    const destination = dir
    queue(async () => {
      const wake = await runtime.decision(destination, id, chosen)
      if (wake) wakeRun(destination)
      if (dir === destination) {
        noticeOnRefresh = 'Decision recorded for ' + from
        refresh()
      }
    })
  }
  // What stands in the editor's place: a list the person asked for, otherwise a decision that is waiting.
  let menu: Choice | undefined
  function choice(): Choice | undefined {
    const open = deciding()
    return (
      menu ??
      (open && {
        id: open.id,
        title: open.from + ' needs your decision',
        detail: open.question,
        items: open.options.map((option) => ({ value: option, label: option })),
        hint: open.options.length
          ? '↑↓ choose · Enter confirm · Esc later'
          : 'Type your answer · Enter sends it · Esc later',
        pick: guard((answer: string) => {
          if (open.options.length || !command(answer)) decide(open, answer)
        }),
      })
    )
  }
  // A lost terminal directory or unreadable history must not disable the rest of completion.
  function canSuggest(probe: () => boolean) {
    try {
      return probe()
    } catch {
      return false
    }
  }
  function currentWorker() {
    if (!dir || changed()) return
    return snapshot.tasks.find((t) => t.id === data.tasks[index].task)
  }
  function availableCommands() {
    const row = data.tasks[index]
    const session = dir && !changed() ? sessionActions(snapshot, row.task) : undefined
    const jobs = runningShells().length > 0 || panes.size > 0 || canSuggest(() => panes.targets(openChat).length > 0)
    const resume = catalog.names.some((name) => !dir || name !== data.fleet)
    const ready: Partial<Record<CommandName, boolean>> = {
      rename: !!dir,
      attach: !!session?.attach,
      fork: !!session?.fork,
      diff: canDiff(currentWorker()),
      decide: decisions().length > 0,
      resume,
      ps: jobs,
      login: installed.length > 0,
      model: !dir && !!draftAgent,
      permissions: !dir && !options.permissions && !!catalog.permissions,
      agents: !!dir || pickerTools().length > 0,
    }
    const commands = slashCommands.filter((c) => ready[c.name] !== false)
    if (ready.decide) commands.sort((a, b) => Number(b.name === 'decide') - Number(a.name === 'decide'))
    return commands
  }
  const parts = {
    commands: availableCommands,
    sideWidth,
    get splitAt() {
      return showSidebar() || side.focused ? sidebarMin : Infinity
    },
    side: panel(sideLines),
    hint: panel(footer),
    terminalHint,
    canInterrupt,
    agents: () => {
      const team = dir
        ? data.tasks.map((t) => ({
            value: '@' + t.task,
            label: '@' + t.task,
            description: clean([t.tool, nextLabel(t.state), t.goal].filter(Boolean).join(' · ')),
          }))
        : []
      return team.concat(
        localTools()
          .filter((c) => !team.some((t) => t.value === '@' + c.tool))
          .map(({ tool }) => ({
            value: '@' + tool,
            label: '@' + tool,
            description: panes.has('@' + tool) ? 'Return to native terminal' : 'Open native terminal',
          })),
      )
    },
    editable: () => !reading && !locked(),
    submit,
  }
  // Merge only for local recall. No shell output or command goes into the mailbox.
  function prompts(talk: Conversation) {
    const to = data.tasks[index]?.task
    const messages = (snapshot.mail ?? []).filter(
      (m) => m.from === 'user' && m.to === to && ['objective', 'message'].includes(m.kind),
    )
    return [...messages, ...talk.shell.history]
      .sort((a, b) => String(a.at).localeCompare(String(b.at)))
      .map((m) => m.body)
  }
  function searchPrompts(talk: Conversation) {
    const shell = talk.editor.shellMode
    const history = shell ? talk.shell.history.map((e) => e.body) : prompts(talk)
    const items = [...new Set(history.reverse())].map((value) => ({ value, label: clean(value) }))
    if (!items.length) {
      notice = shell ? 'No local commands yet' : 'No prompts yet in this chat'
      return
    }
    show({
      id: 'history',
      title: shell ? 'Shell history' : 'Prompt history',
      search: shell ? 'Search commands' : 'Search prompts',
      items,
      hint: 'Ctrl+R next · ↑↓ select · Enter edit · Esc cancel',
      pick: (value) => {
        if (talk === thisChat() && !locked()) talk.editor.setText(value)
      },
    })
  }
  function thisChat() {
    let found = conversations.get(chat)
    if (!found) {
      conversations.set(chat, (found = conversation(tui, repo, parts)))
      for (const prompt of prompts(found)) found.editor.addToHistory(prompt)
    }
    return found
  }
  /** Whether a participant's latest run is still taking steps. */
  function liveFor(row: Fields) {
    if (row.task !== 'leader' || row.userStopped) return
    const live = monitor.leader?.stream
    // The persisted reply can arrive before the host's final stream update.
    if (live?.runId) {
      const run = snapshot.leader?.runs.at(-1)
      if (run?.id !== live.runId || run.state !== 'running') return
    }
    return live
  }
  const working = (row: Fields) => !!dir && (row.state === 'running' || !!liveFor(row)?.streaming)
  let activeChat: Conversation | undefined, renderedRow: Fields | undefined
  function syncChat() {
    const row = data.tasks[index],
      talk = thisChat()
    // A new view gives each participant a new row. Editing and navigating
    // within the same view need no mail sort or reads of finished tool logs.
    if (!changed() && (talk !== activeChat || row !== renderedRow)) {
      talk.sync(
        dir
          ? historyBlocks({ snapshot, row, head: data.head }, talk.expanded, absent)
          : welcome(draftAgent, options.publish, access, installed.length),
      )
      renderedRow = row
    }
    talk.ask(choice())
    talk.editor.placeholder = dir && row.type ? 'Message @' + row.task + '…' : 'Ask Fleet anything'
    syncLive(row, talk)
    const marker = unread.get(row.task)
    if (!changed() && !side.focused && talk.scroll.isFollowingEnd && marker) {
      const destination = dir
      unread.delete(row.task)
      trackActivity(
        runtime.markRead(dir, row.task, marker).catch(() => {
          if (dir === destination) notice = 'Could not save read marker'
        }),
      )
    }
    return talk
  }
  function syncLive(row: Fields, talk: Conversation) {
    const columns = chatWidth()
    tokenStats = updateLive(talk, {
      snapshot,
      row,
      tasks: data.tasks,
      columns,
      live: liveFor(row),
      tips: rowCount() >= 20 && columns >= 68 && !reading && !quietFooter(talk) && !locked(),
      interruptible: canInterrupt(),
    })
  }

  // Roster and detail pages
  const board = teamBoard(
    cmd,
    () => ({
      dir,
      data,
      snapshot,
      index,
      input,
      notice,
      confirm,
      unread,
      rows: rowCount(),
      sidebar: side.focused ? parts.side : undefined,
    }),
    onKey(boardKey),
    (patch, name) => inspector(repo)<string>(patch ? 'diff' : 'logs', name, { dir }),
    draw,
  )
  // Holds the keyboard while a thread cannot take a message.
  const lockedChat: Component = {
    ...panel(() => []),
    handleInput: onKey(() => {
      if (changed()) throw Error('Target changed. Esc to reopen.')
      const row = data.tasks[index]
      notice = (row.task === 'leader' && leaderBlockReason(row)) || 'Read only · Esc back to the leader'
    }),
  }
  const terminalLayout = panes.layout(
    parts,
    () => side.focused,
    () => chord,
  )
  function focusTarget(talk?: Conversation): Component {
    if (!board.reading && (panes.active || side.focused || reading)) return lockedChat
    if (!talk) return input?.field ?? board.focus
    return talk.input ?? (locked() ? lockedChat : talk.editor)
  }
  let deferLeader = !!reconnect && 'name' in reconnect
  function draw() {
    if (deferLeader && !panes.active) {
      deferLeader = false
      bindLive()
    }
    const narrow = side.focused && stdout.columns < sidebarMin
    const terminal = panes.current
    const talk = chat && !terminal && !narrow && !board.reading ? syncChat() : undefined
    if (activeChat !== talk) {
      activeChat?.setLive()
      activeChat = talk
    }
    tui.setLayoutRoot(
      board.reading ? board.root : narrow ? parts.side : terminal ? terminalLayout : (talk?.root ?? board.root),
    )
    const target = focusTarget(talk)
    if (!tui.hasOverlay() && target !== tui.getFocusedComponent()) tui.setFocus(target)
    // A list has a highlight, not a caret. The terminal still learns where the highlight is.
    tui.setShowHardwareCursor(!side.focused || !!input)
    tui.requestRender()
  }
  function ask(label: string, fields: Omit<Prompt, 'field'>) {
    const room = Math.max(8, (side.focused ? chatWidth() : stdout.columns) - 16)
    const field = new Input({ prompt: truncateToWidth(clean(label), room, '…') + '> ' })
    field.onEscape = () => {
      input = undefined
      draw()
    }
    field.onSubmit = guard((body: string) => answer(body))
    input = { field, ...fields }
  }
  /** Report a failure in the footer instead of losing the dashboard. */
  function guard<T extends unknown[]>(run: (...args: T) => void) {
    return (...args: T) => {
      try {
        run(...args)
      } catch (e) {
        if (!(e instanceof Error)) throw e
        notice = clean(e)
      }
      draw()
    }
  }
  function onKey(run: (key: string, ch: string, raw: string) => void) {
    const act = guard(run)
    return (raw: string) => {
      // A paste is text for a composer, never a series of shortcuts.
      if (raw.startsWith('\x1b[200~')) return
      act(parseKey(raw) ?? '', decodePrintableKey(raw) ?? raw, raw)
    }
  }
  const nudge = monitor.wake
  function stale(error: unknown) {
    notice = 'Stale: ' + clean(error)
    draw()
  }
  function refresh() {
    if (board.reading || confirm || input) return
    if (!dir) {
      draw()
      return
    }
    draw()
    monitor.schedule(0)
  }
  function applyView(state: Fleet, next: ReturnType<typeof view>) {
    unread = unreadMail(state.mail ?? [], runtime.positions(dir))
    snapshot = state
    index = Math.max(
      0,
      next.tasks.findIndex((r) => r.task === data.tasks[index]?.task),
    )
    data = next
    if (noticeOnRefresh) {
      notice = noticeOnRefresh
      noticeOnRefresh = ''
    }
    preview()
    if (notice.startsWith('Stale:')) notice = ''
    monitor.observed(next.tasks)
    draw()
  }
  if (reconnect && 'name' in reconnect) {
    enterTerminal(reconnect.name, undefined, reconnect.attempt)
  } else if (reconnect) {
    const next = data.tasks.findIndex((row) => row.task === reconnect.target && row.attempt === reconnect.attempt)
    const address = next >= 0 && panes.workerAddress(data.tasks[next])
    if (!address) throw Error('Session already attached elsewhere or terminal closed')
    openChat(next)
    enterTerminal(undefined, address)
  }
  bindLive()
  function restore() {
    for (const talk of conversations.values()) talk.shell.stop(true)
    // A completed turn may already be on disk while its last stream frame is still visible.
    let working = leaderBusy()
    if (working)
      try {
        working = snapshot.leader?.state === 'running'
      } catch {
        /* keep the last known state */
      }
    monitor.close()
    tui.stop({ preserveScreen: true })
    if (working)
      stdout.write(
        'The leader keeps working. Run fleet --resume ' +
          data.fleet +
          ' to return, or fleet stop leader -f ' +
          data.fleet +
          ' to stop it.\n',
      )
    const local = panes.standalone()
    if (local.length)
      stdout.write(
        'Still running · ' + local.join(', ') + ' · reopen Fleet here and use /ps to view or stop terminals.\n',
      )
    const workers = panes.workers()
    if (workers.length)
      stdout.write(
        (workers.some((k) => k.startsWith('@fork:')) ? 'Run terminal' : 'Worker terminal') +
          ' · ' +
          workers.join(', ') +
          ' · fleet --resume ' +
          data.fleet +
          ' then /ps to view or stop terminals.\n',
      )
    if (data.pr) stdout.write(prLink(data.pr) + '\n')
  }
  let posting: Promise<void> | undefined
  const stops = new Set<Promise<void>>()
  function wakeRun(destination: string) {
    if (dir === destination) nudge()
    else background(destination, 'wake', runtime.runId(destination))
  }
  function queue(action: (committed: () => void) => Promise<void>, restore?: () => void) {
    let saved = false
    const pending = (posting ?? Promise.resolve())
      .then(() =>
        action(() => {
          saved = true
        }),
      )
      .catch((e) => {
        if (!saved && !(e instanceof UncertainDelivery)) restore?.()
        notice = clean(e)
        draw()
      })
      .finally(() => {
        if (posting === pending) posting = undefined
      })
    posting = pending
  }
  let quitting = false
  async function quit() {
    if (quitting) return
    quitting = true
    await Promise.all([posting, ...stops])
    leave()
    // Do not keep a terminal open if the runtime went away during shutdown.
    if (activity.size) {
      setTimeout(() => process.exit(), 1500).unref()
      await Promise.all(activity)
    }
    process.exit()
  }
  process.once('exit', restore)
  stdin.once('end', quit)
  for (const signal of ['SIGTERM', 'SIGHUP', 'SIGINT']) process.on(signal, quit)
  let attaching = false
  function attachSession(row: Fields) {
    if (attaching) return
    const { mode, attempt } = attachMode(snapshot, row.task)
    if (attempt !== (row.dispatchId ?? row.attempt ?? null)) throw Error('Assignment changed. Reopen the conversation.')
    if (mode === 'reconnect') {
      const address = panes.workerAddress(row)
      if (!address) throw Error('Session already attached elsewhere')
      openChat(index)
      return enterTerminal(undefined, address)
    }
    if (mode === 'observe' || (row.task === 'leader' && monitor.leader?.stream.streaming)) {
      openChat(index)
      notice = 'Observing ' + row.task + ' · task still running'
      return
    }
    void resumeSession(row)
  }
  async function resumeSession(row: Fields) {
    if (panes.size) {
      notice = 'Exit embedded terminals before a full-screen attach'
      draw()
      return
    }
    attaching = true
    monitor.pause()
    // A turn that began meanwhile keeps the session. Its only writer is never interrupted for a handover.
    if (row.task === 'leader' && monitor.leader && !(await monitor.leader.release())) {
      attaching = false
      notice = 'Observing leader · turn still running'
      monitor.schedule()
      return refresh()
    }
    tui.stop({ preserveScreen: true })
    try {
      notice = 'Returned from ' + (await attach(dir, row.task, row.attempt ?? null, runtime.runId(dir)))
    } catch (e) {
      if (!(e instanceof Error)) throw e
      notice = clean(e)
    }
    attaching = false
    tui.start()
    if (row.task === 'leader') bindLive()
    monitor.schedule()
    refresh()
    // pi-tui 1.11 never draws again if a frame was waiting when it stopped. A forced frame clears that.
    tui.requestRender(true)
  }
  let choosePermissions = false
  function startNewRun(goal: string, agent: Route | undefined, fresh = false, images?: DraftImage[]) {
    const opts = fresh
      ? { ...options, fleet: undefined, publish: undefined, key: undefined }
      : { ...options, fleet: undefined }
    const draft = !dir && !fresh ? conversations.get(chat) : undefined
    function start(permissions: 'ask' | 'auto', remember = false) {
      const selected = agent ?? choose(repo, { ...opts, catalog })
      const origin = navigation
      if (opening !== undefined) throw Error('Opening a conversation. Wait for the first message.')
      opening = origin
      queue(
        async (committed) => {
          try {
            const next = await runtime.create(
              goal,
              selected,
              { ...opts, permissions, remember, defaultPermissions: !remember && !options.permissions },
              images,
            )
            if (remember) {
              catalog.permissions = permissions
              choosePermissions = false
            }
            committed()
            if (navigation !== origin) {
              background(next, 'wake', runtime.runId(next))
              return
            }
            try {
              await openRun(next, draft)
              if (dir !== next) background(next, 'wake', runtime.runId(next))
            } catch (error) {
              throw Error('Conversation saved. Reopen with /resume. ' + clean(error))
            }
          } catch (error) {
            if (!options.permissions) catalog.permissions = undefined
            throw error
          } finally {
            opening = undefined
          }
        },
        () => {
          if (draft && !draft.editor.getText()) draft.editor.restoreMessage(goal, images ?? [])
        },
      )
    }
    const permissions = options.permissions ?? (choosePermissions ? undefined : catalog.permissions)
    if (permissions) return start(permissions)

    // Keep the resolved recipient and attachments. A confirmation must not route the text a second time.
    show({
      id: 'permissions',
      requireEnter: true,
      title: 'Agent permissions for new chats',
      detail: 'Agents can edit files, run commands and use paid quota. This choice applies across projects.',
      items: [
        { value: 'ask', label: 'Ask me', description: 'Review permission requests' },
        { value: 'auto', label: 'Auto', description: 'Allow without asking · full access' },
      ],
      hint: '↑↓ choose · Enter save and send · Esc edit',
      pick(mode) {
        if (mode !== 'ask' && mode !== 'auto') return
        start(mode, true)
        if (draft) {
          draft.editor.setText('')
          draft.editor.addToHistory(goal)
        }
      },
    })
  }
  function clearRun(draft?: Conversation) {
    navigation++
    monitor.close()
    leave()
    noticeOnRefresh = ''
    panes.detachWorkers()
    menu = undefined
    later.clear()
    browsedFrom = undefined
    side.reset()
    for (const talk of conversations.values()) if (talk !== draft) talk.shell.stop(true)
    conversations.clear()
    board.reset()
    unread.clear()
    index = 0
  }
  /** Keep the current dashboard intact if the requested Run cannot be read. */
  async function openRun(next: string, draft?: Conversation) {
    const current = navigation
    const { state, next: nextView } = await runtime.screen(next)
    void runtime.catalog().then(
      (next) => {
        catalog = next
      },
      () => {},
    )
    const opened = await watchRun(next)
    if (current !== navigation) {
      if (opened) trackActivity(opened.leave())
      return
    }
    clearRun(draft)
    visit = opened
    absent = away(visit?.since, state)
    dir = next
    snapshot = state
    data = nextView
    chat = channel(data.tasks[0])
    if (draft) conversations.set(chat, draft)
    bindLive()
    applyView(state, nextView)
  }
  function terminalMenu() {
    const targets = panes.targets(openChat)
    for (const { key, talk, task } of runningShells()) {
      const entry = talk.shell.history.at(-1)!
      targets.push({
        label: '! @' + task,
        description: clean(entry.body.slice(1).trim()),
        select(action) {
          const next = data.tasks.findIndex((row) => channel(row) === key)
          if (next < 0 || !talk.shell.running || talk.shell.history.at(-1) !== entry)
            throw Error('Command already finished')
          if (action === 'stop') return talk.shell.stop()
          openChat(next)
          talk.scroll.scrollToEnd()
        },
      })
    }
    if (!targets.length) {
      notice = 'No background terminals'
      return
    }
    show({
      id: 'ps',
      title: 'Background terminals',
      items: targets.map(({ label, description }, i) => ({ value: String(i), label, description })),
      hint: '↑↓ select · Enter view · s stop · Esc cancel',
      pick: (value) => targets[Number(value)].select('view'),
      stop(value) {
        const target = targets[Number(value)]
        const detail = truncateToWidth(target.description, Math.max(12, chatWidth() - 6), '…')
        confirmAction(show, 'Stop ' + target.label + '?', detail, 'Stop', () => target.select('stop'))
      },
    })
  }
  function show(choice: Choice) {
    menu = {
      ...choice,
      pick: guard((value: string) => {
        menu = undefined
        choice.pick(value)
      }),
    }
  }
  function participant(task: string): Route | undefined {
    return task === 'leader'
      ? snapshot.leader?.agent
      : task === 'review'
        ? snapshot.reviewer
        : snapshot.tasks.find((t) => t.id === task)?.agent
  }
  let inputSequence = 0
  function signIn(tool: Tool, provider: string) {
    const name = provider ? tool + ' · ' + provider : tool
    const original = dir,
      conversation = chat
    // Status probes can finish after the person has already moved on.
    function check(done: (state: AuthState) => void) {
      const request = inputSequence
      notice = name + ' · checking credentials…'
      void accountStatus(repo, tool, provider).then(
        guard((state) => {
          if (request === inputSequence && dir === original && !menu && chat === conversation && chat && !panes.active)
            done(state)
        }),
      )
    }
    function report(state: AuthState) {
      notice = name + ' · ' + state
    }
    function handOff() {
      attaching = true
      monitor.pause()
      tui.stop({ preserveScreen: true })
      let ok = false
      try {
        ok = authenticate(repo, tool, provider)
      } finally {
        attaching = false
        tui.start()
        tui.requestRender(true)
        monitor.schedule()
      }
      if (!ok) {
        notice = name + ' · Login cancelled or failed'
        return
      }
      check(report)
    }
    check((state) => {
      if (state === 'Signed out' || state === 'Not ready') handOff()
      else report(state)
    })
  }
  function setDraftAgent(agent?: Route) {
    // Keep the blank editor and local shell jobs. Publication grants never follow a new selection.
    options = { ...options, publish: undefined, key: undefined }
    const draft = conversations.get(chat)
    conversations.delete(chat)
    draftAgent = agent
    snapshot = emptyRun(agent)
    data = emptyView(agent)
    chat = channel(data.tasks[0])
    if (draft) conversations.set(chat, draft)
  }
  function selectAgentTool(tool: Tool | 'auto', pickModel: boolean) {
    function apply(provider?: string, model?: string, effort?: string) {
      const agent = choose(repo, { ...options, catalog, agent: tool, provider, model, effort })
      if (allowed.length && !allowed.includes(agent.vendor)) throw Error('Provider outside authorized vendors')
      if (!dir) return setDraftAgent(agent)
      checkDrafts()
      confirmAction(
        show,
        'Start a new chat?',
        'The current run keeps its agent and can be reopened with /resume.',
        'Use ' + agent.tool + ' · ' + (model ?? 'default'),
        () => resetComposer(agent),
      )
    }
    if (pickModel && tool !== 'auto')
      modelPicker(repo, tool, !dir && draftAgent?.tool === tool ? draftAgent : undefined, show, apply)
    else apply()
  }
  function switchAgent() {
    const tools = pickerTools()
    if (!dir && !tools.length) throw Error('No eligible agent · /doctor')
    // A CLI that needs a model can still use Auto when a previous Run confirmed one.
    const auto =
      !dir &&
      canSuggest(() => !!choose(repo, { catalog, vendors: options.vendors, transport: options.transport }, true))
    show(
      agentPicker({
        repo,
        tasks: dir || draftAgent ? data.tasks : [],
        index,
        tools,
        participant,
        draw,
        auto,
        select: selectAgentTool,
        open(task) {
          const next = data.tasks.findIndex((t) => t.task === task)
          if (next < 0) throw Error('Agent no longer available')
          selectAgent(next)
        },
      }),
    )
  }
  function checkDrafts() {
    if ([...conversations.values()].some((c) => c.editor.getText()))
      throw Error('Send or clear drafts before starting a new chat')
  }
  function resetComposer(agent?: Route) {
    clearRun()
    dir = ''
    setDraftAgent(agent ?? choose(repo, { ...options, catalog }, true))
    draw()
  }
  function submit(text: string) {
    // The editor clears itself first. Put the text back when it could not be sent.
    try {
      const images = thisChat().editor.attachments(text)
      if (images.length && /^[!/]/.test(text)) throw Error('Send images in a chat message, not a command')
      if (text.startsWith('!')) {
        const talk = thisChat()
        talk.shell.run(text, repo, () => {
          if (attaching) return
          if (conversations.get(chat) !== talk) {
            if (!talk.shell.running) draw()
            return
          }
          renderedRow = undefined
          draw()
        })
        renderedRow = undefined
        talk.scroll.scrollToEnd()
      } else if (text) sendChat(text, images)
      // Keep the original command, recipient and attachments until the user confirms the first send.
      if (menu?.id === 'permissions') {
        thisChat().editor.setText(text)
      } else if (text && chat && !recipient.test(text) && !parseCommand(text)?.command.unrecalled)
        thisChat().editor.addToHistory(text)
    } catch (e) {
      if (!(e instanceof Error)) throw e
      thisChat().editor.setText(text)
      notice = clean(e)
    }
    draw()
  }
  /** What each chat command does here. The registry requires an entry for every command it declares. */
  const handlers: CommandHandlers = {
    login(arg) {
      authPicker(
        repo,
        arg,
        data.tasks.flatMap((t) => participant(t.task) ?? []),
        show,
        draw,
        signIn,
      )
    },
    model() {
      if (dir) {
        notice = 'Model fixed for this run · use /new then /model'
        return
      }
      if (!draftAgent || draftAgent.tool === 'native') {
        notice = 'Choose an agent with /agents first'
        return
      }
      selectAgentTool(draftAgent.tool, true)
    },
    permissions() {
      if (dir) notice = 'Permissions fixed for this run · use /new then /permissions'
      else if (options.permissions) notice = 'Restart without --permissions to change the saved choice'
      else {
        choosePermissions = true
        notice = 'Choose permissions when you send your next message'
      }
    },
    storage(arg) {
      const run = (action: string, target?: string) => {
        const ticket = inputSequence
        queue(async () => {
          const { manageStorage } = await import('../runtime/rpc/storage.ts')
          const result = await manageStorage(repo, action, target)
          if (ticket !== inputSequence) return
          if (action === 'status') {
            show({
              id: 'storage',
              title:
                'Storage · ' +
                result.runs +
                ' runs · ' +
                result.messages +
                ' messages · ' +
                Math.ceil(result.bytes / 1024) +
                ' KiB',
              hint: '↑↓ choose · Enter select · Esc cancel',
              items: [
                {
                  value: 'backup',
                  label: 'Back up now',
                  description: result.error || 'Daily · keep 7 · ' + (result.lastBackup ?? 'No backup yet'),
                },
                {
                  value: 'backups',
                  label: 'View backups',
                  description: 'Use fleet storage restore ID --confirm with dashboards closed',
                },
                {
                  value: 'archived',
                  label: 'Archived conversations',
                  description: 'Archive with /storage archive NAME',
                },
                {
                  value: 'imported',
                  label: 'Imported history',
                  description: 'Read-only conversations from another machine',
                },
                {
                  value: 'clean',
                  label: 'Preview cleanup',
                  description: 'Confirmed notification records older than 30 days',
                },
                { value: 'compact', label: 'Reclaim space', description: result.reusableBytes + ' reusable bytes' },
              ],
              pick: (value) => run(value),
            })
          } else if (Array.isArray(result) && result.length) {
            show({
              id: 'storage',
              title: 'Storage · ' + action,
              search: 'Filter',
              hint: action === 'archived' ? 'Enter unarchive · Esc cancel' : 'Esc close',
              items: result.map((item, i) => ({
                value: String(i),
                label: clean(item.title ?? item.name ?? item.id ?? item.sender),
                description:
                  (item.historyOnly ? 'History only · ' : '') +
                  clean(item.body ?? item.file ?? item.updated ?? item.archived),
              })),
              pick: (i) => {
                const row = result[Number(i)]
                if (action === 'archived') run('unarchive', row.name)
                else if (action === 'imported') run('read', row.id)
                else notice = clean(row.file ?? row.body)
              },
            })
          } else
            notice = Array.isArray(result)
              ? 'Nothing here yet'
              : action === 'backup'
                ? (result.historyOnly ? 'History-only backup · ' : 'Backup saved · ') + result.file
                : action === 'clean'
                  ? result.notifications + ' old notifications · fleet storage clean --confirm to delete'
                  : action === 'compact'
                    ? 'Database compacted'
                    : action + ' · ' + target
          draw()
        })
      }
      const [action = 'status', target, extra] = arg.trim() ? arg.trim().split(/\s+/) : []
      if (
        extra ||
        ![
          'status',
          'backup',
          'backups',
          'archive',
          'archived',
          'unarchive',
          'imported',
          'read',
          'clean',
          'compact',
        ].includes(action)
      )
        throw Error('Use /storage or fleet storage --help')
      run(action, target)
    },
    usage() {
      refresh()
      board.usage(runtime.usage, draw)
      chat = ''
      draw()
    },
    doctor() {
      const request = inputSequence
      notice = 'Checking local environment…'
      void diagnostics(repo).then(
        (result) => {
          if (request !== inputSequence) return
          notice = ''
          show(result)
          draw()
        },
        (error) => {
          if (request === inputSequence) {
            notice = clean(error)
            draw()
          }
        },
      )
    },
    ps: terminalMenu,
    rename(arg) {
      if (!dir) throw Error('Start or resume a thread before renaming it')
      const save = (value: string) => {
        const destination = dir
        queue(async () => {
          const title = await runtime.rename(destination, value)
          if (dir === destination) {
            noticeOnRefresh = 'Renamed thread to ' + title
            refresh()
          }
        })
      }
      if (arg) save(arg)
      else
        show({
          id: 'rename',
          title: 'Rename thread',
          items: [],
          hint: 'Enter save · Esc cancel',
          initial: clean(snapshot.title ?? snapshot.leader?.goal ?? snapshot.tasks[0]?.goal ?? data.fleet).trim(),
          pick: save,
        })
    },
    fork(arg) {
      if (!dir) throw Error('Open a saved conversation before forking')
      const row = data.tasks[index],
        target = arg ? arg.replace(/^@/, '') : row.task
      if (target === row.task && changed()) throw Error('Worker changed. Reopen the conversation.')
      const attempt = data.tasks.find((t) => t.task === target)?.attempt
      const origin = dir,
        ticket = navigation
      queue(async () => {
        const fork = await operate<ReturnType<typeof newFork>>(
          'fork',
          origin,
          { attempt },
          target,
          undefined,
          runtime.runId(origin),
        )
        if (ticket === navigation && dir === origin) enterTerminal(fork.name, undefined, fork.attempt)
      })
    },
    new(arg) {
      if (arg) startNewRun(arg, choose(repo, { ...options, catalog }), true)
      else resetComposer()
    },
    notify(arg) {
      function run(words: string[], revision?: string) {
        const request = inputSequence
        notice = 'Notifications · working…'
        void operate<string>('notify', '', { words, chat: true, revision }).then(
          (text) => report(text),
          (error) => report(clean(error)),
        )
        function report(text: string) {
          if (request !== inputSequence) return
          notice = text
          draw()
        }
      }
      if (arg) run(arg.split(/\s+/))
      else {
        const ticket = inputSequence
        queue(async () => {
          const active = await operate<NotificationView>('notify', '', { preview: true })
          if (ticket === inputSequence) {
            notificationPicker(show, run, active)
            draw()
          }
        })
      }
    },
    quit: () => quit(),
    diff() {
      if (!canDiff(currentWorker())) throw Error('Open a worker with an active worktree to view its changes')
      board.output(true, index)
      chat = ''
      refresh()
    },
    agents: () => switchAgent(),
    decide() {
      if (!decisions().length) throw Error('No pending decisions')
      later.clear()
      refresh()
    },
    resume() {
      const ticket = inputSequence
      queue(async () => {
        const runs = await runtime.list()
        if (ticket !== inputSequence) return
        const available = runs.filter((r) => r.state !== 'unavailable' && (!dir || r.fleet !== data.fleet))
        if (!available.length) throw Error('No other runs in this repository')
        show({
          id: 'resume',
          title: 'Open a run',
          search: 'Search runs',
          hint: '↑↓ choose · Enter open · Esc cancel',
          items: available.map((r) => ({
            value: r.fleet,
            label: clean(r.title ?? r.objective ?? r.fleet),
            description: [
              nextLabel(r.state),
              r.tasks ? r.done + '/' + r.tasks + ' done' : '',
              r.fleet,
              r.title && r.objective ? clean(r.objective) : '',
            ]
              .filter(Boolean)
              .join(' · '),
          })),
          pick: (name) => queue(() => openRun(available.find((r) => r.fleet === name)!.dir)),
        })
        draw()
      })
    },
    help() {
      board.commands(index)
      chat = ''
      refresh()
    },
    attach() {
      if (!dir) throw Error('No active session to attach yet')
      attachSession(data.tasks[index])
    },
  }
  /** Run a line that is a command, wherever it was typed. Anything else is for whoever the line was typed to. */
  const command = (text: string) => runCommand(text, handlers)
  const recipient = /^@([a-z0-9-]+)(?:\s+([\s\S]*))?$/i
  function sendChat(text: string, images: DraftImage[]) {
    if (command(text)) return
    if (needsLogin() && !recipient.test(text)) throw Error('Sign in locally · /login ' + data.tasks[index].tool)
    if (text.trim() === '@') throw Error('Type @ followed by an agent name')
    const address = recipient.exec(text)
    const name = address?.[1].toLowerCase(),
      body = address ? (address[2] ?? '') : text
    let target = name ? data.tasks.findIndex((t) => t.task === name) : index
    // Explicit team IDs always win. Never deliver a task by typing into a PTY.
    if (name && target < 0) {
      const cli = localTools().find((c) => c.tool === name)
      if (!cli) {
        if (installed.some((c) => c.tool === name)) throw Error('@' + name + ' is outside the allowed vendors')
        throw Error('Unknown agent @' + name + ' · type @ for available agents')
      }
      if (!body.trim()) return enterTerminal(name)
      if (snapshot.leader?.agent?.tool === name) target = 0
      else {
        checkDrafts()
        if (options.model || options.provider)
          throw Error('Start fleet --agent ' + name + ' with compatible model settings')
        if (cli.requiresModel) throw Error('Start fleet --agent ' + name + ' with explicit model settings')
        return startNewRun(body, choose(repo, { ...options, catalog, agent: name }), !!dir, images)
      }
    }
    const row = data.tasks[target]
    if (address && !body.trim()) return selectAgent(target)
    if (!dir && !draftAgent) throw Error('Choose an agent with /agents · /doctor checks installed agents')
    if (!dir) return startNewRun(body, draftAgent, false, images)
    if (address && readOnly(row)) throw Error('@' + row.task + ' is read only · ask the leader about this task')
    // Whoever's thread is open gets the message, exactly as if it had been addressed to them by name.
    const worker = snapshot.tasks.find((t) => t.id === row.task)
    const destination = dir
    const talk = thisChat()
    queue(
      async (committed) => {
        const outcome = await runtime.send(destination, row, body, worker, options.timeout ?? 900, images)
        committed()
        if (row.task === 'leader') wakeRun(destination)
        if (destination !== dir) return
        absent = undefined
        if (address) conversations.get(channel(row))?.editor.addToHistory(body)
        if (row.task !== 'leader') notice = '@' + row.task + ' · ' + outcome
        if (target === index) talk.scroll.scrollToEnd()
        refresh()
      },
      () => {
        if (!talk.editor.getText()) talk.editor.restoreMessage(text, images)
      },
    )
  }
  function leaveChat() {
    panes.blur()
    if (!dir) throw Error('No team yet. Send a message to start.')
    chat = ''
    refresh()
  }
  /** Whether the leader has a turn under way that a person can stop. One they already stopped is on its way out. */
  const leaderBusy = () =>
    !!dir &&
    data.tasks[0]?.task === 'leader' &&
    !data.tasks[0].userStopped &&
    (!!monitor.leader?.stream.streaming || data.tasks[0].state === 'running')
  function canInterrupt(): boolean {
    if (data.tasks[index].task !== 'leader' || !leaderBusy() || changed() || reading || shortcutsOpen || chord)
      return false
    const talk = thisChat()
    return !quietFooter(talk) && !talk.editor.shellMode
  }
  /** Stop one participant's running attempt. Its session stays, so a message or a resume continues it. */
  function stop(row: Fields, source: 'chat' | 'confirmed') {
    // The stream can be a turn ahead of the dashboard snapshot. Address the
    // exact attempt now, even while a different worker is starting up.
    const stream = monitor.leader?.stream
    const attempt = source === 'chat' && row.task === 'leader' && stream?.streaming ? stream.runId : row.attempt
    if (!attempt) {
      notice = 'Waiting for the turn to start'
      refresh()
      return
    }
    const destination = dir
    const pending = runtime
      .stop(destination, row.task, attempt)
      .then((result) => {
        if (destination !== dir) return
        if (row.task === 'leader') noticeOnRefresh = 'Interrupted · send a message to continue'
        else notice = typeof result === 'string' ? result : (result?.next ?? row.task + ' stopped')
        refresh()
      })
      .catch((error) => {
        if (destination !== dir) return
        notice = clean(error)
        draw()
      })
      .finally(() => {
        stops.delete(pending)
      })
    stops.add(pending)
  }
  function answer(body: string) {
    const { to, gate, options: offered } = input!
    input = undefined
    if (side.focused) board.close()
    if (!body.trim() || !gate) return
    // Command Center numbers every option. The compact roster prompt historically accepts literal values first.
    const choices = offered ?? [],
      typed = body.trim()
    const numbered = /^[1-9]\d*$/.test(typed) && (side.focused || !choices.includes(typed))
    const chosen = numbered ? (choices[Number(typed) - 1] ?? body) : body
    decide({ id: gate, from: to!, question: '', options: choices }, chosen)
  }
  // Keys that mean the same whatever part of a chat has the focus. Everything else belongs to the editor.
  function chatKey(raw: string): boolean {
    const talk = thisChat(),
      { scroll } = talk,
      k = parseKey(raw)
    if (reading) {
      if (k === 'escape' || k === 'ctrl+t' || k === 'ctrl+c') reading = false
      else if (k === 'up' || k === 'down') scroll.scrollBy(k === 'up' ? -1 : 1)
      return true
    }
    if (shortcutsOpen) {
      shortcutsOpen = false
      if (raw === '?' || k === 'escape') return true
    } else if (raw === '?' && !talk.asked && !talk.field.getText()) {
      shortcutsOpen = true
      return true
    }
    if (k === 'f2') {
      const target = quietFooter(talk) ? undefined : footerTarget()
      if (target) focusSidebar(target.row, target.pending)
      return true
    }
    if (k === 'ctrl+o' || k === 'f4') {
      const row = data.tasks[index]
      const owner = row.task === 'leader' ? snapshot.leader : snapshot.tasks.find((t) => t.id === row.task)
      talk.toggleSteps(chatWidth(), working(row) ? owner?.runs.at(-1)?.id : undefined)
      renderedRow = undefined
      return true
    }
    if (k === 'ctrl+v' && !talk.asked && !locked() && !talk.editor.shellMode) {
      void talk.editor
        .paste()
        .catch((error) => {
          if (activeChat === talk) notice = clean(error)
        })
        .finally(() => draw())
      return true
    }
    if (k === 'ctrl+r') {
      if (menu?.id === 'history') talk.choices?.handleInput('\x1b[B')
      else if (!talk.asked && !locked()) searchPrompts(talk)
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
      reading = true
      return true
    }
    if (!talk.choices && talk.field.isShowingAutocomplete()) return false
    if (k === 'left' && !talk.input && !talk.asked && !talk.field.getText()) {
      focusSidebar(data.tasks[index])
      return true
    }
    if (talk.withdrawn && (k === 'enter' || k === 'escape')) {
      talk.dismiss()
      return true
    }
    // Explicit menus can use one-key shortcuts. A decision can arrive while typing.
    const open = choice()
    if (open && k === 'escape' && (menu || !locked())) {
      if (menu) menu = undefined
      else {
        talk.setAside()
        for (const d of decisions()) later.add(d.id)
      }
      return true
    }
    if (open && talk.choices) {
      if (k === 's' && open.stop && talk.selectedValue !== undefined) {
        open.stop(talk.selectedValue)
        return true
      }
      if (k === 'tab' || k === 'shift+tab') return true
      const picked =
        open.id !== 'history' && !talk.filtering && /^[1-9]$/.test(raw) ? open.items[Number(raw) - 1] : undefined
      if (picked) {
        // A number can highlight a decision or confirmation. Only Enter commits it.
        if (!menu || open.requireEnter) talk.highlight(Number(raw) - 1)
        else open.pick(picked.value)
        return true
      }
      if (k !== 'escape') return false
    }
    // Escape stops or steps back, and never opens another screen: it interrupts the leader's turn, reopens a thread
    // whose participant changed, and returns from a worker to the leader.
    if (k === 'escape') {
      const row = data.tasks[index],
        leader = data.tasks[0]?.task === 'leader'
      if (changed()) openChat(index)
      else if (row.task === 'leader') {
        if (canInterrupt()) stop(row, 'chat')
      } else if (leader) openChat(0)
      else leaveChat()
      return true
    }
    if (k === 'ctrl+d' && !talk.field.getText()) {
      quit()
      return true
    }
    if (k === 'tab' && canQueue(talk)) {
      talk.editor.handleInput('\r')
      return true
    }
    if ((k === 'alt+left' || k === 'alt+right') && !talk.asked && !talk.field.getText()) {
      if (data.tasks.length < 2) return true
      board.expand()
      selectAgent((index + (k === 'alt+right' ? 1 : -1) + data.tasks.length) % data.tasks.length)
      return true
    }
    // Up and Down belong to the editor: they move through a draft and recall what was sent before.
    // With no editor on screen they scroll the thread, as PgUp and PgDn always do.
    if ((k === 'up' || k === 'down') && locked() && !talk.input) {
      scroll.scrollBy(k === 'up' ? -1 : 1)
      return true
    }
    return false
  }
  // Ctrl+C backs out one step at a time: the draft, then the leader's turn, then the dashboard on a second press.
  let leaving = false
  function cancel(again: boolean) {
    const field = chat ? thisChat().field : undefined
    const talk = conversations.get(chat)
    if (talk?.shell.running && !talk.asked) talk.shell.stop()
    else if (field?.getText()) field.setText('')
    else if (chat && data.tasks[index].task === 'leader' && !changed() && leaderBusy()) stop(data.tasks[index], 'chat')
    else if (again) quit()
    else {
      leaving = true
      notice = 'Press Ctrl+C again to quit · agents keep working'
    }
  }
  tui.addInputListener((raw) => {
    if (isKeyRelease(raw) || tui.hasOverlay()) return
    if (attaching) return { consume: true }
    inputSequence++
    const again = leaving
    leaving = false
    notice = ''
    const key = parseKey(raw)
    // A detail page owns input until it returns to the same highlight. Pi handles scrolling and text.
    if (side.focused && board.reading) {
      if (key !== 'escape' && key !== 'ctrl+c' && (input || raw !== '?')) return
      input = undefined
      confirm = ''
      board.close()
      refresh()
      return { consume: true }
    }
    if (chat && !reading && (chord || key === 'ctrl+x' || /^\x18[ajf]$/i.test(raw))) {
      const next = raw.replace(/^\x18/, '').toLowerCase()
      if (!chord && key === 'ctrl+x') {
        chord = true
        draw()
        return { consume: true }
      }
      chord = false
      if (next === 'a') {
        if (side.focused) leaveSidebar()
        else {
          shortcutsOpen = false
          menu = undefined
          const rows = sidebarRows()
          focusSidebar(rows[sidebarIndex(rows)])
        }
      } else if (next === 'f') {
        leaveSidebar()
        menu = undefined
        if (data.tasks[0].task === 'leader') openChat(0)
        else if (panes.active.startsWith('@')) panes.blur()
        else leaveChat()
      } else if (next === 'j' && !side.focused && !menu) {
        if (panes.active) panes.blur()
        else guard(enterTerminal)()
      } else if (key !== 'escape') {
        const active = panes.current
        if (active) active.input('\x18' + raw)
        else {
          draw()
          return
        }
      }
      draw()
      return { consume: true }
    }
    if (chat && side.focused) {
      guard(() => {
        if (centerKey(key ?? '', raw)) return
        if (key === 'ctrl+c') leaveSidebar()
        else {
          const rows = sidebarRows()
          side.key(key ?? '', rows, (next) => {
            if (next < data.tasks.length) {
              browsedFrom = undefined
              selectAgent(next)
            } else {
              const key = rows[next].task
              leaveSidebar()
              enterTerminal(key.slice(1), panes.address(key))
            }
          })
          if (side.focused) preview()
          else leaveSidebar()
          // Text has nowhere to go while the list has the keyboard. Say how to reach the conversation.
          if (side.focused && !/[\x00-\x1f\x7f]/.test(raw)) {
            const row = rows.find((t) => t.task === side.selected)
            if (row) notice = 'Press Enter to open ' + (row.task.startsWith('@') ? '' : '@') + row.task + ', then type'
          }
        }
      })()
      return { consume: true }
    }
    const screen = panes.current
    if (screen) {
      screen.input(raw)
      return { consume: true }
    }
    if (!reading && key === 'ctrl+c') {
      if (chat && menu) {
        menu = undefined
        draw()
        return { consume: true }
      }
      guard(() => cancel(again))()
      return { consume: true }
    }
    if (!chat) return
    let taken = true
    guard(() => {
      taken = chatKey(raw)
    })()
    return taken ? { consume: true } : undefined
  })
  /** What each team view key does here. The table requires an entry for every key it declares. */
  const teamActions: TeamActions = {
    quit: () => quit(),
    fold() {
      if (data.tasks[0].task !== 'leader') return
      board.toggle()
      index = 0
    },
    next() {
      const next = data.tasks.findIndex((t, i) => i > index && attention(t))
      const target = next < 0 ? data.tasks.findIndex(attention) : next
      if (target >= 0) {
        board.expand()
        index = target
      } else notice = 'No pending decisions'
    },
    help: () => board.help(),
    inbox: () => board.inbox(),
    details: () => board.details(),
    logs: () => board.output(false),
    diff: () => board.output(true),
    refreshPr() {
      if (refreshing) return
      refreshing = true
      notice = 'Refreshing PR'
      const destination = dir
      void runJob(destination, { kind: 'view' }, runtime.runId(destination))
        .then(
          () => {
            if (dir === destination) noticeOnRefresh = 'PR refreshed'
          },
          (error) => {
            if (dir === destination) notice = clean(error)
          },
        )
        .finally(() => {
          refreshing = false
          refresh()
        })
    },
    openPr() {
      if (!data.pr) return
      const destination = dir
      queue(async () => {
        await runJob(destination, { kind: 'open' }, runtime.runId(destination))
      })
      notice = 'Opening ' + data.pr.url
    },
    decide() {
      const row = data.tasks[index]
      if (!row.gate) throw Error('No decision pending')
      const gate = (snapshot.mail ?? []).find((m) => m.id === row.gate)
      if (!gate) throw Error('Decision no longer available')
      const choices = gate.options ?? []
      if (side.focused) board.decision(gate.body, choices)
      ask(
        'Decide ' +
          row.task +
          (!side.focused && choices.length
            ? ' [' +
              choices
                .slice(0, 9)
                .map((o, i) => i + 1 + ' ' + o)
                .join(' / ') +
              ']'
            : ''),
        { to: row.task, gate: row.gate, options: choices },
      )
    },
    chat: () => openChat(index),
    attach: () => attachSession(data.tasks[index]),
    resume: () => confirmAttempt('resume'),
    stop: () => confirmAttempt('stop'),
  }
  function attemptProblem(row: Fields, action: 'resume' | 'stop') {
    if (!row.attempt || row.tool === 'native' || row.task === 'review')
      return 'No managed CLI attempt. Use the native host for native tasks.'
    if (action === 'stop' && (row.phase ?? row.state) !== 'running' && !row.stale) return 'No running attempt'
    if (action === 'resume' && (!row.resumable || row.gate)) return 'No stopped session to resume'
  }
  function confirmAttempt(action: 'resume' | 'stop') {
    const problem = attemptProblem(data.tasks[index], action)
    if (problem) {
      notice = problem
      return
    }
    if (side.focused) board.details()
    confirm = action
  }
  function centerKey(key: string, raw: string) {
    const help = raw === '?'
    const row = data.tasks[index]
    const actions = centerKeys.filter(({ label, action }) => {
      if (!help && key !== label) return false
      if (action === 'pin') return stdout.columns >= sidebarMin
      if (!dir) return false
      if (action === 'openPr' || action === 'refreshPr') return !!data.pr
      if (action === 'inbox') return true
      // Empty filters, group controls and standalone terminals have no managed assignment.
      if (!side.highlights(row) || changed()) return false
      switch (action) {
        case 'diff':
          return canDiff(currentWorker())
        case 'logs':
          return !!row.attempt
        case 'attach':
          return sessionActions(snapshot, row.task).attach
        case 'decide':
          return !!row.gate
        case 'resume':
        case 'stop':
          return !attemptProblem(row, action)
        default:
          return true
      }
    })
    if (help) {
      board.centerHelp(actions.map(({ label, help }) => label.padEnd(12) + help))
      return true
    }
    if (!actions.length) return false
    const { action } = actions[0]
    if (action === 'pin') {
      leaveSidebar()
      sidebarPinned = !showSidebar()
    } else teamActions[action]()
    return true
  }
  function boardKey(k: string, ch: string, raw: string) {
    const row = data.tasks[index],
      action = teamAction(k, ch, cmd === 'tui')
    // Leaving works from every page and prompt of the view.
    if (action === 'quit') return teamActions.quit()
    if (confirm) {
      const action = confirm
      confirm = ''
      if (side.focused) board.close()
      if (k !== 'y' || !row.attempt) return
      if (action === 'stop') return stop(row, 'confirmed')
      const destination = dir
      void runJob(
        destination,
        { kind: 'resume', name: row.task, attempt: row.attempt, session: row.session },
        runtime.runId(destination),
      ).then(
        ({ failed }) => {
          if (dir !== destination) return
          noticeOnRefresh = row.task + (failed ? ' failed, check logs' : ' returned')
          refresh()
        },
        (error) => {
          if (dir !== destination) return
          notice = clean(error)
          refresh()
        },
      )
      notice = 'Requested one resume for ' + row.task
      return
    }
    const selection = board.navigate(raw, k)
    if (selection !== undefined) {
      index = selection
      return
    }
    if (board.reading) {
      if (k !== 'escape') return
      const from = board.close()
      return from === undefined ? refresh() : openChat(from)
    }
    if (cmd === 'tui' && k === 'escape') return openChat(index)
    if (action) return teamActions[action]()
  }
  // The terminal says what its colours are after the first frame, and again when its theme changes. What was drawn
  // without them is drawn again.
  function retheme(colors: TerminalColors) {
    adopt(colors)
    for (const talk of conversations.values()) talk.restyle()
    draw()
  }
  const askColors = () => void tui.queryTerminalColors({ timeoutMs: 1000, onLateReply: retheme }).then(retheme)
  tui.onTerminalColorSchemeChange(askColors)
  tui.setTerminalColorSchemeNotifications(true)
  tui.start()
  askColors()
  draw()
}
