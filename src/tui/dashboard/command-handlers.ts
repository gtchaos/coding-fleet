import { linkedCommands } from './linked.ts'
import { savedRoute } from '../../runtime/conversations/conversation.ts'
import { projectMembers, selectMembers } from '../../runtime/orchestration/project.ts'
import { sessionActions, type newFork } from '../../runtime/orchestration/attach.ts'
import { type CommandName, slashCommands, type CommandHandlers, runCommand } from '../commands.ts'
import { canDiff } from '../../runtime/orchestration/workers.ts'
import { clean } from '../format.ts'
import { channel } from '../thread.ts'
import { truncateToWidth } from '@earendil-works/pi-tui'
import { confirmAction, modelPicker, agentPicker, authPicker, diagnostics } from '../agent-controls.ts'
import type { Tool } from '../../types.ts'
import { choose } from '../../runtime/orchestration/leader.ts'
import { operate } from '../../runtime/jobs/client.ts'
import { type NotificationView, notificationPicker } from '../notify.ts'
import { nextLabel } from '../words.ts'
import type { chatThreads } from './chats.ts'
import type { composer } from './composer.ts'
import type { decisionPrompts } from './decisions.ts'
import type { navigation } from './navigation.ts'
import type { runSession } from './run.ts'
import type { nativeSessions } from './sessions.ts'
import { storageMenu } from './storage.ts'
import type { agentTools } from './tools.ts'
import type { pendingWork } from './work.ts'
import type { DashboardState } from './state.ts'
import type { Board, Host, Panes, Runtime } from './host.ts'

interface Deps extends Pick<Host, 'draw' | 'refresh' | 'show' | 'chatWidth' | 'rows'> {
  folder: boolean
  runtime: Runtime
  panes: Panes
  board: Board
  tools: ReturnType<typeof agentTools>
  work: ReturnType<typeof pendingWork>
  nav: ReturnType<typeof navigation>
  run: ReturnType<typeof runSession>
  chats: ReturnType<typeof chatThreads>
  decisions: ReturnType<typeof decisionPrompts>
  sessions: ReturnType<typeof nativeSessions>
  compose: ReturnType<typeof composer>
}

