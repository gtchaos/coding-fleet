import type { ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import type { Socket } from 'node:net'
import { need, text } from '../../../governance/git.ts'
import { chatHost, savedRoute } from '../../../orchestration/chat.ts'
import type { ChatEvent } from '../../../orchestration/chat-host.ts'
import { conversations } from '../../../store/db/conversations.ts'
import { workspace } from '../../../store/workspace.ts'
import type { Route } from '../../../types.ts'
import { startHost } from '../../jobs/scheduler.ts'
import type { ChatStreamRequest, RuntimeRequest, RuntimeResult } from '../protocol.ts'

/** The person at this profile. A paired phone or a rule will be a different owner. */
const localOwner = 'owner'

/** What a viewer hears about the turn in progress. */
export type ChatUpdate =
  { working: boolean; text: string } | { append: string } | { settled: string } | { failed: string }

/** One host per conversation, shared by everyone who watches it. It keeps the reply so far for a late viewer. */
interface Hosted {
  child: ChildProcess
  ready: Promise<unknown>
  exited: Promise<unknown>
  viewers: Set<(update: ChatUpdate) => void>
  working: boolean
  text: string
  wakes: number
  answered: number
}
const hosts = new Map<string, Hosted>()
/** A host that was let go still has its session until it exits. Its successor waits for that. */
const closing = new Map<string, Promise<unknown>>()

async function hostFor(root: string, conversation: string, env: NodeJS.ProcessEnv) {
  await closing.get(conversation)
  const running = hosts.get(conversation)
  if (running) return running
  const child = startHost('./orchestration/chat-host', root, env, [root, localOwner, conversation])
  const exited = once(child, 'exit').catch(() => {})
  const hosted: Hosted = {
    child,
    ready: Promise.race([once(child, 'message'), exited]),
    exited,
    viewers: new Set(),
    working: false,
    text: '',
    wakes: 0,
    answered: 0,
  }
  hosts.set(conversation, hosted)
  const tell = (update: ChatUpdate) => {
    for (const viewer of hosted.viewers) viewer(update)
  }
  child.on('message', (event: ChatEvent) => {
    if ('working' in event) {
      hosted.working = true
      hosted.text = ''
      tell({ working: true, text: '' })
    } else if ('delta' in event) {
      hosted.text += event.delta
      tell({ append: event.delta })
    } else if ('settled' in event || 'failed' in event) {
      hosted.text = ''
      tell(event)
    } else if ('idle' in event) {
      hosted.working = false
      hosted.answered = event.idle
      tell({ working: false, text: '' })
      letGo(conversation, hosted)
    }
  })
  void exited.then(() => {
    if (hosts.get(conversation) === hosted) hosts.delete(conversation)
  })
  return hosted
}

function wake(hosted: Hosted) {
  const number = ++hosted.wakes
  void hosted.ready.then(() => {
    if (hosted.child.connected) hosted.child.send(number, () => {})
  })
}

/** An idle host nobody watches gives its session back. One with work goes on, and is asked again when it is done. */
function letGo(conversation: string, hosted: Hosted) {
  if (hosted.viewers.size || hosted.working || hosted.answered < hosted.wakes) return
  if (hosts.get(conversation) !== hosted) return
  hosts.delete(conversation)
  const gone = hosted.exited.finally(() => {
    if (closing.get(conversation) === gone) closing.delete(conversation)
  })
  closing.set(conversation, gone)
  void hosted.ready.then(() => {
    if (hosted.child.connected) hosted.child.disconnect()
  })
}

/** Everything a person asks of a conversation. A send is saved first, then its host is woken, watched or not. */
export async function chatRequest({ workspace: ws, args: a }: RuntimeRequest, env?: NodeJS.ProcessEnv) {
  const store = conversations(ws, localOwner)
  const result = (value: unknown): RuntimeResult => ({ value })
  switch (a.op) {
    case 'list':
      return result({ conversations: store.list(), held: store.held() })
    case 'history':
      return result({
        items: store.history(a.conversation, a.before, a.limit),
        unread: store.firstUnread(a.conversation),
      })
    case 'markRead':
      return result(store.markRead(a.conversation, a.item))
    case 'abandon':
      return result(store.abandon({ conversation: a.conversation, attempt: a.attempt }))
    case 'resume':
      return result(store.resume(a.conversation))
    case 'send': {
      need(env, 'Missing caller environment')
      // The first message names the agent. Every later one goes to the route the conversation already has.
      const route = store.list().find((item) => item.conversation === a.conversation)?.route
      need(a.conversation === undefined ? text(a.agent?.tool) : route, 'Unknown conversation or agent')
      const agent: Route = route ? savedRoute(route) : a.agent
      const send = { conversation: a.conversation, request: a.request, body: a.body }
      const receipt = chatHost(ws, localOwner, agent).send(send)
      wake(await hostFor(ws.root, receipt.conversation, env))
      return result(receipt)
    }
    default:
      throw Error('Unknown conversation request')
  }
}

/** Watch one conversation's turn in progress. Leaving ends only the view: the host finishes what was asked. */
export async function serveChat(request: ChatStreamRequest, peer: Socket, id: unknown, signal: AbortSignal) {
  const { root, conversation, env } = request
  need(!env.FLEET_ROLE && text(root) && text(conversation), 'Only a user can watch a conversation')
  const ws = workspace(root)
  const known = conversations(ws, localOwner)
    .list()
    .some((item) => item.conversation === conversation)
  need(known, 'Unknown conversation')
  const hosted = await hostFor(ws.root, conversation, env)
  const view = (update: ChatUpdate) => {
    if (!peer.writable || signal.aborted) return
    // Bound a stalled observer independently of the agent's turn.
    if (peer.writableLength > 4 * 1024 * 1024) return peer.destroy()
    peer.write(JSON.stringify({ id, event: update }) + '\n')
  }
  if (!signal.aborted) {
    hosted.viewers.add(view)
    peer.write(JSON.stringify({ id, ready: true }) + '\n')
    view({ working: hosted.working, text: hosted.text })
    // Whatever was queued while nobody hosted this conversation starts now.
    wake(hosted)
    await Promise.race([hosted.exited, once(signal, 'abort')])
    hosted.viewers.delete(view)
  }
  letGo(conversation, hosted)
  return { value: null }
}
