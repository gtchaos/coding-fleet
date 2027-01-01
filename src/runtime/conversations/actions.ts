import { canSend } from './access.ts'
import { requireWorkers } from '../../agents/live.ts'
import { update } from '../../store/settings.ts'
import { stateAccess } from '../../agents/doctor.ts'
import { vendorList } from '../../agents/agents.ts'
import { adapters } from '../../agents/adapters.ts'
import { need, text } from '../../governance/git.ts'
import { savedRoute, otherStorage, type conversationBinding } from './conversation.ts'
import { conversations, type ConversationOptions } from '../../store/db/conversations.ts'
import type { DraftImage } from '../../store/images.ts'
import type { Route } from '../../types.ts'
import { withWriteSlot } from '../../store/lock.ts'
import { runDirectory } from '../../store/db/runs/run-store.ts'
import { requireProject, workspaceHead, type workspace } from '../../store/workspace.ts'

export const localOwner = 'owner'
export type Bound = { conversation: string; storage: string }
export type ConversationAction<Image = DraftImage> =
  | { op: 'mode'; mode: import('../../store/settings.ts').WorkMode; agent?: Route }
  | ({ op: 'workPlan'; request: string } & Bound)
  | ({ op: 'startWork'; request: string; goal: string; base: string; vendors?: string } & Bound)
  | ({
      op: 'followWork'
      run: string
      request: string
      transferId: string | null
      question?: string
      body: string
    } & Bound)
  | ({ op: 'linked'; previous?: string } & Bound)
  | { op: 'rename'; conversation: string; title: string }
  | { op: 'binding' | 'summary'; conversation: string }
  | { op: 'list' }
  | { op: 'history'; conversation: string; before?: string; limit?: number }
  | { op: 'markRead'; conversation: string; item: string }
  | ({ op: 'abandon'; attempt: string } & Bound)
  | ({ op: 'resume' } & Bound)
  | ({
      op: 'send'
      expectedOrigin?: string
      vendors?: string
      options?: ConversationOptions
      request: string
      body: string
      images?: Image[]
    } & (
      | { binding: ReturnType<typeof conversationBinding>; conversation?: never; storage?: never }
      | (Bound & { binding?: never })
    ))

/** The conversation as saved, for a caller whose agent keeps sessions where this conversation's are.
 *  A host runs in its caller's environment, so one started from anywhere else could not reach them. */
export function bound(store: ReturnType<typeof conversations>, conversation: unknown, storage: unknown) {
  const saved = store.binding(conversation)
  need(storage === saved.storage, otherStorage)
  return saved
}

export async function applyConversation(
  ws: ReturnType<typeof workspace>,
  a: ConversationAction,
  signal: AbortSignal,
  remote?: import('../../devices/source.ts').RemoteSource,
) {
  const store = conversations(ws, localOwner)
  switch (a.op) {
    case 'mode': {
      need(a.mode === 'self' || a.mode === 'workers', 'Invalid work mode')
      if (a.mode === 'workers') {
        requireWorkers(a.agent)
        requireProject(ws)
      }
      update((profile) => {
        profile.workMode = a.mode
      })
      return { value: a.mode }
    }
    case 'linked': {
      bound(store, a.conversation, a.storage)
      const snapshot = store.linked(a.conversation, a.previous)
      return { value: snapshot }
    }
    case 'workPlan': {
      const saved = bound(store, a.conversation, a.storage)
      need(saved.route, 'Unknown agent')
      requireProject(ws)
      const base = workspaceHead(ws)
      store.origin(a.conversation, a.request, base)
      return { value: { base, agent: savedRoute(saved.route) } }
    }
    case 'startWork':
    case 'followWork': {
      const saved = bound(store, a.conversation, a.storage)
      need(saved.route, 'Unknown agent')
      const agent = savedRoute(saved.route)
      need(agent.tool !== 'native' && Object.hasOwn(adapters, agent.tool), 'Unknown agent')
      const { startWork, followWork } = await import('../orchestration/leader.ts')
      if (a.op === 'followWork') {
        store.follow(a.conversation, a.run, a.request)
        const dir = runDirectory(ws, a.run)
        const value = await withWriteSlot(dir, () => followWork(ws.root, localOwner, a), signal)
        return { value, runId: value.run, wake: dir }
      }
      const value = await startWork(
        ws.root,
        localOwner,
        { ...a, agent: agent.tool },
        {
          home: ws.home,
          agent,
          vendors: a.vendors,
          authorize: () => bound(store, a.conversation, a.storage),
        },
      )
      store.follow(a.conversation, value.run, a.request)
      return { value, runId: value.run, wake: runDirectory(ws, value.run) }
    }
    case 'rename':
      return { value: store.rename(a.conversation, a.title) }
    case 'summary':
      need(text(a.conversation), 'Unknown conversation')
      return { value: store.list(a.conversation)[0] }
    case 'binding':
      return { value: store.binding(a.conversation) }
    case 'list':
      return { value: { conversations: store.list(), held: store.held() } }
    case 'history':
      return {
        value: {
          items: store.history(a.conversation, a.before, a.limit),
          unread: store.firstUnread(a.conversation),
        },
      }
    case 'markRead':
      return { value: store.markRead(a.conversation, a.item) }
    case 'abandon':
      bound(store, a.conversation, a.storage)
      store.abandon({ conversation: a.conversation, attempt: a.attempt })
      return { value: null, rouse: a.conversation }
    case 'resume':
      bound(store, a.conversation, a.storage)
      store.resume(a.conversation)
      return { value: null, rouse: a.conversation }
    case 'send': {
      const access = stateAccess(ws.home)
      need(access === 'ok', access + '. Run fleet doctor.')
      // The first message binds the conversation to the caller's agent and to where that agent keeps sessions.
      // Both depend on the caller's environment. Every later message goes where the conversation is bound.
      const binding = a.conversation === undefined ? a.binding : bound(store, a.conversation, a.storage)
      need(text(binding?.route) && text(binding?.storage), 'Unknown agent')
      const agent = savedRoute(binding.route)
      need(Object.hasOwn(adapters, agent.tool), 'Unknown agent')
      if (a.options?.workMode === 'workers') {
        requireWorkers(agent)
        need(
          ws.repository && workspaceHead(ws),
          'Workers needs a committed Git base. Choose /mode self to edit in a folder.',
        )
        requireProject(ws)
      }
      const allowed = vendorList(a.vendors)
      need(!allowed.length || allowed.includes(agent.vendor), 'Agent outside authorized vendors')
      const receipt = conversations(
        ws,
        localOwner,
        { route: binding.route, storage: binding.storage },
        {
          check: (source, execution) => (canSend(source, agent, execution) ? 'allowed' : 'unavailable'),
        },
      ).send(
        {
          conversation: a.conversation,
          request: a.request,
          body: a.body,
          images: a.images,
          options: a.options,
          expectedOrigin: a.expectedOrigin,
        },
        remote,
      )
      return { value: receipt, rouse: receipt.conversation }
    }
    default:
      throw Error('Unknown conversation request')
  }
}
