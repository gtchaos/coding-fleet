/** Owns one conversation's native session and its turns outside any viewer. Closing a viewer ends the view, never the turn. */
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import type { Permit } from '../../agents/stream.ts'
import { authorizeDevice } from './access.ts'
import type { GrantRef } from '../../devices/registry.ts'
import { mobileChoices, permissionPrompt } from '../orchestration/protocol.ts'
import { fileURLToPath } from 'node:url'
import { need } from '../../governance/git.ts'
import { conversations } from '../../store/db/conversations.ts'
import { workspace } from '../../store/workspace.ts'
import {
  otherStorage,
  conversationBinding,
  conversationHost,
  savedRoute,
  TurnStopped,
  UnsupportedImages,
} from './conversation.ts'
import {
  answersPermission,
  coalesced,
  endTurn,
  restingStream,
  type StreamUpdate,
  streamHooks,
  streamUpdates,
} from '../agent-session/live-stream.ts'

/** How a turn ended: with the saved reply's item, stopped by the owner without one, or with a failure to show. */
export type TurnEnd = { settled: string } | { stopped: true } | { failed: string }

/** What the host tells the Runtime, which keeps the turn in progress for whoever looks next. */
export type ConversationEvent =
  | { ready: true }
  | { proposal: string }
  /** It cannot host this conversation at all. */
  | { refused: string }
  /** The turn in progress, as far as it has come. */
  | { stream: StreamUpdate }
  | TurnEnd
  /** Nothing is left to do for the wake with this number or any before it. */
  | { idle: number }

/** How often an idle host looks for input that arrived without a wake, such as a result from a Run. */
const lookEvery = 10000
/** How long a host that has given its session back may take to exit before it stops waiting. */
const lingerLimit = 5000

const tell = (event: ConversationEvent, sent = () => {}) => {
  if (process.connected) process.send!(event, undefined, undefined, sent)
  else sent()
}

