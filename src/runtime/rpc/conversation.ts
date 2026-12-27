import type { runCatalog } from '../../orchestration/leader.ts'
import { fork } from 'node:child_process'
import { basename } from 'node:path'
import type { Fields, Fleet, Task, Route } from '../../types.ts'
import { workspace } from '../../store/workspace.ts'
import type { DraftImage } from '../../store/images.ts'
import type { summaries } from '../../store/view.ts'
import type { workspaceUsage } from '../../store/usage.ts'
import { cleanEnv } from '../../agents/stream.ts'
import { startsOnMessage } from '../../orchestration/dispatch.ts'
import { checkStart } from '../../agents/doctor.ts'
import { callRuntime, UncertainDelivery } from './client.ts'
import type { DashboardMethod } from './protocol.ts'

function encode(images: DraftImage[] = []) {
  return images.map(({ bytes, ...fields }) => ({ ...fields, bytes: Buffer.from(bytes).toString('base64') }))
}
type Summary = ReturnType<typeof summaries>[number] & { dir: string }

export function conversationClient(ws: ReturnType<typeof workspace>) {
  let cache: { dir: string; state: Fleet; version: string } | undefined
  let sequence = 0
  function call(method: DashboardMethod, dir: string, args: Fields = {}, name?: string) {
    return callRuntime({ method, workspace: ws, fleet: dir ? basename(dir) : undefined, name, args: { ...args, dir } })
  }
  return {
    async snapshot(dir: string) {
      const ticket = ++sequence
      const previous = cache?.dir === dir ? cache : undefined
      const { value } = await call('snapshot', dir, { version: previous?.version })
      const { state = previous?.state, version } = value as { state?: Fleet; version: string }
      if (!state) throw Error('Missing Run snapshot')
      if (ticket === sequence) cache = { dir, state, version }
      return state
    },
    async catalog() {
      return (await call('catalog', '')).value as ReturnType<typeof runCatalog>
    },
    async list() {
      return (await call('list', '')).value as Summary[]
    },
    async usage() {
      return (await call('usage', '')).value as ReturnType<typeof workspaceUsage>
    },
    async create(message: string, agent: Route, a: Fields, files?: DraftImage[]) {
      ws = workspace(ws.root)
      checkStart(ws.root, agent, a.permissions !== 'ask')
      const { permissions, timeout, publish, vendors } = a
      return (
        await call('create', '', { agent, message, permissions, timeout, publish, vendors, images: encode(files) })
      ).value as string
    },
    async rename(dir: string, title: string) {
      return (await call('rename', dir, { title })).value as string
    },
    async decision(dir: string, id: string, message: string) {
      return (await call('decision', dir, { id, message })).wake
    },
    async stop(dir: string, name: string, attempt: string) {
      return (await call('stop', dir, { attempt }, name)).value as Fields | string
    },
    async send(
      dir: string,
      row: Fields,
      message: string,
      worker: Task | undefined,
      timeout: number,
      files: DraftImage[],
    ) {
      const name = row.task
      const images = encode(files)
      if (worker && startsOnMessage(worker)) {
        const host = fork(new URL('../../orchestration/worker-host.ts', import.meta.url), [], {
          cwd: ws.root,
          env: cleanEnv(),
          detached: true,
          stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        })
        const assignment = {
          id: worker.id,
          state: worker.state,
          agent: worker.agent,
          runs: worker.runs.slice(-1).map((r) => ({ id: r.id })),
          transfer: { from: worker.transfer?.from },
        }
        try {
          await new Promise<void>((resolve, reject) => {
            const lost = () => reject(new UncertainDelivery())
            host.once('error', lost)
            host.once('disconnect', lost)
            host.once('message', (reply: Fields) => {
              if (reply.started) resolve()
              else if (reply.uncertain) lost()
              else reject(Error(reply.error))
            })
            host.send({ dir, name, workspace: ws, assignment, timeout, message, images }, (err) => {
              if (err) lost()
            })
          })
          return 'dispatching'
        } finally {
          if (host.connected) host.disconnect()
          host.unref()
        }
      }
      const expected =
        name === 'leader'
          ? (row.transferId ?? null)
          : worker && ['claimed', 'dispatching', 'dispatch_failed'].includes(worker.state)
            ? null
            : (row.attempt ?? null)
      await call('chat', dir, { expected, message, images }, name)
      return 'queued'
    },
  }
}
