import { randomUUID } from 'node:crypto'
import { spawn, type ChildProcess } from 'node:child_process'
import { createInterface } from 'node:readline'
import type { Socket } from 'node:net'
import type { Fields } from '../../types.ts'
import { need } from '../../governance/git.ts'
import { openRuntime, UncertainDelivery } from './client.ts'
import {
  requestLimit,
  type ConversationStreamRequest,
  type PaneStreamRequest,
  type SessionRequest,
} from './protocol.ts'

// A connection owns a single subscription. Wait for admission before sending
// commands so a coalesced first packet cannot change the initial request.
export function sessionChannel(
  request: SessionRequest | ConversationStreamRequest | PaneStreamRequest,
  receive: (message: Fields) => void,
) {
  let peer: Socket | undefined,
    ready = false,
    closed = false
  // A first message may already be durable when the user immediately leaves.
  // Give the server the subscription even when no frames will be displayed.
  const admission = Promise.withResolvers<void>()
  const queued = new Set<string>()
  function send(command: string) {
    if (closed) return
    if (!ready) queued.add(command)
    else if (request.method === 'paneStream' && peer && peer.writableLength > 256 * 1024)
      peer.destroy(new UncertainDelivery())
    else peer?.write(command + '\n')
  }
  const done = (async () => {
    const id = randomUUID()
    const frame = JSON.stringify({ id, request }) + '\n'
    need(Buffer.byteLength(frame) <= requestLimit, 'Fleet request too large')
    peer = await openRuntime()
    try {
      peer.setTimeout(15000, () => peer?.destroy(new UncertainDelivery()))
      const lines = createInterface({ input: peer })
      peer.once('close', () => lines.close())
      peer.write(frame)
      for await (const line of lines) {
        const response = JSON.parse(line)
        if (response.id !== id) throw new UncertainDelivery()
        if (response.error) throw Error(response.error)
        if (response.result) return
        if (response.ready) {
          peer.setTimeout(0)
          ready = true
          admission.resolve()
          if (closed) return
          for (const command of queued) send(command)
          queued.clear()
        } else receive(response.event)
      }
      if (!closed) throw new UncertainDelivery()
    } finally {
      peer.destroy()
    }
  })()
  void done.then(admission.resolve, admission.resolve)
  return {
    admitted: admission.promise,
    get ready() {
      return ready && !closed && !peer?.destroyed
    },
    send,
    done,
    detach() {
      closed = true
      if (ready) peer?.destroy()
    },
  }
}

// Only the client has the real terminal descriptors. Ownership stays with
// the host through child exit and the final checkout inspection.
export async function attach(dir: string, name: string, attempt?: string | null, runId?: string) {
  let child: ChildProcess | undefined,
    tool = '',
    failure: Error | undefined
  const channel = sessionChannel(
    { method: 'attachSession', dir, runId, name, attempt, env: process.env },
    ({ target }) => {
      need(!child && target, 'Unexpected attachment')
      tool = target.tool
      const release = (error?: Error) => {
        failure = error
        channel.send('release')
      }
      try {
        child = spawn(target.argv[0], target.argv.slice(1), { cwd: target.cwd, stdio: 'inherit' })
        if (child.pid) channel.send(String(child.pid))
        child.once('error', release)
        child.once('exit', (code, signal) =>
          release(code === 0 ? undefined : Error(tool + ' exited with ' + (signal ?? code))),
        )
      } catch (error) {
        release(error as Error)
      }
    },
  )
  try {
    await channel.done
    if (failure) throw failure
    need(child, 'Native session did not start')
    return tool
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill()
  }
}
