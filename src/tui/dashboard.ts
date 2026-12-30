import { workspace, workspaceHead } from '../store/workspace.ts'
import { conversationClient } from '../runtime/rpc/conversation.ts'
import { runClient, rowDetail } from '../runtime/rpc/run.ts'
import { Sidebar, sideWidth, sidebarMin } from './sidebar.ts'
import { choose, leaderBlockReason } from '../runtime/orchestration/leader.ts'
import { teamBoard } from './board.ts'
import { conversation, panel, type Choice, type Conversation } from './chat.ts'
import { channel, unreadMail } from './thread.ts'
import { monitorRun } from '../runtime/orchestration/run-monitor.ts'
import {
  getKeybindings,
  TuiAltScreen,
  ProcessTerminal,
  type Component,
  parseKey,
  decodePrintableKey,
  isKeyRelease,
  type TerminalColors,
} from '@earendil-works/pi-tui'
import { stdout, stdin } from 'node:process'
import { resolve } from 'node:path'
import { homedir } from 'node:os'
import { git } from '../governance/git.ts'
import { terminalPanes } from './panes.ts'
import { clean, prLink } from './format.ts'
import { nextLabel } from './words.ts'
import { historyBlocks, welcome, updateLive } from './conversation-view.ts'
import { inspector } from '../runtime/rpc/inspect.ts'
import { adopt } from './theme.ts'
import type { Fields } from '../types.ts'
import type { newFork } from '../runtime/orchestration/attach.ts'
import { chatKeys } from './dashboard/chat-keys.ts'
import { chatThreads } from './dashboard/chats.ts'
import { commandHandlers } from './dashboard/command-handlers.ts'
import { composer } from './dashboard/composer.ts'
import { decisionPrompts } from './dashboard/decisions.ts'
import { navigation } from './dashboard/navigation.ts'
import { nativeSessions } from './dashboard/sessions.ts'
import { pendingWork } from './dashboard/work.ts'
import { runSession } from './dashboard/run.ts'
import type { Host } from './dashboard/host.ts'
import { DashboardState } from './dashboard/state.ts'
import { statusLine } from './dashboard/status.ts'
import { teamKeys } from './dashboard/team-keys.ts'
import { agentTools } from './dashboard/tools.ts'

interface DashboardOptions {
  dir: string
  repo: string
  cmd: string
  options: Fields
  startInChat: boolean | 'leader'
  reconnect?: { target: string; attempt: string } | ReturnType<typeof newFork>
}

