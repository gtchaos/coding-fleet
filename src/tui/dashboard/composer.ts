import { taskRoot } from '../../orchestration/project.ts'
import type { Route } from '../../types.ts'
import type { DraftImage } from '../../store/images.ts'
import { choose, chatReadOnly as readOnly } from '../../orchestration/leader.ts'
import { background } from '../../runtime/jobs/client.ts'
import { clean } from '../format.ts'
import { parseCommand } from '../commands.ts'
import { channel } from '../thread.ts'
import type { chatThreads } from './chats.ts'
import type { navigation } from './navigation.ts'
import type { runSession } from './run.ts'
import type { agentTools } from './tools.ts'
import type { pendingWork } from './work.ts'
import type { DashboardState } from './state.ts'
import type { Host, Panes, Runtime } from './host.ts'

interface Deps extends Pick<Host, 'draw' | 'refresh' | 'show'> {
  runtime: Runtime
  panes: Panes
  tools: ReturnType<typeof agentTools>
  work: ReturnType<typeof pendingWork>
  nav: ReturnType<typeof navigation>
  run: ReturnType<typeof runSession>
  chats: ReturnType<typeof chatThreads>
  /** Run a line that is a chat command. False means it is a message. */
  command: (text: string) => boolean
}

/** What a person typed: a shell line, a command, or a message to a participant that may start a Run. */
export function composer(
  ui: DashboardState,
  { runtime, panes, tools, work, nav, run, chats, command, draw, refresh, show }: Deps,
) {
  let choosePermissions = false
  function startChat(
    goal: string,
    agent: Route | undefined,
    fresh = false,
    images?: DraftImage[],
    kind: 'run' | 'conversation' = 'run',
  ) {
    const opts: DashboardState['options'] = fresh
      ? { ...ui.options, run: undefined, publish: undefined, key: undefined }
      : { ...ui.options, run: undefined }
    const draft = ui.blank && !fresh ? ui.conversations.get(ui.chat) : undefined
    const workMode = ui.catalog.workMode ?? 'self'
    function start(permissions: 'ask' | 'auto', remember = false) {
      const selected = agent ?? choose(ui.repo, { ...opts, catalog: ui.catalog })
      if (kind === 'conversation' && tools.allowed.length && !tools.allowed.includes(selected.vendor))
        throw Error('Agent outside authorized vendors')
      const origin = ui.navigation
      if (ui.opening !== undefined) throw Error('Opening a conversation. Wait for the first message.')
      ui.opening = origin
      work.queue(
        async (committed) => {
          try {
            if (kind === 'conversation') {
              const options = {
                workMode,
                permissions,
                remember,
                timeout: opts.timeout,
                defaultPermissions: workMode === 'self' && !remember && !opts.permissions,
              }
              const receipt = await run.client.send(goal, { agent: selected, options }, undefined, images)
              committed()
              ui.catalog.hasConversations = true
              if (remember) {
                ui.catalog.permissions = permissions
                choosePermissions = false
              }
              if (ui.navigation !== origin) return
              const saved = await run.client.summary(receipt.conversation)
              if (ui.navigation !== origin) return
              if (!saved) throw Error('Conversation saved. Reopen with /resume.')
              await run.openConversation(saved, draft)
              return
            }
            const next = await runtime.create(
              goal,
              selected,
              { ...opts, permissions, remember, defaultPermissions: !remember && !ui.options.permissions },
              images,
            )
            if (remember) {
              ui.catalog.permissions = permissions
              choosePermissions = false
            }
            committed()
            if (ui.navigation !== origin) {
              background(next, 'wake', runtime.runId(next))
              return
            }
            try {
              await run.openRun(next, draft)
              if (ui.dir !== next) background(next, 'wake', runtime.runId(next))
            } catch (error) {
              throw Error('Conversation saved. Reopen with /resume. ' + clean(error))
            }
          } catch (error) {
            if (!ui.options.permissions) ui.catalog.permissions = undefined
            throw error
          } finally {
            ui.opening = undefined
          }
        },
        () => {
          if (draft && !draft.editor.getText()) draft.editor.restoreMessage(goal, images ?? [])
        },
      )
    }
    if (kind === 'conversation' && workMode === 'workers') return start('ask')
    const permissions = ui.options.permissions ?? (choosePermissions ? undefined : ui.catalog.permissions)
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
  function submit(text: string) {
    // The editor clears itself first. Put the text back when it could not be sent.
    try {
      const images = chats.current().editor.attachments(text)
      if (images.length && /^[!/]/.test(text)) throw Error('Send images in a chat message, not a command')
      if (text.startsWith('!')) {
        if (!ui.dir && ui.options.members)
          throw Error('Send the first message to create task worktrees before running shell commands')
        const talk = chats.current()
        talk.shell.run(text, ui.snapshot.project ? taskRoot(ui.snapshot) : ui.repo, () => {
          if (ui.attaching) return
          if (ui.conversations.get(ui.chat) !== talk) {
            if (!talk.shell.running) draw()
            return
          }
          ui.renderedRow = undefined
          draw()
        })
        ui.renderedRow = undefined
        talk.scroll.scrollToEnd()
      } else if (text) sendChat(text, images)
      // Keep the original command, recipient and attachments until the user confirms the first send.
      if (ui.menu?.id === 'permissions') {
        chats.current().editor.setText(text)
      } else if (text && ui.chat && !recipient.test(text) && !parseCommand(text)?.command.unrecalled)
        chats.current().editor.addToHistory(text)
    } catch (e) {
      if (!(e instanceof Error)) throw e
      chats.current().editor.setText(text)
      ui.notice = clean(e)
    }
    draw()
  }
  const recipient = /^@([a-z0-9-]+)(?:\s+([\s\S]*))?$/i
  function sendChat(text: string, images: DraftImage[]) {
    if (command(text)) return
    if (ui.needsLogin() && !recipient.test(text)) throw Error('Sign in locally · /login ' + ui.row.tool)
    if (text.trim() === '@') throw Error('Type @ followed by an agent name')
    const address = recipient.exec(text)
    const name = address?.[1].toLowerCase(),
      body = address ? (address[2] ?? '') : text
    let target = name ? ui.data.tasks.findIndex((t) => t.task === name) : ui.index
    // Explicit team IDs always win. Never deliver a task by typing into a PTY.
    if (name && target < 0) {
      const cli = tools.local().find((c) => c.tool === name)
      if (!cli) {
        if (tools.installed.some((c) => c.tool === name)) throw Error('@' + name + ' is outside the allowed vendors')
        throw Error('Unknown agent @' + name + ' · type @ for available agents')
      }
      if (!body.trim()) return panes.enter(name)
      if (ui.snapshot.leader?.agent?.tool === name) target = 0
      else {
        chats.requireNoDrafts()
        if (ui.options.model || ui.options.provider)
          throw Error('Start fleet --agent ' + name + ' with compatible model settings')
        if (cli.requiresModel) throw Error('Start fleet --agent ' + name + ' with explicit model settings')
        return startChat(body, choose(ui.repo, { ...ui.options, catalog: ui.catalog, agent: name }), !ui.blank, images)
      }
    }
    const row = ui.data.tasks[target]
    if (address && !body.trim()) return nav.selectAgent(target)
    if (ui.thread) {
      const thread = ui.thread
      const talk = chats.current()
      return work.queue(
        async (committed) => {
          // The transcript is visible before watch admission. This queue waits for
          // openConversation to finish, so assess the connection here.
          if (thread.disconnected) throw Error('Conversation disconnected · reopen with /resume')
          await run.client.send(body, { conversation: thread.id }, undefined, images)
          committed()
          if (ui.thread !== thread) return
          talk.scroll.scrollToEnd()
          await thread.reload()
        },
        () => {
          if (!talk.editor.getText()) talk.editor.restoreMessage(text, images)
        },
      )
    }
    if (!ui.dir && !ui.draftAgent) throw Error('Choose an agent with /agents · /doctor checks installed agents')
    if (ui.blank) {
      // Addressed work and explicit project or publication requests still need a governed Run.
      const governed = address || ui.options.members || ui.options.publish
      return startChat(body, ui.draftAgent, false, images, governed ? 'run' : 'conversation')
    }
    if (address && readOnly(row)) throw Error('@' + row.task + ' is read only · ask the leader about this task')
    // Whoever's thread is open gets the message, exactly as if it had been addressed to them by name.
    const worker = ui.snapshot.tasks.find((t) => t.id === row.task)
    const destination = ui.dir
    const talk = chats.current()
    work.queue(
      async (committed) => {
        const outcome = await runtime.send(destination, row, body, worker, ui.options.timeout ?? 900, images)
        committed()
        if (row.task === 'leader') run.wakeRun(destination)
        if (destination !== ui.dir) return
        ui.absent = undefined
        if (address) ui.conversations.get(channel(row))?.editor.addToHistory(body)
        if (row.task !== 'leader') ui.notice = '@' + row.task + ' · ' + outcome
        if (target === ui.index) talk.scroll.scrollToEnd()
        refresh()
      },
      () => {
        if (!talk.editor.getText()) talk.editor.restoreMessage(text, images)
      },
    )
  }
  return {
    submit,
    startNewRun: startChat,
    /** Ask about permissions again before the next new chat starts. */
    askPermissions() {
      choosePermissions = true
    },
  }
}
