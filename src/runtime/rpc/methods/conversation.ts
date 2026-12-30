import type { ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import { publicationRepo } from '../../../integrations/github.ts'
import { npmBuild } from '../../../paths.ts'
import { endpoint } from '../endpoint.ts'
import type { Socket } from 'node:net'
import { requireWorkers } from '../../../agents/live.ts'
import { update } from '../../../store/settings.ts'
import { stateAccess } from '../../../agents/doctor.ts'
import { vendorList } from '../../../agents/agents.ts'
import { adapters } from '../../../agents/adapters.ts'
import { need, text } from '../../../governance/git.ts'
import { savedRoute } from '../../../orchestration/conversation.ts'
import { type ConversationEvent, otherStorage, type TurnEnd } from '../../../orchestration/conversation-host.ts'
import {
  answersPermission,
  applyUpdate,
  endTurn,
  type LiveStreamState,
  restingStream,
  type StreamUpdate,
} from '../../../orchestration/live-stream.ts'
import { conversations } from '../../../store/db/conversations.ts'
import path from 'node:path'
import { withWriteSlot } from '../../../store/lock.ts'
import { id } from '../../../store/store.ts'
import { requireProject, workspaceHead, workspace } from '../../../store/workspace.ts'
import { hostSchedule, online, stopSchedule } from '../../jobs/automations.ts'
import { randomUUID } from 'node:crypto'
import { ensureWake } from '../../jobs/wake.ts'
import { launchWork, checkWorkspace } from '../../../orchestration/automation.ts'
import { startHost } from '../../jobs/scheduler.ts'
import { images } from '../protocol.ts'
import type { ConversationStreamRequest, RuntimeRequest, RuntimeResult } from '../protocol.ts'

/** The person at this profile. A paired phone or a rule will be a different owner. */
export const localOwner = 'owner'

/** What a viewer hears: the turn in progress as far as it has come, or how a turn ended. */
export type ConversationUpdate = { stream: StreamUpdate } | TurnEnd

interface Viewer {
  hear(update: ConversationUpdate): void
  /** The conversation has no host any more. An error says it could not have one. */
  end(error?: Error): void
}

/** One host per conversation, shared by everyone who watches it. It keeps the turn so far for a late viewer. */
interface Hosted {
  child: ChildProcess
  /** It started and accepted its conversation. Commands wait for that. */
  ready: boolean
  viewers: Set<Viewer>
  stream: LiveStreamState
  answeredPermission?: string
  /** Wakes sent, and the last one the host has dealt with. */
  wakes: number
  answered: number
  /** Asked to leave. It stays if input arrived meanwhile. */
  leaving: boolean
  /** It took over from a host that went away, and has not finished anything yet. */
  unproven: boolean
}
const hosts = new Map<string, Hosted>()

let cacheDirectory: string | undefined
function compileCache(env: NodeJS.ProcessEnv) {
  if (npmBuild || env.NODE_COMPILE_CACHE !== undefined || env.NODE_DISABLE_COMPILE_CACHE) return
  if (cacheDirectory) return cacheDirectory
  // Reuse compilation only across this Runtime's TypeScript hosts. A new
  // owner never trusts a directory left by a killed predecessor.
  try {
    const dir = fs.mkdtempSync(path.join(endpoint().dir, 'conversation-compile-'))
    // Remove it before the Runtime releases its socket directory.
    process.prependOnceListener('exit', () => {
      try {
        fs.rmSync(dir, { recursive: true, force: true })
      } catch {
        /* Cache cleanup must not block shutdown. */
      }
    })
    cacheDirectory = dir
    return dir
  } catch {
    return
  }
}

function start(root: string, conversation: string, env: NodeJS.ProcessEnv, previous?: Hosted) {
  const args = [root, localOwner, conversation]
  const cache = compileCache(env)
  // Keep the original caller environment for a successor after a host crash.
  const hostEnv = cache ? { ...env, NODE_COMPILE_CACHE: cache } : env
  if (cache) args.push('--runtime-compile-cache')
  const child = startHost('./orchestration/conversation-host', root, hostEnv, args)
  const hosted: Hosted = {
    child,
    ready: false,
    viewers: previous?.viewers ?? new Set(),
    stream: restingStream(),
    wakes: 0,
    answered: 0,
    leaving: false,
    unproven: !!previous,
  }
  hosts.set(conversation, hosted)
  const tell = (update: ConversationUpdate) => {
    for (const viewer of hosted.viewers) viewer.hear(update)
  }
  // No turn is in progress any more, and every viewer shows that.
  function rest() {
    endTurn(hosted.stream)
    tell({ stream: restingStream() })
  }
  let refusal: string | undefined
  child.on('message', (event: ConversationEvent) => {
    if ('ready' in event) {
      hosted.ready = true
      if (hosted.wakes) child.send(hosted.wakes, () => {})
      else letGo(hosted)
    } else if ('refused' in event) refusal = event.refused
    else if ('stream' in event) {
      hosted.leaving = false
      applyUpdate(hosted.stream, event.stream)
      tell(event)
    } else if ('settled' in event || 'stopped' in event || 'failed' in event) {
      endTurn(hosted.stream)
      tell(event)
    } else if ('idle' in event) {
      hosted.unproven = false
      hosted.answered = event.idle
      rest()
      letGo(hosted)
    }
  })
  let over = false
  const gone = (code: number | null) => {
    if (over) return
    over = true
    if (hosts.get(conversation) === hosted) hosts.delete(conversation)
    const owed = hosted.stream.streaming || hosted.answered < hosted.wakes
    // A host that leaves just as someone arrives, or dies in the middle of a turn, gets one successor.
    // The successor finds what the dead one left: it holds a turn that may have been sent and runs what is queued.
    if (hosted.ready && !hosted.unproven && (hosted.viewers.size || owed)) {
      if (hosted.stream.streaming) {
        tell({ failed: 'The chat host stopped during this reply. Check the turn before sending again.' })
        rest()
      }
      wake(start(root, conversation, env, hosted))
      return
    }
    const failure = refusal ?? (code === 0 && hosted.ready ? undefined : 'Chat host unavailable. Open the chat again.')
    for (const viewer of hosted.viewers) viewer.end(failure === undefined ? undefined : Error(failure))
  }
  child.once('exit', gone)
  // A host that could not be started has no exit.
  child.once('error', () => gone(null))
  return hosted
}

function wake(hosted: Hosted) {
  const number = ++hosted.wakes
  if (hosted.ready && hosted.child.connected) hosted.child.send(number, () => {})
}

/** An idle host nobody watches gives its session back. One with work goes on, and is asked again when it is done. */
function letGo(hosted: Hosted) {
  const owed = hosted.stream.streaming || hosted.answered < hosted.wakes
  if (!hosted.ready || hosted.leaving || hosted.viewers.size || owed) return
  hosted.leaving = true
  if (hosted.child.connected) hosted.child.send('leave', () => {})
}

/** The conversation as saved, for a caller whose agent keeps sessions where this conversation's are.
 *  A host runs in its caller's environment, so one started from anywhere else could not reach them. */
function bound(store: ReturnType<typeof conversations>, conversation: unknown, storage: unknown) {
  const saved = store.binding(conversation)
  need(storage === saved.storage, otherStorage)
  return saved
}

/** Everything a person asks of a conversation. A change that can free queued input wakes the host, watched or not. */
export async function conversationRequest(
  { workspace: ws, args: a }: RuntimeRequest<'conversation'>,
  signal: AbortSignal,
  env?: NodeJS.ProcessEnv,
): Promise<RuntimeResult> {
  const store = conversations(ws, localOwner)
  function rouse(conversation: string) {
    need(env, 'Missing caller environment')
    wake(hosts.get(conversation) ?? start(ws.root, conversation, env))
  }
  switch (a.op) {
    case 'scheduleAutomation':
    case 'pauseSchedule':
    case 'automations':
    case 'retryReports':
    case 'saveAutomation':
    case 'runAutomation':
    case 'revokeAutomation': {
      const binding = bound(store, a.conversation, a.storage)
      need(binding.route && binding.storage, 'Unknown agent')
      const target = conversations(ws, localOwner, { route: binding.route, storage: binding.storage })
      if (a.op === 'automations') {
        const rules = target.automations(a.conversation)
        for (const rule of rules) if (rule.schedule) rule.schedule.online = online(rule.id, rule.schedule.generation)
        return { value: rules }
      }
      if (a.op === 'retryReports') return { value: target.retryReports(a.conversation, a.automation) }
      if (a.op === 'pauseSchedule') {
        target.schedules.pause(a.conversation, a.automation, a.generation)
        stopSchedule(a.automation)
        return { value: null }
      }
      if (a.op === 'revokeAutomation') {
        target.revokeAutomation(a.conversation, a.automation)
        stopSchedule(a.automation)
        return { value: null }
      }
      const agent = savedRoute(binding.route)
      requireWorkers(agent)
      requireProject(ws)
      const allowed = vendorList(a.vendors)
      need(!allowed.length || allowed.includes(agent.vendor), 'Agent outside authorized vendors')
      const vendors = allowed.sort().join(',') || undefined
      if (a.op === 'saveAutomation') {
        if (a.workBase !== undefined) need(a.workBase === workspaceHead(ws), 'Work base changed')
        if (a.publication !== undefined)
          need(
            a.workBase && a.publication && a.publication.repo === publicationRepo(ws.root),
            'Publication repository changed',
          )
        const work = a.workBase === undefined ? undefined : { base: a.workBase, vendors, publication: a.publication }
        return { value: target.saveAutomation(a.conversation, a.instruction, a.destination, a.resultChat, work) }
      }
      need(env, 'Missing caller environment')
      const access = stateAccess(ws.home)
      need(access === 'ok', access + '. Run fleet doctor.')
      const rule = target.automations(a.conversation).find((r) => r.id === a.automation)
      const wake = (name: string, run: string) => ensureWake(path.join(ws.home, id(name)), run, env)
      if (!rule && a.op === 'runAutomation') {
        const prior = target.workReceipt(a.conversation, a.automation, a.request)
        if (prior) return { value: prior }
      }
      if (rule?.work) {
        need(vendors === rule.work.vendors, 'Work vendor policy changed')
        if (a.op === 'runAutomation') {
          const receipt = await launchWork(target, ws, localOwner, a.conversation, rule, a.request)
          wake(receipt.name, receipt.run)
          return { value: receipt }
        }
        checkWorkspace(ws, rule.work.base, rule.work.publication?.repo)
      }
      if (a.op === 'scheduleAutomation') {
        checkWorkspace(ws, a.schedule?.base)
        const schedule = target.schedules.configure(a.conversation, a.automation, a.schedule, a.previous)
        hostSchedule(
          {
            store: target,
            conversation: a.conversation,
            id: a.automation,
            ws,
            schedule,
            env,
            wake: rouse,
            work: rule?.work
              ? {
                  base: rule.work.base,
                  repo: rule.work.publication?.repo,
                  wake,
                  launch: async (tick) => {
                    const receipt = await launchWork(target, ws, localOwner, a.conversation, rule, randomUUID(), tick)
                    wake(receipt.name, receipt.run)
                  },
                }
              : undefined,
          },
          signal,
        )
        return { value: null }
      }
      const receipt = target.runAutomation(a.conversation, a.automation, a.request)
      rouse(receipt.conversation)
      return { value: receipt }
    }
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
      need(env, 'Missing caller environment')
      const saved = bound(store, a.conversation, a.storage)
      need(saved.route, 'Unknown agent')
      const agent = savedRoute(saved.route)
      need(agent.tool !== 'native' && Object.hasOwn(adapters, agent.tool), 'Unknown agent')
      const { startWork, followWork } = await import('../../../orchestration/leader.ts')
      if (a.op === 'followWork') {
        const { name } = store.follow(a.conversation, a.run, a.request)
        const dir = path.join(ws.home, id(name))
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
      const { name } = store.follow(a.conversation, value.run, a.request)
      return { value, runId: value.run, wake: path.join(ws.home, id(name)) }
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
      rouse(a.conversation)
      return { value: null }
    case 'answer': {
      bound(store, a.conversation, a.storage)
      const hosted = hosts.get(a.conversation)
      if (!hosted?.child.connected || hosted.answeredPermission === a.request || !answersPermission(hosted.stream, a))
        return { value: false }
      hosted.answeredPermission = a.request
      hosted.child.send({ attempt: a.attempt, request: a.request, choice: a.choice }, () => {})
      return { value: true }
    }
    case 'stop': {
      store.binding(a.conversation)
      // Only a turn in progress can be stopped. Nothing is started to stop one.
      const hosted = hosts.get(a.conversation)
      need(text(a.attempt), 'Missing turn to stop')
      const asked = !!hosted?.stream.streaming && hosted.stream.turnId === a.attempt && hosted.child.connected
      if (asked) hosted.child.send({ stop: a.attempt }, () => {})
      return { value: asked }
    }
    case 'resume':
      bound(store, a.conversation, a.storage)
      store.resume(a.conversation)
      rouse(a.conversation)
      return { value: null }
    case 'send': {
      need(env, 'Missing caller environment')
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
      const receipt = conversations(ws, localOwner, { route: binding.route, storage: binding.storage }).send({
        conversation: a.conversation,
        request: a.request,
        body: a.body,
        images: images(a.images),
        options: a.options,
      })
      rouse(receipt.conversation)
      return { value: receipt }
    }
    default:
      throw Error('Unknown conversation request')
  }
}

/** Watch one conversation's turn in progress. Leaving ends only the view: the host finishes what was asked. */
export function serveConversation(request: ConversationStreamRequest, peer: Socket, id: unknown, signal: AbortSignal) {
  const { root, conversation, storage, env, role, turn } = request
  need(role === undefined && !turn, 'Only a user can watch a conversation')
  need(text(root) && text(conversation), 'Missing conversation')
  const ws = workspace(root)
  const store = conversations(ws, localOwner)
  bound(store, conversation, storage)
  signal.throwIfAborted()
  // The previous Runtime could have stopped between commit and wake.
  for (const work of store.queuedRuns(conversation)) ensureWake(path.join(ws.home, work.name), work.run, env)
  return new Promise<RuntimeResult>((resolve, reject) => {
    const viewer: Viewer = {
      hear(update) {
        if (!peer.writable || signal.aborted) return
        // Bound a stalled observer independently of the agent's turn.
        if (peer.writableLength > 4 * 1024 * 1024) return peer.destroy()
        peer.write(JSON.stringify({ id, event: update }) + '\n')
      },
      end(error) {
        if (error) reject(error)
        else resolve({ value: null })
      },
    }
    const hosted = hosts.get(conversation) ?? start(ws.root, conversation, env)
    hosted.viewers.add(viewer)
    peer.write(JSON.stringify({ id, ready: true }) + '\n')
    viewer.hear({ stream: { ...hosted.stream } })
    // Whatever was queued while nobody hosted this conversation starts now.
    wake(hosted)
    signal.addEventListener(
      'abort',
      () => {
        // A successor may hold the viewers by now.
        const current = hosts.get(conversation)
        current?.viewers.delete(viewer)
        if (current) letGo(current)
        resolve({ value: null })
      },
      { once: true },
    )
  })
}
