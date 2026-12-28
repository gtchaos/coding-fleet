/** Owns the live leader outside the dashboard. Closing the dashboard ends the view, never the turn. */
import { AsyncLocalStorage } from 'node:async_hooks'
import fs from 'node:fs'
import { binding } from '../store/db/runs/binding.ts'
import { sessionChannel } from '../runtime/rpc/session.ts'
import { fileURLToPath } from 'node:url'
import type { Fields } from '../types.ts'
import { background } from '../runtime/jobs/client.ts'
import { cleanEnv } from '../agents/agents.ts'
import { createLiveLeader, type LiveStreamState } from './live-leader.ts'
import { listen } from './notify.ts'

/** How long an idle host may take to close its agent and exit. */
const releaseWait = 5000

export interface LeaderConnection {
  readonly stream: LiveStreamState
  readonly admitted: Promise<void>
  /** False once the host is gone. Wake the leader in the background instead. */
  readonly connected: boolean
  pump(): void
  /** Stop watching. The host finishes the turn and any waiting events, then exits. */
  detach(): void
  /** Hand an idle session over. False when a turn is starting or running, or the host does not answer:
   *  the host then keeps the session and this connection keeps watching it. */
  release(): Promise<boolean>
}

export function connectLeader(
  dir: string,
  _root: string,
  onStream: () => void,
  onState: () => void,
  runId?: string,
): LeaderConnection {
  const stream: LiveStreamState = { streaming: false, phase: '', startedAt: 0, text: '', tools: [] }
  let watching = true,
    handover = false,
    refused: (() => void) | undefined
  const gone = () => {
    // A released host is expected to go. Nothing is left for it to do.
    if (handover) watching = false
    if (!watching) return
    watching = false
    stream.streaming = false
    background(dir, 'wake', runId)
    onState()
  }
  const channel = sessionChannel({ method: 'leaderStream', dir, runId, env: cleanEnv() }, (message: Fields) => {
    if (!watching) return
    if (message.busy) return refused?.()
    if (message.stream) {
      const { append, ...state } = message.stream
      Object.assign(stream, state)
      if (append) stream.text += append
    }
    if (message.changed) onState()
    else onStream()
  })
  const exited = channel.done.then(
    () => {
      gone()
      return true
    },
    () => {
      handover = false
      gone()
      return false
    },
  )
  const tell = channel.send
  return {
    stream,
    admitted: channel.admitted,
    get connected() {
      return watching
    },
    pump() {
      tell('pump')
    },
    detach() {
      if (!watching) return
      watching = false
      channel.detach()
    },
    async release() {
      if (!watching) return true
      handover = true
      let timer: NodeJS.Timeout | undefined
      const kept = new Promise<boolean>((resolve) => {
        refused = () => resolve(false)
        timer = setTimeout(refused, releaseWait)
      })
      tell('release')
      const released = await Promise.race([exited, kept])
      clearTimeout(timer)
      refused = undefined
      handover = released
      return released
    },
  }
}

async function host(dir: string) {
  let sent = ''
  const report = (changed: boolean) => {
    if (!process.connected) return
    const { text, ...state } = live.stream
    // Send only what was added. A long reply would otherwise cross the channel again on every token.
    const body = text.startsWith(sent) ? { append: text.slice(sent.length) } : { text }
    sent = text
    process.send!({ stream: { ...state, ...body }, changed }, undefined, undefined, () => {})
  }
  const live = createLiveLeader(
    dir,
    () => report(false),
    () => report(true),
  )
  const end = () => {
    live.close()
    // Wait for the native child to exit before handing over to another CLI.
    if (process.connected) process.disconnect()
  }
  let leaving = false
  const leave = async () => {
    if (leaving) return
    leaving = true
    try {
      await live.drain()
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
      if (command === 'pump') live.pump()
      // A turn in progress keeps its only writer. The dashboard goes on watching it.
      else if (command === 'release') {
        if (live.working) process.send!({ busy: true }, undefined, undefined, () => {})
        else {
          leaving = true
          end()
        }
      }
    }),
  )
  // The dashboard may have closed while this process was starting.
  if (!process.connected) return leave()
  // A release arriving while Node is still draining pre-listener IPC can
  // disconnect that queue mid-delivery. Admit commands only after binding.
  process.send?.({ ready: true }, undefined, undefined, () => {})
  live.warm()
  live.pump()
  // The dashboard asks for a turn only while it polls. A page, a dialog or a suspended terminal must not hold up the team.
  let soon: NodeJS.Timeout | undefined
  const look = () => {
    if (soon) return
    soon = setTimeout(() => {
      soon = undefined
      if (!leaving) live.pump()
    }, 200).unref()
  }
  const watcher = fs.watch(dir, look)
  watcher.on('error', () => watcher.close())
  watcher.unref()
  setInterval(look, 10000).unref()
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  listen()
  const { attachRuntime } = await import('../runtime/rpc/client.ts')
  await attachRuntime()
  await binding.run({ dir: process.argv[2], id: process.argv[3] }, () => host(process.argv[2]))
}
