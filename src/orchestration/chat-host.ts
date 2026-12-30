/** Owns one conversation's native session and its turns outside any viewer. Closing a viewer ends the view, never the turn. */
import { AsyncLocalStorage } from 'node:async_hooks'
import { fileURLToPath } from 'node:url'
import { need } from '../governance/git.ts'
import { conversations } from '../store/db/conversations.ts'
import { workspace } from '../store/workspace.ts'
import { chatHost, savedRoute } from './chat.ts'

/** What the host tells the Runtime, which keeps the text of the reply in progress for whoever looks next. */
export type ChatEvent =
  | { ready: true }
  | { working: true }
  | { delta: string }
  | { settled: string }
  | { failed: string }
  /** Nothing is left to do for the wake with this number or any before it. */
  | { idle: number }

/** How often a watched, idle host looks for input that arrived without a wake, such as a result from a Run. */
const lookEvery = 10000

async function host(root: string, owner: string, conversation: string) {
  const ws = workspace(root)
  const saved = conversations(ws, owner)
    .list()
    .find((item) => item.conversation === conversation)
  need(saved?.route, 'Unknown conversation')
  const chat = chatHost(ws, owner, savedRoute(saved.route))
  const tell = (event: ChatEvent) => {
    if (process.connected) process.send!(event, undefined, undefined, () => {})
  }
  const queued = () => chat.work().some((item) => item.conversation === conversation && item.phase === 'queued')

  let wake = 0
  // A failed turn is not tried again until someone asks: its cause may still be there.
  // Asking runs a turn even with nothing queued, because a reply that could not be saved waits inside one.
  let retry = false
  let stalled = false
  let running: Promise<void> | undefined
  async function drain() {
    let answered = 0
    do {
      answered = wake
      try {
        chat.recover()
        while (retry || queued()) {
          retry = false
          tell({ working: true })
          const reply = await chat.turn(conversation, (delta) => tell({ delta }))
          if (reply === undefined) break
          tell({ settled: reply })
        }
      } catch (error) {
        stalled = true
        tell({ failed: error instanceof Error ? error.message : String(error) })
      }
    } while (answered !== wake && !stalled)
    tell({ idle: answered })
  }
  function pump(explicit: boolean, number = wake) {
    if (explicit) {
      wake = Math.max(wake, number)
      retry ||= stalled
      stalled = false
    } else if (stalled || !queued()) return
    running ??= drain().finally(() => {
      running = undefined
    })
  }

  let leaving = false
  const end = () => {
    chat.close(conversation)
    // Wait for the native child to exit before another host opens this session.
    if (process.connected) process.disconnect()
  }
  async function leave() {
    if (leaving) return
    leaving = true
    try {
      await running
      // Finish what the owner queued before leaving. Nothing else will.
      if (!stalled && queued()) await drain()
    } finally {
      end()
    }
  }
  process.on('SIGTERM', () => {
    leaving = true
    end()
  })
  process.on('disconnect', AsyncLocalStorage.bind(leave))
  process.on(
    'message',
    AsyncLocalStorage.bind((command: unknown) => {
      if (!leaving && Number.isSafeInteger(command)) pump(true, command as number)
    }),
  )
  if (!process.connected) return leave()
  tell({ ready: true })
  setInterval(() => {
    if (!leaving) pump(false)
  }, lookEvery).unref()
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { attachRuntime } = await import('../runtime/rpc/client.ts')
  await attachRuntime()
  const [root, owner, conversation] = process.argv.slice(2)
  await host(root, owner, conversation)
}
