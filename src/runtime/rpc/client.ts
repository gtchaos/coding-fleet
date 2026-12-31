import { operate } from '../jobs/client.ts'
import { acquire, lockHeld } from '../../store/lock.ts'
import { createConnection, type Socket } from 'node:net'
import { spawn } from 'node:child_process'
import { entryPoint } from '../../paths.ts'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { need } from '../../governance/git.ts'
import { decodeReply, type Reply } from './wire.ts'
import { endpoint } from './endpoint.ts'
import { requestTimeout, requestLimit, type RpcRequest, type RuntimeRequest, type RuntimeResult } from './protocol.ts'

function connect(path: string) {
  return new Promise<Socket>((resolve, reject) => {
    const socket = createConnection(path)
    socket.once('error', reject)
    socket.setTimeout(3000, () => socket.destroy(Error('Fleet runtime connection timed out')))
    socket.once('connect', () => {
      socket.setTimeout(0)
      socket.off('error', reject)
      resolve(socket)
    })
  })
}

class RuntimeUnavailable extends Error {
  constructor() {
    super('Fleet runtime unavailable. No request sent.')
  }
}
/** Whether a request may not have been handled: its reply was lost, or it was never admitted. */
export const undelivered = (error: unknown) =>
  error instanceof UncertainDelivery ||
  error instanceof RuntimeUnavailable ||
  (error instanceof Error && error.message === lockHeld)