/** What each slash command does in the dashboard, and which ones apply now. */
export function commandHandlers(
  ui: DashboardState,
  {
    runtime,
    folder,
    panes,
    board,
    tools,
    work,
    nav,
    run: session,
    chats,
    decisions,
    sessions,
    compose,
    draw,
    refresh,
    show,
    chatWidth,
    rows,
  }: Deps,
) {
  // A lost terminal directory or unreadable history must not disable the rest of completion.
  function canSuggest(probe: () => boolean) {
    try {
      return probe()
    } catch {
      return false
    }
  }
  const hasMembers = folder && canSuggest(() => projectMembers(ui.repo).length > 0)
  function available() {
    const row = ui.row
    const session = ui.dir && !ui.changed() ? sessionActions(ui.snapshot, row.task) : undefined
    const jobs =
      chats.runningShells().length > 0 ||
      panes.size > 0 ||
      canSuggest(() => panes.targets(nav.openChat).length > 0 || panes.detachedTargets().length > 0)
    const resume = ui.catalog.hasConversations || ui.catalog.names.some((name) => !ui.dir || name !== ui.data.run)
    const ready: Partial<Record<CommandName, boolean>> = {
      mode: ui.startsConversation,
      automation: ui.thread?.workMode === 'workers' && !ui.thread.disconnected,
      schedule: ui.thread?.workMode === 'workers' && !ui.thread.disconnected,
      work: !!ui.thread,
      follow: !!ui.thread,
      answer: !!ui.thread,
      fix: !!ui.thread,
      project: ui.dir ? !!ui.snapshot.project : ui.blank && (hasMembers || !!ui.options.members),
      rename: !ui.blank,
      attach: !!session?.attach,
      fork: !!session?.fork,
      diff: !!ui.snapshot.project || canDiff(ui.currentWorker()),
      decide: decisions.list().length > 0,
      resume,
      ps: jobs,
      login: tools.installed.length > 0,
      model: ui.blank && !!ui.draftAgent,
      permissions: ui.blank && !ui.options.permissions && !!ui.catalog.permissions,
      agents: !!ui.dir || tools.eligible().length > 0,
    }
    const commands = slashCommands.filter((c) => ready[c.name] !== false)
    if (ready.decide) commands.sort((a, b) => Number(b.name === 'decide') - Number(a.name === 'decide'))
    return commands
  }
  async function terminalMenu() {
    const targets = panes.targets(nav.openChat)
    for (const { key, talk, task } of chats.runningShells()) {
      const entry = talk.shell.history.at(-1)!
      targets.push({
        label: '! @' + task,
        description: clean(entry.body.slice(1).trim()),
        select(action) {
          const next = ui.data.tasks.findIndex((row) => channel(row) === key)
          if (next < 0 || !talk.shell.running || talk.shell.history.at(-1) !== entry)
            throw Error('Command already finished')
          if (action === 'stop') return talk.shell.stop()
          nav.openChat(next)
          talk.scroll.scrollToEnd()
        },
      })
    }
    // A shortcut can arrive in the same input burst as /ps. Show the
    // known commands immediately and only append newly discovered panes.
    function present(id: string, current?: string) {
      show({
        id,
        current,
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
      draw()
    }
    if (targets.length) present('ps-local')
    const menu = ui.menu
    const talk = chats.current()
    try {
      await panes.discover()
    } catch (e) {
      ui.notice = clean(e)
      draw()
      return
    }
    if (ui.menu !== menu || talk !== chats.current()) return
    const detached = panes.detachedTargets()
    if (detached.length) {
      targets.push(...detached)
      present('ps', talk.selectedValue)
    } else if (!targets.length) {
      ui.notice = 'No background terminals'
      draw()
    }
  }
  function selectAgentTool(tool: Tool | 'auto', pickModel: boolean) {
    function apply(provider?: string, model?: string, effort?: string) {
      const agent = choose(ui.repo, { ...ui.options, catalog: ui.catalog, agent: tool, provider, model, effort })
      if (tools.allowed.length && !tools.allowed.includes(agent.vendor))
        throw Error('Provider outside authorized vendors')
      if (ui.blank) return session.setDraftAgent(agent)
      chats.requireNoDrafts()
      confirmAction(
        show,
        'Start a new chat?',
        'The current thread keeps its agent and can be reopened with /resume.',
        'Use ' + agent.tool + ' · ' + (model ?? 'default'),
        () => session.resetComposer(agent),
      )
    }
    if (pickModel && tool !== 'auto')
      modelPicker(ui.repo, tool, !ui.dir && ui.draftAgent?.tool === tool ? ui.draftAgent : undefined, show, apply)
    else apply()
  }
  function switchAgent() {
    const eligible = tools.eligible()
    if (!ui.dir && !eligible.length) throw Error('No eligible agent · /doctor')
    // A CLI that needs a model can still use Auto when a previous Run confirmed one.
    const auto =
      !ui.dir &&
      canSuggest(
        () =>
          !!choose(
            ui.repo,
            { catalog: ui.catalog, vendors: ui.options.vendors, transport: ui.options.transport },
            true,
          ),
      )
    show(
      agentPicker({
        repo: ui.repo,
        tasks: ui.dir || ui.draftAgent ? ui.data.tasks : [],
        index: ui.index,
        tools: eligible,
        participant: (task) => ui.participant(task),
        draw,
        auto,
        select: selectAgentTool,
        open(task) {
          const next = ui.data.tasks.findIndex((t) => t.task === task)
          if (next < 0) throw Error('Agent no longer available')
          nav.selectAgent(next)
        },
      }),
    )
  }
  /** What each chat command does here. The registry requires an entry for every command it declares. */
  const handlers: CommandHandlers = {
    mode(arg) {
      if (!ui.blank) throw Error('Mode fixed for this session. Use /new then /mode.')
      if (!ui.startsConversation)
        throw Error('This prompt starts a managed Run. Choose /mode in an ordinary blank chat.')
      if (!arg) {
        show({
          id: 'mode',
          title: 'Who edits in new chats?',
          detail: 'Applies across projects. Existing sessions keep their settings.',
          hint: 'Enter save · Esc cancel',
          requireEnter: true,
          current: ui.catalog.workMode ?? 'self',
          items: [
            { value: 'self', label: 'Self', description: 'Your agent edits under its permissions' },
            { value: 'workers', label: 'Workers', description: 'Claude inspects and proposes work for confirmation' },
          ],
          pick: (value) => handlers.mode(value),
        })
        return
      }
      if (arg !== 'self' && arg !== 'workers') throw Error('Use /mode self or /mode workers')
      const agent =
        arg === 'workers' ? (ui.draftAgent ?? choose(ui.repo, { ...ui.options, catalog: ui.catalog })) : undefined
      work.queue(async () => {
        await session.client.mode(arg, agent)
        ui.catalog.workMode = arg
        ui.notice =
          arg === 'workers' ? 'Workers · confirm proposals with /work' : 'Self · agent uses its own permissions'
        draw()
      })
    },
    ...linkedCommands(ui, session, runtime, work, { show, draw, rows, chatWidth }),
    project(arg) {
      if (ui.thread) throw Error('Select repositories in a new chat with /project')
      const task = ui.snapshot.project
      if (ui.dir) {
        if (!task || arg) throw Error('Select repositories in a new chat with /project')
        ui.notice = clean(task.members.map((m) => m.name).join(', ') + ' · ' + task.branch + ' · ' + ui.snapshot.root)
        return
      }
      if (ui.opening !== undefined) throw Error('Wait for the first message')
      if (arg === '-') delete ui.options.members
      else if (arg) ui.options.members = selectMembers(ui.repo, arg).join(',')
      else {
        const names = projectMembers(ui.repo)
        if (!names.length) throw Error('Open a non-Git parent folder containing Git repositories')
        const chosen = new Set<string>(ui.options.members?.split(',') ?? [])
        let revision = 0
        function chooseRepos(current?: string) {
          show({
            id: 'project-' + revision++,
            current,
            title: 'Repositories for this task',
            hint: 'Enter toggle · Apply to confirm · Esc cancel',
            items: [
              ...names.map((name) => ({ value: name, label: (chosen.has(name) ? '✓ ' : '○ ') + name })),
              { value: '', label: 'Apply' },
            ],
            pick(value) {
              if (value) {
                if (chosen.has(value)) chosen.delete(value)
                else chosen.add(value)
                return chooseRepos(value)
              }
              handlers.project([...chosen].join(',') || '-')
            },
          })
        }
        return chooseRepos()
      }
      ui.notice = ui.options.members ? 'Task repositories · ' + ui.options.members : 'Folder chat'
    },
    login(arg) {
      authPicker(
        ui.repo,
        arg,
        ui.data.tasks.flatMap((t) => ui.participant(t.task) ?? []),
        show,
        draw,
        sessions.signIn,
      )
    },
    model() {
      if (!ui.blank) {
        ui.notice = 'Model fixed for this ' + (ui.thread ? 'conversation' : 'run') + ' · use /new then /model'
        return
      }
      if (!ui.draftAgent || ui.draftAgent.tool === 'native') {
        ui.notice = 'Choose an agent with /agents first'
        return
      }
      selectAgentTool(ui.draftAgent.tool, true)
    },
    permissions() {
      if (!ui.blank)
        ui.notice =
          'Permissions fixed for this ' + (ui.thread ? 'conversation' : 'run') + ' · use /new then /permissions'
      else if (ui.options.permissions) ui.notice = 'Restart without --permissions to change the saved choice'
      else {
        compose.askPermissions()
        ui.notice = 'Choose permissions when you send your next message'
      }
    },
    storage: storageMenu(ui, { work, draw, show }),
    usage() {
      refresh()
      board.usage(runtime.usage, draw)
      ui.chat = ''
      draw()
    },
    doctor() {
      const request = ui.inputSequence
      ui.notice = 'Checking local environment…'
      void diagnostics(ui.repo).then(
        (result) => {
          if (request !== ui.inputSequence) return
          ui.notice = ''
          show(result)
          draw()
        },
        (error) => {
          if (request === ui.inputSequence) {
            ui.notice = clean(error)
            draw()
          }
        },
      )
    },
    ps: terminalMenu,
    rename(arg) {
      if (ui.blank) throw Error('Start or resume a thread before renaming it')
      const save = (value: string) => {
        const destination = ui.dir
        const thread = ui.thread
        work.queue(async () => {
          if (thread) {
            const title = await session.client.rename(thread.id, value)
            if (thread === ui.thread) {
              thread.title = title
              ui.row.goal = title
              ui.notice = 'Renamed thread to ' + title
              refresh()
            }
            return
          }
          const title = await runtime.rename(destination, value)
          if (ui.dir === destination) {
            ui.noticeOnRefresh = 'Renamed thread to ' + title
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
          initial: clean(
            ui.thread?.title ??
              ui.snapshot.title ??
              ui.snapshot.leader?.goal ??
              ui.snapshot.tasks[0]?.goal ??
              ui.data.run,
          ).trim(),
          pick: save,
        })
    },
    fork(arg) {
      if (!ui.dir) throw Error('Open a saved conversation before forking')
      const row = ui.row,
        target = arg ? arg.replace(/^@/, '') : row.task
      if (target === row.task && ui.changed()) throw Error('Worker changed. Reopen the conversation.')
      const attempt = ui.data.tasks.find((t) => t.task === target)?.attempt
      const origin = ui.dir,
        ticket = ui.navigation
      work.queue(async () => {
        const fork = await operate<ReturnType<typeof newFork>>(
          { op: 'fork', dir: origin, args: { attempt }, name: target },
          runtime.runId(origin),
        )
        if (ticket === ui.navigation && ui.dir === origin) panes.enter(fork.name, undefined, fork.attempt)
      })
    },
    new(arg) {
      if (arg) compose.startNewRun(arg, choose(ui.repo, { ...ui.options, catalog: ui.catalog }), true)
      else session.resetComposer()
    },
    notify(arg) {
      function run(words: string[], revision?: string) {
        const request = ui.inputSequence
        ui.notice = 'Notifications · working…'
        void operate<string>({ op: 'notify', dir: '', args: { words, chat: true, revision } }).then(
          (text) => report(text),
          (error) => report(clean(error)),
        )
        function report(text: string) {
          if (request !== ui.inputSequence) return
          ui.notice = text
          draw()
        }
      }
      if (arg) run(arg.split(/\s+/))
      else {
        const ticket = ui.inputSequence
        work.queue(async () => {
          const active = await operate<NotificationView>({ op: 'notify', dir: '', args: { preview: true } })
          if (ticket === ui.inputSequence) {
            notificationPicker(show, run, active)
            draw()
          }
        })
      }
    },
    quit: () => session.quit(),
    diff(arg) {
      const task = ui.snapshot.project
      if (task && !arg && task.members.length === 1) arg = task.members[0].name
      if (task && !arg) {
        show({
          id: 'project-diff',
          title: 'Review repository changes',
          hint: 'Enter view · Esc cancel',
          items: task.members.map(({ name, base }) => ({ value: name, label: name, description: base.slice(0, 8) })),
          pick: handlers.diff,
        })
        return
      }
      if (arg && !task?.members.some((m) => m.name === arg)) throw Error('Choose a repository in this task')
      if (!task && !canDiff(ui.currentWorker()))
        throw Error('Open a worker with an active worktree to view its changes')
      board.output(true, ui.index, arg || undefined)
      ui.chat = ''
      refresh()
    },
    agents: () => switchAgent(),
    decide() {
      if (!decisions.list().length) throw Error('No pending decisions')
      decisions.reopen()
      refresh()
    },
    resume() {
      const ticket = ui.inputSequence
      work.queue(async () => {
        const [runs, saved] = await Promise.all([runtime.list(), session.client.list()])
        if (ticket !== ui.inputSequence) return
        const threads = saved.conversations.filter(
          (item) => item.route && (item.conversation !== ui.thread?.id || ui.thread.disconnected),
        )
        const available = runs.filter((r) => r.state !== 'unavailable' && (!ui.dir || r.run !== ui.data.run))
        if (!available.length && !threads.length) throw Error('No other conversations or Runs in this workspace')
        show({
          id: 'resume',
          title: threads.length ? 'Open a conversation or Run' : 'Open a run',
          search: threads.length ? 'Search conversations and Runs' : 'Search runs',
          hint: '↑↓ choose · Enter open · Esc cancel',
          items: [
            ...threads.map((item) => ({
              value: 'conversation:' + item.conversation,
              label: clean(item.title),
              description: ['Conversation', item.state, item.updatedAt].join(' · '),
            })),
            ...available.map((r) => ({
              value: r.run,
              label: clean(r.title ?? r.objective ?? r.run),
              description: [
                threads.length ? 'Run' : '',
                nextLabel(r.state),
                r.tasks ? r.done + '/' + r.tasks + ' done' : '',
                r.run,
                r.title && r.objective ? clean(r.objective) : '',
              ]
                .filter(Boolean)
                .join(' · '),
            })),
          ],
          pick: (name) =>
            work.queue(async () => {
              const thread = threads.find((item) => 'conversation:' + item.conversation === name)
              if (!thread) return session.openRun(available.find((r) => r.run === name)!.dir)
              if (tools.allowed.length && !tools.allowed.includes(savedRoute(thread.route!).vendor))
                throw Error('Provider outside authorized vendors')
              if (thread.conversation === ui.thread?.id) return ui.thread.watch()
              chats.requireNoDrafts()
              await session.openConversation(thread)
            }),
        })
        draw()
      })
    },
    help() {
      board.commands(ui.index)
      ui.chat = ''
      refresh()
    },
    attach() {
      if (!ui.dir) throw Error('No active session to attach yet')
      sessions.attachSession(ui.row)
    },
  }
  /** Run a line that is a command, wherever it was typed. Anything else is for whoever the line was typed to. */
  const run = (text: string) => runCommand(text, handlers)
  return { run, available }
}
