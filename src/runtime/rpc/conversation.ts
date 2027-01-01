import { originId } from '../../store/db/workspaces/access.ts'
import { encodeImages } from './protocol.ts'
import type { DraftImage } from '../../store/images.ts'
import { randomUUID } from 'node:crypto'
import { publicationRepo } from '../../integrations/github.ts'
import { cleanEnv } from '../../agents/stream.ts'
import { need } from '../../governance/git.ts'
import { conversationBinding, savedRoute } from '../conversations/conversation.ts'
import type { AutomationDestination, conversations, ConversationOptions } from '../../store/db/conversations.ts'
import { checkStart, checkSandbox } from '../../agents/doctor.ts'
import { validateSchedule, type Schedule } from '../../store/db/automation-schedules.ts'
import { workspace, workspaceHead } from '../../store/workspace.ts'
import type { Fields, Route, WorkPublication } from '../../types.ts'
import { UncertainDelivery, callRuntime } from './client.ts'
import type { ConversationArgs } from './arguments.ts'
import type { TurnEnd } from '../conversations/conversation-host.ts'
import { applyUpdate, endTurn, type LiveStreamState, restingStream } from '../agent-session/live-stream.ts'
import type { ConversationUpdate } from './methods/conversation.ts'
import { sessionChannel } from './session.ts'

type Store = ReturnType<typeof conversations>
type Receipt = ReturnType<Store['send']>