/** Build the dashboard's parts, then draw them. What each part does lives in its own module under dashboard/. */
export async function dashboard({ dir, repo, cmd, options, startInChat, reconnect }: DashboardOptions) {
  const ws = workspace(repo)
  const runtime = runClient(ws)
  const catalog = await runtime
    .catalog()
    .catch(() => ({ names: [] as string[], prior: [], permissions: undefined, access: 'Cannot inspect Fleet state' }))
  const draftAgent = dir ? undefined : choose(repo, { ...options, catalog }, true)
  const saved = dir ? await runtime.screen(dir) : undefined
  const ui = new DashboardState({ repo, cmd, dir, options, catalog, draftAgent, saved })
  if (startInChat === 'leader' ? ui.snapshot.leader : startInChat) ui.chat = ui.row ? channel(ui.row) : ''
  if (dir) delete ui.options.members
  if (dir) ui.unread = unreadMail(ui.snapshot.mail ?? [], runtime.positions(dir))

  const bindings = getKeybindings()
  bindings.setUserBindings({
    ...bindings.getUserBindings(),
    'tui.altScreen.search': ['f3', ...bindings.getKeys('tui.altScreen.search')],
  })
  // In the alternate screen, disabling mouse reporting turns wheel gestures into ↑↓ on
  // some terminals. Let Pi route wheel events to the ScrollView and keep ↑↓ for history.
  const tui = new TuiAltScreen(new ProcessTerminal(), true, undefined, { mouse: true, wheelScrollLines: 'auto' })
  const side = new Sidebar()
  const rows = () => Math.max(1, stdout.rows)
  // Keep Git off the streaming redraw path.
  const root = resolve(ui.snapshot.project?.parent ?? ui.snapshot.root ?? repo)
  const directory = root.startsWith(homedir() + '/') ? '~' + root.slice(homedir().length) : root
  const access = ui.dir ? 'ok' : ui.catalog.access
  const branch = workspaceHead(ws) ? git(repo, 'rev-parse', '--abbrev-ref', 'HEAD').trim() : 'Folder mode'
  const chatWidth = () => Math.max(1, stdout.columns - (stdout.columns >= parts.splitAt ? sideWidth : 0))
  const panes = terminalPanes({
    root,
    tools: () => tools.local().map((t) => t.tool),
    state: () => ({ dir: ui.dir, snapshot: ui.snapshot, tasks: ui.data.tasks, index: ui.index, chat: ui.chat }),
    forks: () => runtime.forks(ui.dir),
    size: () => [chatWidth(), Math.max(1, rows() - 1)],
    redraw: () => tui.requestRender(),
    refresh,
    blur: () => {
      if (!board.reading) nav.leaveSidebar()
    },
    notify: (message) => {
      ui.notice = clean(message)
    },
  })
  const monitor = monitorRun({
    snapshot: (dir) => run.observedSnapshot(dir),
    onStream() {
      const row = ui.row
      if (!ui.activeChat || row?.task !== 'leader' || ui.attaching) return
      syncLive(row, ui.activeChat)
      tui.requestRender()
    },
    onState: refresh,
    onPoll: (state, next) => run.applyView(state, next),
    onError: stale,
    paused: () => board.reading || !!ui.confirm || !!ui.input || ui.attaching,
  })
  // Roster and detail pages
  const board = teamBoard(
    cmd,
    () => ({
      dir: ui.dir,
      data: ui.data,
      snapshot: ui.snapshot,
      index: ui.index,
      input: ui.input,
      notice: ui.notice,
      confirm: ui.confirm,
      unread: ui.unread,
      rows: rows(),
      sidebar: side.focused ? parts.side : undefined,
    }),
    onKey((key, ch, raw) => team.boardKey(key, ch, raw)),
    (patch, name) => inspector(repo)<string>({ op: patch ? 'diff' : 'logs', dir: ui.dir }, name),
    draw,
  )

  const host: Host = { draw, refresh, guard, show, rows, chatWidth }
  const tools = agentTools(ui)
  const work = pendingWork(ui, host)
  const nav = navigation(ui, { ...host, side, panes })
  const decisions = decisionPrompts(ui, {
    ...host,
    answer(decision, text) {
      if (decision.options.length || !command(text)) run.decide(decision, text)
    },
  })
  const forking = !!reconnect && 'name' in reconnect
  const run = runSession(ui, {
    ...host,
    runtime,
    client: conversationClient(ws, ui.options.vendors),
    monitor,
    panes,
    board,
    work,
    nav,
    decisions,
    forking,
  })
  const chats = chatThreads(ui, { ...host, create: () => conversation(tui, repo, parts) })
  const status = statusLine(ui, { ...host, side, panes, run, chats, decisions, directory, branch })
  const sessions = nativeSessions(ui, { ...host, tui, runtime, monitor, panes, nav, run })
  const command = (text: string) => commands.run(text)
  const compose = composer(ui, { ...host, runtime, panes, tools, work, nav, run, chats, command })
  const commands = commandHandlers(ui, {
    folder: !ws.repository,
    ...host,
    runtime,
    panes,
    board,
    tools,
    work,
    nav,
    run,
    chats,
    decisions,
    sessions,
    compose,
  })
  const team = teamKeys(ui, { ...host, runtime, side, board, work, nav, run, sessions })
  const keys = chatKeys(ui, { ...host, side, panes, board, nav, run, chats, decisions, status, team })

  function sideLines() {
    const list = status.sidebarRows()
    return side.render(
      list,
      status.sidebarIndex(list),
      rows(),
      ui.data.run,
      directory,
      ui.unread,
      (task) => (ui.dir ? rowDetail(ui.data.tasks.find((row) => row.task === task)!)?.lines.at(-1) : undefined),
      board.reading,
      stdout.columns < sidebarMin || panes.active ? ui.notice : '',
    )
  }
  const parts = {
    commands: commands.available,
    sideWidth,
    get splitAt() {
      return nav.showSidebar() || side.focused ? sidebarMin : Infinity
    },
    side: panel(sideLines),
    hint: panel(status.footer),
    terminalHint: status.terminalHint,
    canInterrupt: status.canInterrupt,
    agents: () => {
      const team = ui.dir
        ? ui.data.tasks.map((t) => ({
            value: '@' + t.task,
            label: '@' + t.task,
            description: clean([t.tool, nextLabel(t.state), t.goal].filter(Boolean).join(' · ')),
          }))
        : []
      return team.concat(
        tools
          .local()
          .filter((c) => !team.some((t) => t.value === '@' + c.tool))
          .map(({ tool }) => ({
            value: '@' + tool,
            label: '@' + tool,
            description: panes.has('@' + tool) ? 'Return to native terminal' : 'Open native terminal',
          })),
      )
    },
    editable: () => !ui.reading && !ui.locked(),
    submit: compose.submit,
  }
  function syncChat() {
    const row = ui.row,
      talk = chats.current()
    // A new view gives each participant a new row. Editing and navigating
    // within the same view need no mail sort or reads of finished tool logs.
    if (!ui.changed() && (talk !== ui.activeChat || row !== ui.renderedRow)) {
      talk.sync(
        ui.dir
          ? historyBlocks({ snapshot: ui.snapshot, row, head: ui.data.head }, talk.expanded, ui.absent)
          : (ui.thread?.blocks ?? welcome(ui.draftAgent, ui.options.publish, access, tools.installed.length)),
      )
      ui.renderedRow = row
    }
    talk.ask(decisions.choice())
    talk.editor.placeholder =
      ui.dir && row.type
        ? 'Message @' + row.task + '…'
        : !ui.thread && !ui.startsConversation
          ? 'Ask Fleet anything'
          : 'Ask Fleet anything · ' + ((ui.thread?.workMode ?? ui.catalog.workMode) === 'workers' ? 'Workers' : 'Self')
    syncLive(row, talk)
    if (ui.thread && !side.focused && talk.scroll.isFollowingEnd) ui.thread.markRead()
    const marker = ui.unread.get(row.task)
    if (!ui.changed() && !side.focused && talk.scroll.isFollowingEnd && marker) {
      const destination = ui.dir
      ui.unread.delete(row.task)
      work.track(
        runtime.markRead(ui.dir, row.task, marker).catch(() => {
          if (ui.dir === destination) ui.notice = 'Could not save read marker'
        }),
      )
    }
    return talk
  }
  function syncLive(row: Fields, talk: Conversation) {
    const columns = chatWidth()
    ui.tokenStats = updateLive(talk, {
      snapshot: ui.snapshot,
      row,
      tasks: ui.data.tasks,
      columns,
      live: run.liveFor(row),
      tips: rows() >= 20 && columns >= 68 && !ui.reading && !status.quietFooter(talk) && !ui.locked(),
      interruptible: status.canInterrupt(),
    })
  }

  // Holds the keyboard while a thread cannot take a message.
  const lockedChat: Component = {
    ...panel(() => []),
    handleInput: onKey(() => {
      if (ui.changed()) throw Error('Target changed. Esc to reopen.')
      const row = ui.row
      ui.notice = (row.task === 'leader' && leaderBlockReason(row)) || 'Read only · Esc back to the leader'
    }),
  }
  const terminalLayout = panes.layout(
    parts,
    () => side.focused,
    () => ui.chord,
  )
  function focusTarget(talk?: Conversation): Component {
    if (!board.reading && (panes.active || side.focused || ui.reading)) return lockedChat
    if (!talk) return ui.input?.field ?? board.focus
    return talk.input ?? (ui.locked() ? lockedChat : talk.editor)
  }
  function draw() {
    run.bindDeferredLeader()
    const narrow = side.focused && stdout.columns < sidebarMin
    const terminal = panes.current
    const talk = ui.chat && !terminal && !narrow && !board.reading ? syncChat() : undefined
    if (ui.activeChat !== talk) {
      ui.activeChat?.setLive()
      ui.activeChat = talk
    }
    tui.setLayoutRoot(
      board.reading ? board.root : narrow ? parts.side : terminal ? terminalLayout : (talk?.root ?? board.root),
    )
    const target = focusTarget(talk)
    if (!tui.hasOverlay() && target !== tui.getFocusedComponent()) tui.setFocus(target)
    // A list has a highlight, not a caret. The terminal still learns where the highlight is.
    tui.setShowHardwareCursor(!side.focused || !!ui.input)
    tui.requestRender()
  }
  /** Report a failure in the footer instead of losing the dashboard. */
  function guard<T extends unknown[]>(run: (...args: T) => void) {
    return (...args: T) => {
      try {
        run(...args)
      } catch (e) {
        if (!(e instanceof Error)) throw e
        ui.notice = clean(e)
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
  function stale(error: unknown) {
    ui.notice = 'Stale: ' + clean(error)
    draw()
  }
  function refresh() {
    if (board.reading || ui.confirm || ui.input) return
    if (!ui.dir) {
      draw()
      return
    }
    draw()
    monitor.schedule(0)
  }

  await run.join()
  if (reconnect && 'name' in reconnect) {
    panes.enter(reconnect.name, undefined, reconnect.attempt)
  } else if (reconnect) {
    const next = ui.data.tasks.findIndex((row) => row.task === reconnect.target && row.attempt === reconnect.attempt)
    const address = next >= 0 && panes.workerAddress(ui.data.tasks[next])
    if (!address) throw Error('Session already attached elsewhere or terminal closed')
    nav.openChat(next)
    panes.enter(undefined, address)
  }
  run.bindLive()

  function restore() {
    for (const talk of ui.conversations.values()) talk.shell.stop(true)
    // A completed turn may already be on disk while its last stream frame is still visible.
    let working = run.leaderBusy()
    if (working)
      try {
        working = ui.snapshot.leader?.state === 'running'
      } catch {
        /* keep the last known state */
      }
    monitor.close()
    tui.stop({ preserveScreen: true })
    if (working)
      stdout.write(
        'The leader keeps working. Run fleet --resume ' +
          ui.data.run +
          ' to return, or fleet stop leader -f ' +
          ui.data.run +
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
          ui.data.run +
          ' then /ps to view or stop terminals.\n',
      )
    if (ui.data.pr) stdout.write(prLink(ui.data.pr) + '\n')
  }
  process.once('exit', restore)
  stdin.once('end', run.quit)
  for (const signal of ['SIGTERM', 'SIGHUP', 'SIGINT']) process.on(signal, run.quit)
  function show(choice: Choice) {
    ui.menu = {
      ...choice,
      pick: guard((value: string) => {
        ui.menu = undefined
        choice.pick(value)
      }),
    }
  }
  tui.addInputListener((raw) => {
    if (isKeyRelease(raw) || tui.hasOverlay()) return
    return keys.handle(raw) ? { consume: true } : undefined
  })
  // The terminal says what its colours are after the first frame, and again when its theme changes. What was drawn
  // without them is drawn again.
  function retheme(colors: TerminalColors) {
    adopt(colors)
    for (const talk of ui.conversations.values()) talk.restyle()
    draw()
  }
  const askColors = () => void tui.queryTerminalColors({ timeoutMs: 1000, onLateReply: retheme }).then(retheme)
  tui.onTerminalColorSchemeChange(askColors)
  tui.setTerminalColorSchemeNotifications(true)
  tui.start()
  askColors()
  draw()
}
