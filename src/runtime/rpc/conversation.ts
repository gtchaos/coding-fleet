import { randomUUID } from 'node:crypto'
import { cleanEnv } from '../../agents/stream.ts'
import { need } from '../../governance/git.ts'
import { conversationBinding, savedRoute } from '../../orchestration/conversation.ts'
import type { conversations } from '../../store/db/conversations.ts'
import type { workspace } from '../../store/workspace.ts'
import type { Fields, Route } from '../../types.ts'
import { callRuntime } from './client.ts'
import type { ConversationArgs } from './arguments.ts'
import type { ConversationUpdate } from './methods/conversation.ts'
import { sessionChannel } from './session.ts'

type Store = ReturnType<typeof conversations>
type Receipt = ReturnType<Store['send']>

/** How a turn ended: with the saved reply's item, stopped by the owner, or with a failure to show. */
export type TurnEnd = Exclude<ConversationUpdate, { working: boolean } | { append: string }>

/** The reply a conversation's agent is writing now, as far as it has come. */
export interface ConversationStream {
  working: boolean
  text: string
}

/** A person's side of the conversations in one workspace. The Runtime owns their turns. */
export function conversationClient(ws: ReturnType<typeof workspace>) {
  const role = process.env.FLEET_ROLE
  const turn = process.env.FLEET_TURN
  async function call(args: ConversationArgs, wakeEnv?: NodeJS.ProcessEnv) {
    return (await callRuntime({ method: 'conversation', workspace: ws, role, turn, wakeEnv, args })).value
  }
  async function list() {
    return (await call({ op: 'list' })) as { conversations: ReturnType<Store['list']>; held: ReturnType<Store['held']> }
  }
  // A conversation never changes its agent. Where that agent keeps sessions depends on this process's
  // environment, which the Runtime does not share, so each request that may start a turn says where.
  const routes = new Map<string, string>()
  async function storage(conversation: string) {
    if (!routes.has(conversation))
      for (const saved of (await list()).conversations) if (saved.route) routes.set(saved.conversation, saved.route)
    const route = routes.get(conversation)
    need(route, 'Unknown conversation')
    return conversationBinding(savedRoute(route)).storage
  }
  return {
    list,
    async history(conversation: string, before?: string, limit?: number) {
      return (await call({ op: 'history', conversation, before, limit })) as {
        items: NonNullable<ReturnType<Store['history']>>
        unread?: string
      }
    },
    /** Send a message. Without a conversation it starts one with this agent. A lost reply is retried under the same request. */
    async send(body: string, target: { conversation: string } | { agent: Route }, request: string = randomUUID()) {
      const to =
        'agent' in target
          ? { binding: conversationBinding(target.agent) }
          : { ...target, storage: await storage(target.conversation) }
      return (await call({ op: 'send', ...to, request, body }, cleanEnv())) as Receipt
    },
    async markRead(conversation: string, item: string) {
      await call({ op: 'markRead', conversation, item })
    },
    /** Give up a turn whose reply was never confirmed. Nothing is sent again. */
    async abandon(conversation: string, attempt: string) {
      await call({ op: 'abandon', conversation, attempt, storage: await storage(conversation) }, cleanEnv())
    },
    /** Stop the reply in progress. The turn ends without one, and what waits behind it starts. False if none ran. */
    async stop(conversation: string) {
      return (await call({ op: 'stop', conversation })) as boolean
    },
    /** Let a conversation that a restore paused run again. */
    async resume(conversation: string) {
      await call({ op: 'resume', conversation, storage: await storage(conversation) }, cleanEnv())
    },
    /** Follow the turn in progress. Detaching leaves the turn running. `gone` settles only if the host leaves first. */
    async watch(conversation: string, onChange: (stream: ConversationStream, ended?: TurnEnd) => void) {
      const stream: ConversationStream = { working: false, text: '' }
      const from = await storage(conversation)
      const channel = sessionChannel(
        { method: 'conversationStream', root: ws.root, conversation, storage: from, env: cleanEnv(), role, turn },
        (update: Fields) => {
          const event = update as ConversationUpdate
          if ('append' in event) stream.text += event.append
          else if ('working' in event) Object.assign(stream, event)
          else stream.text = ''
          onChange(stream, 'working' in event || 'append' in event ? undefined : event)
        },
      )
      return { stream, admitted: channel.admitted, gone: channel.done, detach: channel.detach }
    },
  }
}