/** A person's side of the conversations in one workspace. The Runtime owns their turns. */
export function conversationClient(ws: ReturnType<typeof workspace>, vendors?: string) {
  const expectedOrigin = originId(ws)
  const role = process.env.FLEET_ROLE
  const turn = process.env.FLEET_TURN
  async function call(args: ConversationArgs, wakeEnv?: NodeJS.ProcessEnv) {
    const submit = () => callRuntime({ method: 'conversation', workspace: ws, role, turn, wakeEnv, args })
    try {
      return (await submit()).value
    } catch (error) {
      // These mutations have durable caller-wide receipts. Reconcile a lost
      // response once with the identical request, including the approved base.
      if (
        !(error instanceof UncertainDelivery) ||
        (args.op !== 'startWork' && args.op !== 'followWork' && args.op !== 'runAutomation')
      )
        throw error
      return (await submit()).value
    }
  }
  async function list() {
    return (await call({ op: 'list' })) as { conversations: ReturnType<Store['list']>; held: ReturnType<Store['held']> }
  }
  // A conversation never changes its agent. Where that agent keeps sessions depends on this process's
  // environment, which the Runtime does not share, so each request that may start a turn says where.
  const routes = new Map<string, string>()
  async function storage(conversation: string) {
    let route = routes.get(conversation)
    if (!route) {
      const saved = (await call({ op: 'binding', conversation })) as ReturnType<Store['binding']>
      need(saved.route, 'Unknown conversation')
      route = saved.route
      routes.set(conversation, route)
    }
    return conversationBinding(savedRoute(route)).storage
  }
  return {
    list,
    async mode(mode: import('../../store/settings.ts').WorkMode, agent?: Route) {
      await call({ op: 'mode', mode, agent })
    },
    async automations(conversation: string) {
      return (await call({ op: 'automations', conversation, storage: await storage(conversation) })) as ReturnType<
        Store['automations']
      >
    },
    schedulePlan(minutes: number, check?: Schedule['check']): Schedule {
      const spec = check === undefined ? { minutes } : { minutes, check, base: workspaceHead(ws) }
      validateSchedule(spec)
      return spec
    },
    async scheduleAutomation(conversation: string, automation: string, schedule: Schedule, previous?: string) {
      await call(
        {
          op: 'scheduleAutomation',
          conversation,
          automation,
          schedule,
          previous,
          vendors,
          storage: await storage(conversation),
        },
        cleanEnv(),
      )
    },
    async pauseSchedule(conversation: string, automation: string, generation: string) {
      await call({ op: 'pauseSchedule', conversation, automation, generation, storage: await storage(conversation) })
    },
    async retryReports(conversation: string, automation: string) {
      return (await call({
        op: 'retryReports',
        conversation,
        automation,
        storage: await storage(conversation),
      })) as number
    },
    async saveAutomation(
      conversation: string,
      instruction: string,
      destination: AutomationDestination,
      resultChat?: string,
      workBase?: string,
      publication?: WorkPublication,
    ) {
      return (await call({
        op: 'saveAutomation',
        workBase,
        publication,
        resultChat,
        conversation,
        instruction,
        destination,
        vendors,
        storage: await storage(conversation),
      })) as string
    },
    publication(mode: WorkPublication['mode']) {
      return { mode, repo: publicationRepo(ws.root) }
    },
    workBase() {
      return workspaceHead(ws)
    },
    async runAutomation(conversation: string, automation: string, request: string = randomUUID()) {
      return (await call(
        { op: 'runAutomation', conversation, automation, request, vendors, storage: await storage(conversation) },
        cleanEnv(),
      )) as Receipt & { run?: string }
    },
    async revokeAutomation(conversation: string, automation: string) {
      await call({ op: 'revokeAutomation', conversation, automation, storage: await storage(conversation) })
    },
    async workPlan(conversation: string, request: string = randomUUID()) {
      const { base, agent } = (await call({
        op: 'workPlan',
        conversation,
        request,
        storage: await storage(conversation),
      })) as { base: string; agent: Route }
      checkStart(ws.root, agent, false)
      return { base, request, agent, root: ws.root, conversation }
    },
    async startWork(
      { conversation, base, request }: { conversation: string; base: string; request: string },
      goal: string,
    ) {
      return (await call(
        { op: 'startWork', conversation, base, request, goal, vendors, storage: await storage(conversation) },
        cleanEnv(),
      )) as { run: string; duplicate: boolean }
    },
    async linked(conversation: string, previous?: string) {
      return (await call({ op: 'linked', conversation, previous, storage: await storage(conversation) })) as ReturnType<
        Store['linked']
      >
    },
    async followWork(
      conversation: string,
      target: { run: string; transferId: string | null },
      body: string,
      question?: string,
      request: string = randomUUID(),
    ) {
      return (await call(
        {
          op: 'followWork',
          conversation,
          request,
          run: target.run,
          transferId: target.transferId,
          body,
          question,
          storage: await storage(conversation),
        },
        cleanEnv(),
      )) as { run: string; message: string }
    },
    async summary(conversation: string) {
      return (await call({ op: 'summary', conversation })) as ReturnType<Store['list']>[number] | undefined
    },
    async rename(conversation: string, title: string) {
      return (await call({ op: 'rename', conversation, title })) as string
    },
    async history(conversation: string, before?: string, limit?: number) {
      return (await call({ op: 'history', conversation, before, limit })) as {
        items: NonNullable<ReturnType<Store['history']>>
        unread?: string
      }
    },
    /** Send a message. Without a conversation it starts one with this agent. A lost reply is retried under the same request. */
    async send(
      body: string,
      target: { conversation: string } | { agent: Route; options?: ConversationOptions },
      request: string = randomUUID(),
      images?: DraftImage[],
    ) {
      // Only a new conversation chooses a workspace. Follow-ups use its checked directory
      // identity and native binding without running Git on the editor's event loop.
      if ('agent' in target) {
        originId(workspace(ws.root), expectedOrigin)
        checkSandbox(ws.root, target.agent, target.options?.permissions === 'auto')
      }
      const to =
        'agent' in target
          ? { binding: conversationBinding(target.agent), options: target.options, expectedOrigin }
          : { ...target, storage: await storage(target.conversation) }
      return (await call(
        { op: 'send', vendors, ...to, request, body, images: encodeImages(images) },
        cleanEnv(),
      )) as Receipt
    },
    async markRead(conversation: string, item: string) {
      await call({ op: 'markRead', conversation, item })
    },
    /** Give up a turn whose reply was never confirmed. Nothing is sent again. */
    async abandon(conversation: string, attempt: string) {
      await call({ op: 'abandon', conversation, attempt, storage: await storage(conversation) }, cleanEnv())
    },
    /** Stop the reply in progress. The turn ends without one, and what waits behind it starts. False if none ran. */
    async stop(conversation: string, attempt: string) {
      return (await call({ op: 'stop', conversation, attempt })) as boolean
    },
    /** True means forwarded to the host. A tool may still withdraw the request before it arrives. */
    async answer(conversation: string, attempt: string, request: string, choice: number) {
      return (await call({
        op: 'answer',
        conversation,
        attempt,
        request,
        choice,
        storage: await storage(conversation),
      })) as boolean
    },
    /** Let a conversation that a restore paused run again. */
    async resume(conversation: string) {
      await call({ op: 'resume', conversation, storage: await storage(conversation) }, cleanEnv())
    },
    /** Follow the turn in progress. Detaching leaves the turn running. `gone` settles only if the host leaves first. */
    async watch(conversation: string, onChange: (stream: LiveStreamState, ended?: TurnEnd) => void) {
      const stream = restingStream()
      const from = await storage(conversation)
      const channel = sessionChannel(
        { method: 'conversationStream', root: ws.root, conversation, storage: from, env: cleanEnv(), role, turn },
        (update: Fields) => {
          const event = update as ConversationUpdate
          if ('stream' in event) applyUpdate(stream, event.stream)
          else endTurn(stream)
          onChange(stream, 'stream' in event ? undefined : event)
        },
      )
      return { stream, admitted: channel.admitted, gone: channel.done, detach: channel.detach }
    },
  }
}