// Retry only discovery. A disconnected request may have committed.
export async function openRuntime() {
  const deadline = Date.now() + 10000
  for (;;) {
    try {
      return await connectOrStart(deadline)
    } catch (e) {
      // A retiring Runtime can remove its empty directory between discovery
      // and taking the startup lock. Revalidate the endpoint before retrying.
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT' || Date.now() >= deadline) throw e
      await delay(40)
    }
  }
}
async function connectOrStart(deadline: number) {
  const { socket, dir } = endpoint()
  let release: (() => void) | undefined
  let gone = false
  try {
    for (;;) {
      try {
        return await connect(socket)
      } catch (e) {
        if (!['ENOENT', 'ECONNREFUSED'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e
        if (Date.now() >= deadline) throw new RuntimeUnavailable()
        // A server that found its predecessor still closing has left again. Start another.
        if (gone || (!release && (release = acquire(dir, 'starting', false)))) {
          gone = false
          const child = spawn(process.execPath, [entryPoint('./runtime/runtime')], {
            cwd: '/',
            env: { HOME: process.env.HOME, PATH: '/usr/bin:/bin' },
            stdio: 'ignore',
            detached: true,
          })
          child.on('error', () => {})
          child.once('exit', () => {
            gone = true
          })
          child.unref()
        }
        await delay(40)
      }
    }
  } finally {
    release?.()
  }
}

// A dashboard holds a lease without keeping its own event loop alive.
export async function attachRuntime() {
  const socket = await openRuntime()
  socket.on('error', () => {})
  socket.write('attach\n')
  socket.unref()
  return socket
}
export class UncertainDelivery extends Error {
  constructor() {
    super('Fleet runtime disconnected. Check fleet inbox or history before retrying.')
  }
}
async function exchange(request: RpcRequest, emit?: (line: string) => void, signal?: AbortSignal, existing = false) {
  need(process.env.FLEET_ROLE !== ':chat', 'Only a user or a Run participant may use this operation')
  const id = randomUUID()
  const line = JSON.stringify({ id, request }) + '\n'
  need(Buffer.byteLength(line) <= requestLimit, 'Fleet request too large')
  const socket = existing ? await connect(endpoint().socket) : await openRuntime()
  const uncertain = new UncertainDelivery()
  const response = await new Promise<Reply>((resolve, reject) => {
    let text = ''
    let final: Reply | undefined
    socket.setEncoding('utf8')
    socket.setTimeout(requestTimeout(request), () => socket.destroy(uncertain))
    socket.on('data', (chunk) => {
      text += chunk
      if (!chunk.includes('\n')) return
      let end
      while ((end = text.indexOf('\n')) >= 0) {
        try {
          const reply = decodeReply(text.slice(0, end), id, request)
          if (!reply || final) throw uncertain
          text = text.slice(end + 1)
          if ('line' in reply) {
            if (!emit) throw uncertain
            emit(reply.line)
          } else {
            final = reply
            if (text) throw uncertain
            if (request.method === 'watch') resolve(final)
          }
        } catch {
          socket.destroy()
          reject(uncertain)
          return
        }
      }
    })
    socket.once('end', () => (final && !text ? resolve(final) : reject(uncertain)))
    socket.once('error', () => reject(uncertain))
    if (signal) {
      const cancel = () => socket.destroy(uncertain)
      if (signal.aborted) return cancel()
      signal.addEventListener('abort', cancel, { once: true })
      socket.once('close', () => signal.removeEventListener('abort', cancel))
    }
    socket.write(line)
  })
  if ('error' in response) {
    socket.destroy()
    throw Error(response.error)
  }
  return { result: response.result, socket }
}

export async function callRuntime(
  request: RpcRequest,
  emit?: (line: string) => void,
  signal?: AbortSignal,
): Promise<RuntimeResult> {
  const { result, socket } = await exchange(request, emit, signal)
  socket.end()
  return result
}

export async function deviceActivity(
  workspace: RuntimeRequest<'conversation'>['workspace'],
  grant: import('../../devices/registry.ts').GrantRef,
  signal: AbortSignal,
) {
  const request: RuntimeRequest<'conversation'> = {
    method: 'conversation',
    workspace,
    args: { op: 'deviceActivity', grant },
  }
  const { result, socket } = await exchange(request, undefined, signal, true)
  socket.end()
  return result.value
}

export async function previewRuns(
  workspace: RuntimeRequest<'inspect'>['workspace'],
  args: Extract<RuntimeRequest<'inspect'>['args'], { op: 'observe' }>,
  signal?: AbortSignal,
) {
  const { result, socket } = await exchange(
    { method: 'inspect', workspace, args: { ...args, passive: true } },
    undefined,
    signal,
    true,
  )
  socket.end()
  return result
}

// Passive Server observation must never start, retry or retain a Runtime.
export async function previewConversation(
  workspace: RuntimeRequest<'conversation'>['workspace'],
  grant: import('../../devices/registry.ts').GrantRef,
  conversation: string,
  signal?: AbortSignal,
) {
  const request: RuntimeRequest<'conversation'> = {
    method: 'conversation',
    workspace,
    args: { op: 'device', grant, action: { op: 'preview', conversation } },
  }
  const { result, socket } = await exchange(request, undefined, signal, true)
  socket.end()
  return result.value
}

export async function independentTerminal(
  workspace: RuntimeRequest<'shell'>['workspace'],
  args: RuntimeRequest<'shell'>['args'],
  env = process.env,
  grant?: RuntimeRequest<'shell'>['grant'],
) {
  need(!process.env.FLEET_ROLE && !process.env.FLEET_TURN, 'Only a user can use an independent terminal')
  const { value } = await callRuntime({ method: 'shell', workspace, args, wakeEnv: env, grant })
  return value as import('../terminal/protocol.ts').Reply
}

export function releaseRuntime(socket: Socket) {
  return new Promise<void>((resolve) => {
    if (socket.destroyed) return resolve()
    socket.ref()
    socket.setTimeout(1500, () => socket.destroy())
    socket.once('close', () => resolve())
    socket.end()
  })
}

// Keep the visit alive only while this connection is open. Even a lost first
// reply releases it when the socket closes, without a separate logout RPC.
export async function watchRuntime(request: RuntimeRequest<'watch'>) {
  const { result, socket } = await exchange({ ...request, method: 'watch' })
  const since = result.value
  if (since !== undefined && (typeof since !== 'number' || !Number.isSafeInteger(since))) {
    socket.destroy()
    throw new UncertainDelivery()
  }
  socket.setTimeout(0)
  socket.unref()
  return {
    since,
    get connected() {
      return !socket.destroyed && !socket.readableEnded
    },
    leave() {
      return releaseRuntime(socket)
    },
  }
}

// Host operations run in isolated Jobs with the caller's environment.
export async function deviceOperation(
  operation: Extract<
    import('./protocol.ts').OperationPayload,
    { op: 'remoteProjects' | 'remoteCode' | 'remoteAgents' }
  >,
) {
  return operate({ dir: '', ...operation })
}

export type { DeviceAction } from '../conversations/device.ts'
export type { TerminalCall, TerminalInfo } from '../terminal/protocol.ts'
export type RunObservation = Awaited<ReturnType<typeof import('./methods/runs/observe.ts').observe>>
export { drainTerminals, fenceTerminalSwitch } from '../terminal/maintenance.ts'
export { protocolVersion as terminalProtocol } from '../terminal/protocol.ts'
export { agentManager, type AgentCommand } from './agent-manager.ts'

export { ptyStatus } from '../terminal/binding.ts'
export { connectTerminal, listPanes } from './pane.ts'

// Local CLI and TUI operations. Keep the dashboard's snapshot readers and
// provider discovery out of Server startup and noninteractive commands.
export { cleanEnv } from '../../agents/stream.ts'
export { operate }
export { background, runJob, startWorker } from '../jobs/client.ts'
export { callHost, notifyUser } from '../jobs/actions.ts'
export { isMailboxMethod, type Payload, type MailboxMethod, type OperationPayload } from './protocol.ts'
export { inspector } from './inspect.ts'
export { attach } from './session.ts'
export { manageStorage } from './storage.ts'
export type { LiveStreamState } from '../agent-session/live-stream.ts'
export type ForkTarget = ReturnType<typeof import('../orchestration/attach.ts').newFork>
export type AttachMode = ReturnType<typeof import('../orchestration/attach.ts').attachMode>
export type ParticipantUsage = ReturnType<typeof import('../orchestration/logs.ts').participantUsage>
export type NotificationView = ReturnType<
  typeof import('../orchestration/notification-settings.ts').notificationDetails
>
export const dashboardClient = () => import('./dashboard.ts')

// Local profile diagnostics only. Never expose the Host's other roots over Device RPC.
export const workspaceUpgrade = async () => (await import('../workspaces/preview.ts')).workspaceUpgrade()
