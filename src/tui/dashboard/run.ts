import { views } from '../runtime.ts'
import { background } from '../../runtime/rpc/client.ts'
import { vendorList } from '../../agents/agents.ts'
import { conversationScreen } from './conversations.ts'
import type { ConversationSummary } from '../../store/db/conversations.ts'
import type { Fields, Run, Route } from '../../types.ts'
import type { view } from '../../store/view.ts'
import { unreadMail, away, channel } from '../thread.ts'
import type { Conversation } from '../chat.ts'
import { clean } from '../format.ts'
import type { Decision, decisionPrompts } from './decisions.ts'
import type { navigation } from './navigation.ts'
import type { pendingWork } from './work.ts'
import { emptyRun, emptyView, type DashboardState } from './state.ts'
import type { Board, Host, Monitor, Panes, Runtime } from './host.ts'

interface Deps extends Pick<Host, 'draw' | 'refresh'> {
  runtime: Runtime
  client: ReturnType<typeof views.conversationClient>
  monitor: Monitor
  panes: Panes
  board: Board
  work: ReturnType<typeof pendingWork>
  nav: ReturnType<typeof navigation>
  decisions: ReturnType<typeof decisionPrompts>
  /** Whether the dashboard opens on a new fork's terminal. */
  forking: boolean
  restoreBlank: () => Route | undefined
}

