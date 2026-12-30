/** Owns one conversation's native session and its turns outside any viewer. Closing a viewer ends the view, never the turn. */
import { AsyncLocalStorage } from 'node:async_hooks'
import { fileURLToPath } from 'node:url'
import { need } from '../governance/git.ts'
import { conversations } from '../store/db/conversations.ts'
import { workspace } from '../store/workspace.ts'
import { conversationBinding, conversationHost, savedRoute, TurnStopped } from './conversation.ts'

/** What the host tells the Runtime, which keeps the text of the reply in progress for whoever looks next. */
export type ConversationEvent =
  | { ready: true }
  /** It cannot host this conversation at all. */
  | { refused: string }
  | { working: true }
  | { delta: string }
  | { settled: string }
  /** The owner stopped the turn. It ended without a reply. */
  | { stopped: true }
  | { failed: string }
  /** Nothing is left to do for the wake with this number or any before it. */
  | { idle: number }

/** How often an idle host looks for input that arrived without a wake, such as a result from a Run. */
const lookEvery = 10000
/** How long a host that has given its session back may take to exit before it stops waiting. */
const lingerLimit = 5000

export const otherStorage = 'This conversation started with different agent storage. Open it from that environment.'

const tell = (event: ConversationEvent, sent = () => {}) => {
  if (process.connected) process.send!(event, undefined, undefined, sent)
  else sent()
}

function host(root: string, owner: string, conversation: string) {
  const ws = workspace(root)
  const saved = conversations(ws, owner)
    .list()
    .find((item) => item.conversation === conversation)
  need(saved?.route, 'Unknown conversation')
  const agent = savedRoute(saved.route)
  // Sessions live where the caller's environment puts them. Started elsewhere, this conversation's are out of reach.
  need(conversationBinding(agent).storage === saved.storage, otherStorage)
  const controller = conversationHost(ws, owner, agent)
  const queued = () => controller.work().some((item) => item.conversation === conversation && item.phase === 'queued')

  let wake = 0
  // A failed turn is not tried again until someone asks: its cause may still be there.
  // Asking runs a turn even with nothing queued, because a reply that could not be saved waits inside one.
  let retry = false
  let stalled = false
  // True until a drain has decided to stop. A wake that comes any later starts the next one, and gets its own answer.
  let draining = false
  let running = Promise.resolve()
  async function drain() {
    draining = true
    let answered = 0
    do {
      answered = wake
      try {
        controller.recover()
        while (retry || queued()) {
          retry = false
          tell({ working: true })
          try {
            const reply = await controller.turn(conversation, (delta) => tell({ delta }))
            if (reply === undefined) break
            tell({ settled: reply })
          } catch (error) {
            // A stopped turn is over, not failed. What waits behind it goes on.
            if (!(error instanceof TurnStopped)) throw error
            tell({ stopped: true })
          }
        }
      } catch (error) {
        stalled = true
        tell({ failed: error instanceof Error ? error.message : String(error) })
      }
    } while (answered !== wake && !stalled)
    draining = false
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
    leaving = true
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
    try {
      await running
      if (!stalled && queued()) await drain()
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
      if (Number.isSafeInteger(command)) pump(true, command as number)
      else if (command === 'stop') controller.stop(conversation)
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
  const { attachRuntime } = await import('../runtime/rpc/client.ts')
  await attachRuntime()
  const [root, owner, conversation] = process.argv.slice(2)
  try {
    host(root, owner, conversation)
  } catch (error) {
    tell({ refused: error instanceof Error ? error.message : String(error) }, () => process.exit(1))
  }
}
