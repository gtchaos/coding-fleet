import { hold } from '../../jobs/hold.ts'
import { deviceAction } from '../../conversations/device.ts'
import type { GrantRef } from '../../../devices/registry.ts'
import type { PermissionAnswer } from '../../agent-session/live-stream.ts'
import type { ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import { npmBuild } from '../../../paths.ts'
import { endpoint } from '../endpoint.ts'
import type { Socket } from 'node:net'
import { need, text } from '../../../governance/git.ts'
import type { ConversationEvent, TurnEnd } from '../../conversations/conversation-host.ts'
import {
  answersPermission,
  applyUpdate,
  endTurn,
  type LiveStreamState,
  restingStream,
  type StreamUpdate,
} from '../../agent-session/live-stream.ts'
import { conversations } from '../../../store/db/conversations.ts'
import path from 'node:path'
import { workspace } from '../../../store/workspace.ts'
import { hostSchedule, online, stopSchedule } from '../../jobs/automations.ts'
import { randomUUID } from 'node:crypto'
import { ensureLinkedWake } from '../../jobs/wake.ts'
import { startHost } from '../../jobs/scheduler.ts'
import { images } from '../protocol.ts'
import type { ConversationStreamRequest, RuntimeRequest, RuntimeResult } from '../protocol.ts'

import { applyRule } from '../../automations/rules.ts'
import { launchWork } from '../../automations/automation.ts'
import { bound, localOwner, applyConversation } from '../../conversations/actions.ts'

/** What a viewer hears: the turn in progress as far as it has come, or how a turn ended. */
export type ConversationUpdate = { stream: StreamUpdate } | TurnEnd

interface Viewer {
  hear(update: ConversationUpdate): void
  /** The conversation has no host any more. An error says it could not have one. */
  end(error?: Error): void
}

/** One host per conversation, shared by everyone who watches it. It keeps the turn so far for a late viewer. */
interface Hosted {
  remoteOnly: boolean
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

export function awaitingPermission(id: string) {
  const host = hosts.get(id)
  const offer = host?.stream.permission
  return !!offer && host?.answeredPermission !== offer.id
}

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

function start(
  root: string,
  conversation: string,
  env: NodeJS.ProcessEnv,
  previous?: Hosted,
  remoteOnly = previous?.remoteOnly ?? false,
) {
  const args = [root, localOwner, conversation]
  const cache = compileCache(env)
  // Keep the original caller environment for a successor after a host crash.
  const hostEnv = cache ? { ...env, NODE_COMPILE_CACHE: cache } : env
  if (cache) args.push('--runtime-compile-cache')
  if (remoteOnly) args.push('--remote-only')
  const child = startHost('./runtime/conversations/conversation-host', root, hostEnv, args)
  const hosted: Hosted = {
    remoteOnly,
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
    if ('proposal' in event) {
      const release = hold()
      void import('../../jobs/delegation.ts')
        .then(({ delegateProposal }) => delegateProposal(root, conversation, event.proposal, env))
        .catch(() => tell({ failed: 'Work proposal saved. Check the current base and access before starting it.' }))
        .finally(release)
    } else if ('ready' in event) {
      hosted.ready = true
      if (hosted.wakes) child.send({ wake: hosted.wakes, remoteOnly: hosted.remoteOnly }, () => {})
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
      wake(start(root, conversation, env, hosted), hosted.remoteOnly)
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

function stop(conversation: string, attempt: string, grant?: GrantRef) {
  const hosted = hosts.get(conversation)
  need(text(attempt), 'Missing turn to stop')
  const asked = !!hosted?.stream.streaming && hosted.stream.turnId === attempt && hosted.child.connected
  if (asked) hosted.child.send({ stop: attempt, grant }, () => {})
  return asked
}
function respond(conversation: string, a: PermissionAnswer, grant?: GrantRef) {
  const hosted = hosts.get(conversation)
  if (!hosted?.child.connected || hosted.answeredPermission === a.request || !answersPermission(hosted.stream, a))
    return false
  if (grant && !hosted.stream.permission?.once?.includes(a.choice)) return false
  hosted.answeredPermission = a.request
  hosted.child.send({ attempt: a.attempt, request: a.request, choice: a.choice, grant }, () => {})
  return true
}
function wake(hosted: Hosted, remote = false) {
  if (!remote) hosted.remoteOnly = false
  const number = ++hosted.wakes
  if (hosted.ready && hosted.child.connected)
    hosted.child.send({ wake: number, remoteOnly: hosted.remoteOnly }, () => {})
}

/** An idle host nobody watches gives its session back. One with work goes on, and is asked again when it is done. */
function letGo(hosted: Hosted) {
  const owed = hosted.stream.streaming || hosted.answered < hosted.wakes
  if (!hosted.ready || hosted.leaving || hosted.viewers.size || owed) return
  hosted.leaving = true
  if (hosted.child.connected) hosted.child.send('leave', () => {})
}

/** Everything a person asks of a conversation. A change that can free queued input wakes the host, watched or not. */
export async function conversationRequest(
  { workspace: ws, args: a }: RuntimeRequest<'conversation'>,
  signal: AbortSignal,
  env?: NodeJS.ProcessEnv,
): Promise<RuntimeResult> {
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
      if (a.op === 'runAutomation' || a.op === 'scheduleAutomation') need(env, 'Missing caller environment')
      const result = await applyRule(ws, a, online)
      if (result.stop) stopSchedule(result.stop)
      if (result.rouse) rouse(result.rouse)
      if (result.work || result.timer) {
        need(env, 'Missing caller environment')
        const wake = (_name: string, run: string) => ensureLinkedWake(ws, run, env)
        if (result.work) wake(result.work.name, result.work.run)
        if (result.timer) {
          const { rule, ...timer } = result.timer
          hostSchedule(
            {
              ...timer,
              env,
              wake: rouse,
              work: rule?.work
                ? {
                    base: rule.work.base,
                    repo: rule.work.publication?.repo,
                    wake,
                    launch: async (tick) => {
                      const receipt = await launchWork(
                        timer.store,
                        ws,
                        localOwner,
                        timer.conversation,
                        rule,
                        randomUUID(),
                        tick,
                      )
                      wake(receipt.name, receipt.run)
                    },
                  }
                : undefined,
            },
            signal,
          )
        }
      }
      return { value: result.value }
    }
    case 'devicePolicy': {
      const { settings } = await import('../../../store/settings.ts')
      const profile = settings()
      return { value: { mode: profile.workMode ?? 'self', permissions: profile.chatPermissions ?? 'ask', vendors: [] } }
    }
    case 'deviceActivity': {
      const { deviceActivity } = await import('../../jobs/devices.ts')
      return { value: deviceActivity(ws, a.grant, (id) => hosts.has(id)) }
    }
    case 'recoverDevices': {
      need(env && !env.FLEET_ROLE && !env.FLEET_TURN, 'Missing owner environment')
      const { recoverDevices } = await import('../../jobs/devices.ts')
      return {
        value: await recoverDevices(ws, a.grant, env, (id) => {
          if (!hosts.has(id)) wake(start(ws.root, id, env, undefined, true), true)
        }),
      }
    }
    case 'device': {
      need(!env?.FLEET_ROLE && !env?.FLEET_TURN, 'Only a user can operate a Device')
      if (a.action.op === 'send' || a.action.op === 'create') need(env, 'Missing caller environment')
      const { value, rouse: remote } = await deviceAction(ws, a.grant, a.action, signal, env, {
        stream: (id) => hosts.get(id)?.stream,
        stop: (id, attempt) => stop(id, attempt, a.grant),
        answer: (id, answer) => respond(id, answer, a.grant),
      })
      if (remote) {
        const hosted = hosts.get(remote) ?? start(ws.root, remote, env!, undefined, true)
        wake(hosted, true)
      }
      return { value }
    }
    case 'answer': {
      bound(conversations(ws, localOwner), a.conversation, a.storage)
      return { value: respond(a.conversation, a) }
    }
    case 'stop': {
      conversations(ws, localOwner).binding(a.conversation)
      return { value: stop(a.conversation, a.attempt) }
    }
    default: {
      if (a.op === 'send' || a.op === 'startWork' || a.op === 'followWork') need(env, 'Missing caller environment')
      const { rouse: target, ...result } = await applyConversation(
        ws,
        a.op === 'send' ? { ...a, images: images(a.images) } : a,
        signal,
      )
      if (target) rouse(target)
      return result
    }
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
  for (const work of store.queuedRuns(conversation)) ensureLinkedWake(ws, work.run, env)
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
