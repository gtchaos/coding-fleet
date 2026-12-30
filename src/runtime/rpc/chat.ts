import { randomUUID } from 'node:crypto'
import { cleanEnv } from '../../agents/stream.ts'
import { chatBinding } from '../../orchestration/chat.ts'
import type { conversations } from '../../store/db/conversations.ts'
import type { workspace } from '../../store/workspace.ts'
import type { Fields, Route } from '../../types.ts'
import { callRuntime } from './client.ts'
import type { ChatUpdate } from './methods/chat.ts'
import { sessionChannel } from './session.ts'

type Store = ReturnType<typeof conversations>
type Receipt = ReturnType<Store['send']>

/** The reply a conversation's agent is writing now, as far as it has come. */
export interface ChatStream {
  working: boolean
  text: string
}

/** A person's side of the conversations in one workspace. The Runtime owns their turns. */
export function chatClient(ws: ReturnType<typeof workspace>) {
  const role = process.env.FLEET_ROLE
  const turn = process.env.FLEET_TURN
  async function call(op: string, args: Fields = {}, wakeEnv?: NodeJS.ProcessEnv) {
    return (await callRuntime({ method: 'conversation', workspace: ws, role, turn, wakeEnv, args: { ...args, op } }))
      .value
  }
  return {
    async list() {
      return (await call('list')) as { conversations: ReturnType<Store['list']>; held: ReturnType<Store['held']> }
    },
    async history(conversation: string, before?: string, limit?: number) {
      return (await call('history', { conversation, before, limit })) as {
        items: NonNullable<ReturnType<Store['history']>>
        unread?: string
      }
    },
    /** Send a message. Without a conversation it starts one with this agent. A lost reply is retried under the same request. */
    async send(body: string, target: { conversation: string } | { agent: Route }, request: string = randomUUID()) {
      // Where an agent keeps its sessions depends on this process's environment. The Runtime has another.
      const to = 'agent' in target ? { binding: chatBinding(target.agent) } : target
      return (await call('send', { ...to, request, body }, cleanEnv())) as Receipt
    },
    async markRead(conversation: string, item: string) {
      await call('markRead', { conversation, item })
    },
    /** Give up a turn whose reply was never confirmed. Nothing is sent again. */
    async abandon(conversation: string, attempt: string) {
      await call('abandon', { conversation, attempt }, cleanEnv())
    },
    /** Let a conversation that a restore paused run again. */
    async resume(conversation: string) {
      await call('resume', { conversation }, cleanEnv())
    },
    /** Follow the turn in progress. Detaching leaves the turn running. `gone` settles only if the host leaves first. */
    watch(conversation: string, onChange: (stream: ChatStream, settled?: string, failed?: string) => void) {
      const stream: ChatStream = { working: false, text: '' }
      const channel = sessionChannel(
        { method: 'conversationStream', root: ws.root, conversation, env: cleanEnv(), role, turn },
        (update: Fields) => {
          const event = update as ChatUpdate
          if ('append' in event) stream.text += event.append
          else if ('working' in event) Object.assign(stream, event)
          else stream.text = ''
          onChange(stream, 'settled' in event ? event.settled : undefined, 'failed' in event ? event.failed : undefined)
        },
      )
      return { stream, admitted: channel.admitted, gone: channel.done, detach: channel.detach }
    },
  }
}
