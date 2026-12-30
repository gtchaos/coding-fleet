import type { conversationClient } from '../../runtime/rpc/conversation.ts'
import type { LinkedWork, ConversationItem, ConversationSummary } from '../../store/db/conversations.ts'
import type { LiveStreamState } from '../../runtime/agent-session/live-stream.ts'
import type { Block } from '../chat.ts'
import { clean } from '../format.ts'
import type { Decision } from './decisions.ts'
import type { DashboardState } from './state.ts'
import type { pendingWork } from './work.ts'

type Client = ReturnType<typeof conversationClient>

export function progress(run: LinkedWork) {
  const parts = [run.archived ? 'archived' : run.state]
  if (run.decision) parts.push('Decision required · open /work')
  if (run.tasks) parts.push(run.done + '/' + run.tasks + ' tasks')
  if (run.audit) parts.push('Review ' + run.audit)
  if (run.pr) parts.push('PR #' + run.pr.number)
  if (run.questions.length) parts.push('Waiting for /answer')
  return parts.join(' · ')
}

function resultText(item: ConversationItem) {
  const raw = item.body ?? ''
  try {
    const result = JSON.parse(raw)
    if (result.outcome === 'gate_passed')
      return [
        result.objective,
        'Gate passed · ' + result.checksPassed + ' checks · ' + result.commit,
        result.pr ? 'PR #' + result.pr : '',
        item.rationale ? 'Leader note · ' + item.rationale : '',
      ]
        .filter(Boolean)
        .join('\n')
  } catch {
    /* A removed Run can leave an empty reference. */
  }
  return raw
}

function transcript(items: ConversationItem[], runs: LinkedWork[]): Block[] {
  const replies = new Map(items.filter((item) => item.replyTo).map((item) => [item.replyTo, item]))
  const blocks: Block[] = []
  let busy = false
  for (const item of items) {
    if (item.replyTo) continue
    const linked = item.run ? runs.find((r) => r.run === item.run) : undefined
    const mine = item.from === 'user'
    const automation = item.from === 'automation'
    const late = busy && (mine || automation) && !item.phase
    if (item.phase === 'claimed' || item.phase === 'submitting' || ((mine || automation) && !item.phase)) busy = true
    const label =
      item.from === 'work'
        ? 'Work'
        : item.from === 'leader'
          ? 'Leader question'
          : item.from === 'result'
            ? 'Work result'
            : ''
    const held = item.phase === 'uncertain' || item.phase === 'mismatch'
    const head =
      item.from === 'report'
        ? 'Automation result · ' + item.reportedFrom?.slice(-8)
        : automation
          ? (item.scheduled ? 'Scheduled automation · ' : 'Automation · ') +
            (held ? 'reply unconfirmed' : (item.phase ?? 'queued'))
          : label
            ? label +
              ' · ' +
              (linked?.name ?? item.run ?? 'Removed Run') +
              (item.question && linked?.questions.some((q) => q.id === item.question) ? ' · /answer' : '')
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
      body:
        item.from === 'work' && linked
          ? linked.objective + '\n' + progress(linked)
          : item.from === 'result' || item.workResult
            ? resultText(item)
            : (item.body ?? ''),
      images: item.images,
      markdown: !mine && !automation && !label && item.from !== 'report',
      error: held,
    })
    const reply = replies.get(item.id)
    if (reply)
      blocks.push({
        id: reply.id,
        head: reply.proposal ? 'Proposed work · /work to review' : '',
        body: reply.body ?? '',
        markdown: true,
      })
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
  let version: string | undefined
  let timer: NodeJS.Timeout | undefined
  function poll() {
    clearTimeout(timer)
    if (
      disposed ||
      screen.disconnected ||
      (saved.workMode !== 'workers' && !screen.items.some((item) => item.from === 'work' && item.run))
    )
      return
    timer = setTimeout(async () => {
      const current = revision
      try {
        const update = await client.linked(id, version)
        if (!disposed && current === revision && update.runs) await reload()
      } catch (error) {
        if (current === revision && !screen.disconnected) problem(error)
      } finally {
        poll()
      }
    }, 1500)
    timer.unref()
  }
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
  async function loadHistory(
    current: number,
    withWork = saved.workMode === 'workers' || version !== undefined,
  ): Promise<void> {
    // Observe the Run version first so a result arriving during pagination
    // always invalidates this view on the next poll.
    const linked = withWork ? await client.linked(id) : undefined
    if (disposed || current !== revision) return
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
    if (!withWork && items.some((item) => item.from === 'work' && item.run)) return loadHistory(current, true)
    const held = items.some((i) => i.phase === 'uncertain' || i.phase === 'mismatch')
      ? (await client.list()).held.find((h) => h.conversation === id)
      : undefined
    if (disposed || current !== revision) return
    pending = held?.attempt
    screen.items = items
    version = linked?.version
    screen.blocks = transcript(items, linked?.runs ?? [])
    poll()
    read = unread
      ? items.findLast(
          (i) =>
            i.from === 'agent' ||
            i.from === 'report' ||
            (i.from === 'leader' && i.question) ||
            (i.from === 'result' && i.audit),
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
      clearTimeout(timer)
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
    workMode: saved.workMode ?? 'self',
    get queued(): boolean {
      return (
        !paused &&
        !pending &&
        screen.items.some((i) => (i.from === 'user' || i.from === 'automation') && (!i.phase || i.phase === 'claimed'))
      )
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
      clearTimeout(timer)
      connection?.detach()
    },
  }
  return screen
}