function host(root: string, owner: string, conversation: string, remoteOnly: boolean) {
  const ws = workspace(root)
  const saved = conversations(ws, owner, undefined, { remoteOnly }).binding(conversation)
  need(saved.route, 'Unknown conversation')
  const agent = savedRoute(saved.route)
  // Sessions live where the caller's environment puts them. Started elsewhere, this conversation's are out of reach.
  need(conversationBinding(agent).storage === saved.storage, otherStorage)
  const controller = conversationHost(
    ws,
    owner,
    agent,
    () => remoteOnly,
    (proposal) => tell({ proposal }),
  )
  const queued = () => controller.work().some((item) => item.conversation === conversation && item.phase === 'queued')

  let wake = 0
  // A failed turn is not tried again until someone asks: its cause may still be there.
  // Asking runs a turn even with nothing queued, because a reply that could not be saved waits inside one.
  let retry = false
  let stalled = false
  // True until a drain has decided to stop. A wake that comes any later starts the next one, and gets its own answer.
  let draining = false
  let running = Promise.resolve()
  const stream = restingStream()
  const update = streamUpdates(stream)
  const report = coalesced(() => tell({ stream: update() }))
  // A viewer can leave while a tool waits. Only the host keeps native option IDs.
  let pending: ((choice?: number) => void) | undefined
  const permit: Permit = async (request, withdrawn) => {
    if (leaving || pending || withdrawn.aborted || !process.connected || !stream.turnId) return
    const prompt = permissionPrompt(request)
    if (!prompt || prompt.truncated) return
    const { offered, title, labels } = prompt
    // Run gates can fall back to native IDs. Never substitute them for missing or ambiguous names here.
    if (offered.some((option, index) => option.name !== labels[index])) return
    const choices = mobileChoices(request, prompt)
    const options = offered.map((option) => option.optionId)
    if (new Set(options).size !== options.length) return
    return new Promise<string | undefined>((resolve) => {
      const cancel = () => finish()
      function finish(choice?: number) {
        withdrawn.removeEventListener('abort', cancel)
        pending = undefined
        delete stream.permission
        resolve(choice === undefined ? undefined : options[choice])
        report(true)
      }
      pending = finish
      withdrawn.addEventListener('abort', cancel, { once: true })
      stream.permission = {
        id: randomUUID(),
        title,
        labels,
        once: choices ? [choices.allow_once, choices.reject_once] : undefined,
      }
      report(true)
    })
  }
  const show = {
    permit,
    ...streamHooks(stream, report),
    onStart(turnId: string) {
      Object.assign(stream, restingStream(), { turnId, streaming: true, phase: 'thinking', startedAt: Date.now() })
      report(true)
    },
  }
  // Runtime disconnect still drains the queue. SIGTERM does not.
  let ending = false
  // Whoever watches has seen all of the turn before hearing how it ended.
  function ended(end: TurnEnd) {
    pending?.()
    report.flush()
    endTurn(stream)
    tell(end)
  }
  async function drain() {
    draining = true
    let answered = 0
    do {
      answered = wake
      try {
        controller.recover(conversation)
        while (!ending && (retry || queued())) {
          retry = false
          try {
            const reply = await controller.turn(conversation, show)
            if (reply === undefined) break
            ended({ settled: reply })
          } catch (error) {
            // Both outcomes are final for this input. Keep draining the queue.
            if (error instanceof TurnStopped) ended({ stopped: true })
            else if (error instanceof UnsupportedImages) ended({ failed: error.message })
            else throw error
          }
        }
      } catch (error) {
        stalled = true
        ended({ failed: error instanceof Error ? error.message : String(error) })
      }
    } while (!ending && answered !== wake && !stalled)
    draining = false
    report.cancel()
    Object.assign(stream, restingStream())
    // A stalled host waits for the next request. Every earlier one has had its answer: the failure.
    tell({ idle: stalled ? wake : answered })
  }
  function pump(asked: boolean, number = wake) {
    if (asked) {
      wake = Math.max(wake, number)
      retry ||= stalled
      stalled = false
    } else if (stalled || !queued()) return
    if (!draining) running = drain()
  }

  let leaving = false
  const end = () => {
    if (ending) return
    ending = leaving = true
    pending?.()
    controller.close(conversation)
    // Wait for the native child to exit before another host opens this session.
    if (process.connected) process.disconnect()
    // Something the agent started can hold its pipes open long after the agent is gone.
    setTimeout(() => process.exit(), lingerLimit).unref()
  }
  // The Runtime is gone. Finish what the owner queued before leaving: nothing else will.
  async function finish() {
    if (leaving) return
    leaving = true
    pending?.()
    try {
      await running
      if (!ending && !stalled && queued()) await drain()
    } finally {
      end()
    }
  }
  process.on('SIGTERM', end)
  process.on('disconnect', AsyncLocalStorage.bind(finish))
  process.on(
    'message',
    AsyncLocalStorage.bind((command: unknown) => {
      if (leaving) return
      if (command && typeof command === 'object') {
        if ('wake' in command && Number.isSafeInteger(command.wake)) {
          if ('remoteOnly' in command && command.remoteOnly === false) remoteOnly = false
          return pump(true, command.wake as number)
        }
        if ('grant' in command && command.grant !== undefined) {
          try {
            authorizeDevice(ws, command.grant as GrantRef, 'stop' in command ? 'stop' : 'approval')
            if (
              !('stop' in command) &&
              !(answersPermission(stream, command) && stream.permission?.once?.includes(command.choice))
            )
              return
          } catch {
            // The Runtime already consumed this offer. If the answering
            // Device lost access in transit, let a current viewer answer it.
            if (pending && stream.permission && answersPermission(stream, command)) {
              stream.permission.id = randomUUID()
              report(true)
            }
            return
          }
        }
        if ('stop' in command && typeof command.stop === 'string') {
          if (controller.stop(conversation, command.stop)) pending?.()
        } else if (answersPermission(stream, command)) pending?.(command.choice)
      }
      // Nobody is watching and the Runtime has nothing more to ask. A wake that crosses this on its way gets a new host.
      else if (command === 'leave' && !draining) end()
    }),
  )
  if (!process.connected) return finish()
  tell({ ready: true })
  setInterval(() => {
    if (leaving) return
    try {
      pump(false)
    } catch {
      /* A look that could not read the queue is repeated by the next one. */
    }
  }, lookEvery).unref()
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [root, owner, conversation, cache] = process.argv.slice(2)
  // Node has already opened this host's cache. The agent inherits only the caller's settings.
  if (cache === '--runtime-compile-cache') delete process.env.NODE_COMPILE_CACHE
  const { attachRuntime } = await import('../rpc/client.ts')
  await attachRuntime()
  try {
    host(root, owner, conversation, process.argv.slice(5).includes('--remote-only'))
  } catch (error) {
    tell({ refused: error instanceof Error ? error.message : String(error) }, () => process.exit(1))
  }
}