/** The Run on screen: joining and leaving it, its leader's live turn, and what a person asks of it. */
export function runSession(
  ui: DashboardState,
  { runtime, client, monitor, panes, board, work, nav, decisions, forking, restoreBlank, draw, refresh }: Deps,
) {
  // While a dashboard has the run open, nobody needs a notification about it.
  function watchRun(target: string) {
    if (ui.cmd === 'tui' && target) return runtime.watch(target).catch(() => undefined)
  }
  let visit: Awaited<ReturnType<typeof watchRun>>
  /** Join the Run the dashboard starts with. */
  async function join(strict = false) {
    visit = strict && ui.dir && ui.cmd === 'tui' ? await runtime.watch(ui.dir) : await watchRun(ui.dir)
    ui.absent = away(visit?.since, ui.snapshot)
  }
  function leave() {
    ui.thread?.leave()
    ui.thread = undefined
    if (visit) work.track(visit.leave())
    visit = undefined
    ui.absent = undefined
  }
  async function observedSnapshot(target: string) {
    const current = ui.navigation
    const state = await runtime.screen(target)
    if (current === ui.navigation && ui.dir === target && !visit?.connected && !quitting) {
      const reopened = await watchRun(target)
      if (current === ui.navigation && !visit?.connected && !quitting) visit = reopened
      else if (reopened) work.track(reopened.leave())
    }
    return state
  }
  let deferLeader = forking
  function bindLive() {
    monitor.open(
      ui.dir,
      ui.snapshot.root,
      ui.cmd === 'tui' && !!ui.snapshot.leader && !deferLeader,
      ui.data.tasks,
      runtime.runId(ui.dir),
    )
    if (monitor.leader) work.track(monitor.leader.admitted)
  }
  /** A fork's terminal has the screen first. The leader connects once that terminal closes. */
  function bindDeferredLeader() {
    if (!deferLeader || panes.active) return
    deferLeader = false
    bindLive()
  }
  function decide({ id, from }: Decision, chosen: string) {
    if (ui.thread) return ui.thread.decide(id, chosen)
    const destination = ui.dir
    work.queue(async () => {
      const wake = await runtime.decision(destination, id, chosen)
      if (wake) wakeRun(destination)
      if (ui.dir === destination) {
        ui.noticeOnRefresh = 'Decision recorded for ' + from
        refresh()
      }
    })
  }
  /** Whether a participant's latest attempt is still taking steps. */
  function liveFor(row: Fields) {
    if (row.task !== 'leader' || row.userStopped) return
    if (ui.thread) {
      const stream = ui.thread.stream
      if (stream?.streaming && stream.phase === 'thinking' && !stream.progress && ui.thread.queued)
        return { ...stream, phase: 'queued' }
      return stream
    }
    const live = monitor.leader?.stream
    // The persisted reply can arrive before the host's final stream update.
    if (live?.turnId) {
      const turn = ui.snapshot.leader?.attempts.at(-1)
      if (turn?.id !== live.turnId || turn.state !== 'running') return
    }
    return live
  }
  const working = (row: Fields) => !ui.blank && (row.state === 'running' || !!liveFor(row)?.streaming)
  function applyView(state: Run, next: ReturnType<typeof view>) {
    ui.unread = unreadMail(state.mail ?? [], runtime.positions(ui.dir))
    ui.snapshot = state
    ui.index = Math.max(
      0,
      next.tasks.findIndex((r) => r.task === ui.row?.task),
    )
    ui.data = next
    if (ui.noticeOnRefresh) {
      ui.notice = ui.noticeOnRefresh
      ui.noticeOnRefresh = ''
    }
    nav.preview()
    if (ui.notice.startsWith('Stale:')) ui.notice = ''
    monitor.observed(next.tasks)
    draw()
  }
  function wakeRun(destination: string) {
    if (ui.dir === destination) monitor.wake()
    else background(destination, 'wake', runtime.runId(destination))
  }
  let quitting = false
  async function quit() {
    if (quitting) return
    quitting = true
    await work.settled()
    leave()
    // Do not keep a terminal open if the runtime went away during shutdown.
    if (work.activity.size) {
      setTimeout(() => process.exit(), 1500).unref()
      await Promise.all(work.activity)
    }
    process.exit()
  }
  function clearRun(draft?: Conversation) {
    ui.navigation++
    monitor.close()
    leave()
    ui.noticeOnRefresh = ''
    panes.detachWorkers()
    ui.menu = undefined
    decisions.reopen()
    nav.reset()
    for (const talk of ui.conversations.values()) if (talk !== draft) talk.shell.stop(true)
    ui.conversations.clear()
    board.reset()
    ui.unread.clear()
    ui.index = 0
  }
  /** Keep the current dashboard intact if the requested Run cannot be read. */
  async function openRun(next: string, draft?: Conversation) {
    const current = ui.navigation
    const { state, next: nextView } = await runtime.screen(next)
    void runtime.catalog().then(
      (next) => {
        ui.catalog = next
      },
      () => {},
    )
    const opened = await watchRun(next)
    if (current !== ui.navigation) {
      if (opened) work.track(opened.leave())
      return
    }
    clearRun(draft)
    visit = opened
    ui.absent = away(visit?.since, state)
    delete ui.options.members
    ui.dir = next
    ui.snapshot = state
    ui.data = nextView
    ui.chat = channel(ui.data.tasks[0])
    if (draft) ui.conversations.set(ui.chat, draft)
    bindLive()
    applyView(state, nextView)
  }
  async function openConversation(saved: ConversationSummary, draft?: Conversation) {
    if (!saved.route) throw Error('Conversation has no agent')
    const agent = views.savedRoute(saved.route)
    const allowed = vendorList(ui.options.vendors)
    if (allowed.length && !allowed.includes(agent.vendor)) throw Error('Agent outside authorized vendors')
    const origin = ui.navigation
    const thread = conversationScreen(ui, client, saved, work, draw)
    await thread.reload()
    if (origin !== ui.navigation || quitting) return
    if ([...ui.conversations.values()].some((talk) => talk !== draft && talk.editor.getText()))
      throw Error('Send or clear drafts before changing conversations')
    clearRun(draft)
    ui.dir = ''
    setDraftAgent(agent)
    delete ui.options.members
    ui.managedDraft = false
    ui.thread = thread
    ui.row.goal = thread.title
    ui.row.state = thread.queued ? 'queued' : 'idle'
    if (draft) ui.conversations.set(ui.chat, draft)
    draw()
    await thread.watch()
  }
  function setDraftAgent(agent?: Route) {
    // Keep the blank editor and local shell jobs. Publication grants never follow a new selection.
    ui.options = { ...ui.options, publish: undefined, key: undefined }
    const draft = ui.conversations.get(ui.chat)
    ui.conversations.delete(ui.chat)
    ui.draftAgent = agent
    ui.snapshot = emptyRun(agent)
    ui.data = emptyView(agent)
    ui.chat = channel(ui.data.tasks[0])
    if (draft) ui.conversations.set(ui.chat, draft)
  }
  function resetComposer(agent?: Route) {
    ui.managedDraft = false
    const previous = restoreBlank()
    clearRun()
    ui.dir = ''
    setDraftAgent(agent ?? previous ?? views.choose(ui.repo, { ...ui.options, catalog: ui.catalog }, true))
    draw()
  }
  /** Whether the leader has a turn under way that a person can stop. One they already stopped is on its way out. */
  const leaderBusy = () =>
    ui.thread
      ? !!ui.thread.stream?.turnId
      : !!ui.dir &&
        ui.data.tasks[0]?.task === 'leader' &&
        !ui.data.tasks[0].userStopped &&
        (!!monitor.leader?.stream.streaming || ui.data.tasks[0].state === 'running')
  /** Stop one participant's running attempt. Its session stays, so a message or a resume continues it. */
  function stop(row: Fields, source: 'chat' | 'confirmed') {
    if (ui.thread) return ui.thread.stop()
    // The stream can be a turn ahead of the dashboard snapshot. Address the
    // exact attempt now, even while a different worker is starting up.
    const stream = monitor.leader?.stream
    const attempt = source === 'chat' && row.task === 'leader' && stream?.streaming ? stream.turnId : row.attempt
    if (!attempt) {
      ui.notice = 'Waiting for the turn to start'
      refresh()
      return
    }
    const destination = ui.dir
    const pending = runtime
      .stop(destination, row.task, attempt)
      .then((result) => {
        if (destination !== ui.dir) return
        if (row.task === 'leader') ui.noticeOnRefresh = 'Interrupted · send a message to continue'
        else ui.notice = typeof result === 'string' ? result : (result?.next ?? row.task + ' stopped')
        refresh()
      })
      .catch((error) => {
        if (destination !== ui.dir) return
        ui.notice = clean(error)
        draw()
      })
    work.stopping(pending)
  }
  return {
    join,
    get connected() {
      return (!visit || visit.connected) && (!monitor.leader || monitor.leader.connected) && !ui.thread?.disconnected
    },
    dispose() {
      quitting = true
      ui.navigation++
      monitor.close()
      panes.detachAll()
      leave()
    },
    observedSnapshot,
    applyView,
    bindLive,
    bindDeferredLeader,
    openRun,
    openConversation,
    client,
    resetComposer,
    setDraftAgent,
    liveFor,
    working,
    leaderBusy,
    wakeRun,
    decide,
    stop,
    quit,
  }
}
