import type { conversationClient } from '../../runtime/rpc/conversation.ts'
import type { ConversationItem, ConversationSummary } from '../../store/db/conversations.ts'
import type { LiveStreamState } from '../../orchestration/live-stream.ts'
import type { Block } from '../chat.ts'
import { clean } from '../format.ts'
import type { Decision } from './decisions.ts'
import type { DashboardState } from './state.ts'
import type { pendingWork } from './work.ts'

type Client = ReturnType<typeof conversationClient>

function transcript(items: ConversationItem[]): Block[] {
  const replies = new Map(items.filter((item) => item.replyTo).map((item) => [item.replyTo, item]))
  const blocks: Block[] = []
  let busy = false
  for (const item of items) {
    if (item.replyTo) continue
    const mine = item.from === 'user'
    const late = busy && mine && !item.phase
    if (item.phase === 'claimed' || item.phase === 'submitting' || (mine && !item.phase)) busy = true
    const label =
      item.from === 'work'
        ? 'Work'
        : item.from === 'leader'
          ? 'Leader question'
          : item.from === 'result'
            ? 'Work result'
            : ''
    const held = item.phase === 'uncertain' || item.phase === 'mismatch'
    const head = label
      ? label + ' · ' + (item.run ?? 'Removed Run')
      : held
        ? 'Reply unconfirmed'
        : item.phase === 'abandoned'
          ? 'Stopped'
          : late
            ? 'You · waiting'
            : ''
    blocks.push({
      id: item.id,
      head,
      mine,
      late,
      body: item.body ?? '',
      images: item.images,
      markdown: !mine,
      error: held,
    })
    const reply = replies.get(item.id)
    if (reply) blocks.push({ id: reply.id, head: '', body: reply.body ?? '', markdown: true })
  }
  return blocks
}

/** One subscription owns only what this dashboard is looking at. The host keeps the turn. */
export function conversationScreen(
  ui: DashboardState,
  client: Client,
  saved: ConversationSummary,
  work: ReturnType<typeof pendingWork>,
  draw: () => void,
) {
  const id = saved.conversation
  let connection: Awaited<ReturnType<Client['watch']>> | undefined
  let revision = 0
  let turn: string | undefined
  let paused = saved.paused
  let pending: string | undefined
  let disposed = false
  let read: string | undefined
  function problem(error: unknown) {
    if (disposed) return
    ui.notice = clean(error)
    draw()
  }
  async function reload() {
    if (disposed || screen.disconnected) return
    const current = ++revision
    try {
      await loadHistory(current)
    } catch (error) {
      // A lost connection can reject an earlier read after the disconnect notice is visible.
      if (!disposed && current === revision) throw error
    }
  }
  async function loadHistory(current: number) {
    const items: ConversationItem[] = []
    let before: string | undefined
    let unread: string | undefined
    for (;;) {
      const page = await client.history(id, before, 100)
      if (disposed || current !== revision) return
      if (!before) unread = page.unread
      const batch = page.items ?? []
      items.unshift(...batch)
      if (batch.length < 100) break
      before = batch[0].id
    }
    const held = items.some((i) => i.phase === 'uncertain' || i.phase === 'mismatch')
      ? (await client.list()).held.find((h) => h.conversation === id)
      : undefined
    if (disposed || current !== revision) return
    pending = held?.attempt
    screen.items = items
    screen.blocks = transcript(items)
    read = unread
      ? items.findLast(
          (i) => i.from === 'agent' || (i.from === 'leader' && i.question) || (i.from === 'result' && i.audit),
        )?.id
      : undefined
    if (ui.thread === screen) {
      ui.row.state = screen.queued ? 'queued' : 'idle'
      ui.renderedRow = undefined
      draw()
    }
  }
  async function watch() {
    if (disposed || paused || connection) return
    const reconnect = screen.disconnected
    screen.disconnected = true
    const next = await client.watch(id, (stream, ended) => {
      if (disposed) return
      screen.stream = stream
      if (ended && 'failed' in ended) ui.notice = clean(ended.failed)
      if (ended || turn !== stream.turnId) {
        turn = stream.turnId
        void reload().catch(problem)
      }
      draw()
    })
    if (disposed) {
      next.detach()
      return
    }
    connection = next
    function disconnected() {
      if (disposed || connection !== next) return
      connection = undefined
      turn = undefined
      screen.stream = undefined
      screen.disconnected = true
      read = undefined
      // Invalidate in-flight reads. The Runtime that would answer another read
      // may itself be shutting down. Reconcile history on explicit reconnect.
      revision++
      problem('Conversation disconnected · reopen with /resume')
    }
    void next.gone.then(disconnected, disconnected)
    await next.admitted
    if (!disposed && connection === next) {
      screen.disconnected = false
      if (reconnect) ui.notice = 'Conversation reconnected'
      await reload()
    }
  }
  function decision(): Decision | undefined {
    if (paused)
      return {
        id: 'resume-' + id,
        from: 'Fleet',
        question:
          saved.permissions === 'auto'
            ? 'Resume queued messages in a fresh native session with automatic approvals and full access?'
            : 'This snapshot was restored. Resume queued messages in a fresh native session?',
        options: ['Resume conversation'],
      }
    if (pending)
      return {
        id: pending,
        from: 'Fleet',
        question: 'A reply was not confirmed. Abandon this turn and continue queued messages without repeating it?',
        options: ['Abandon turn'],
      }
    const offer = screen.stream?.permission
    if (offer) return { id: offer.id, from: ui.row.tool, question: offer.title, options: offer.labels }
  }
  function decide(request: string, choice: string) {
    const offered = decision()
    const attempt = screen.stream?.turnId
    if (!offered || request !== offered.id || !offered.options.includes(choice)) throw Error('Expired request')
    const resume = paused,
      abandon = pending
    work.queue(async () => {
      if (resume) {
        await client.resume(id)
        paused = false
        await watch()
      } else if (abandon) await client.abandon(id, abandon)
      else if (!attempt || !(await client.answer(id, attempt, request, offered.options.indexOf(choice))))
        throw Error('Expired tool request')
      if (!disposed) await reload()
    })
  }
  const screen = {
    id,
    title: saved.title,
    get queued(): boolean {
      return !paused && !pending && screen.items.some((i) => i.from === 'user' && (!i.phase || i.phase === 'claimed'))
    },
    disconnected: false,
    stream: undefined as LiveStreamState | undefined,
    blocks: [] as Block[],
    items: [] as ConversationItem[],
    decision,
    decide,
    reload,
    watch,
    markRead() {
      if (!read || disposed || screen.disconnected) return
      const marker = read
      read = undefined
      const active = connection
      work.track(
        client.markRead(id, marker).catch((error) => {
          if (connection === active && !screen.disconnected) problem(error)
        }),
      )
    },
    stop() {
      const attempt = screen.stream?.turnId
      if (attempt) work.stopping(client.stop(id, attempt).then(() => {}, problem))
    },
    leave() {
      disposed = true
      connection?.detach()
    },
  }
  return screen
}
