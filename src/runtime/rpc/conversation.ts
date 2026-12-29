import type { participantDetails, screen } from './methods/runs/inspect.ts'
import type { record } from '../../orchestration/logs.ts'
import type { runCatalog } from '../../orchestration/leader.ts'
import { cleanEnv } from '../../agents/stream.ts'
import { startWorker } from '../jobs/client.ts'
import type { changedRun } from '../../store/db/runs/activity.ts'
import { basename } from 'node:path'
import type { Fields, Fleet, Task, Route } from '../../types.ts'
import { workspace } from '../../store/workspace.ts'
import type { DraftImage } from '../../store/images.ts'
import type { summaries } from '../../store/view.ts'
import type { UsageScope, workspaceUsage } from '../../store/usage.ts'
import { startsOnMessage } from '../../orchestration/dispatch.ts'
import { checkSandbox } from '../../agents/doctor.ts'
import { callRuntime, watchRuntime } from './client.ts'
import type { DashboardMethod } from './protocol.ts'

function encode(images: DraftImage[] = []) {
  return images.map(({ bytes, ...fields }) => ({ ...fields, bytes: Buffer.from(bytes).toString('base64') }))
}
type Summary = ReturnType<typeof summaries>[number] & { dir: string }

type RowDetail = ReturnType<typeof participantDetails> & { history: Map<string, ReturnType<typeof record>> }
const details = new WeakMap<Fields, RowDetail>()
export const rowDetail = (row: Fields) => details.get(row)
export function conversationClient(ws: ReturnType<typeof workspace>) {
  const identities = new Map<string, string>()
  const runId = (dir: string) => identities.get(dir)
  function remember(dir: string, id: string) {
    if (runId(dir) && runId(dir) !== id) throw Error('Run replaced. Reopen Fleet before continuing.')
    identities.set(dir, id)
  }
  let cache: { dir: string; state: Fleet; version: string; positions: Map<string, string> } | undefined
  let sequence = 0
  let frame: { dir: string; version: string; state: Fleet; forks: string[]; history: RowDetail['history'] } | undefined
  function call(method: DashboardMethod, dir: string, args: Fields = {}, name?: string) {
    const wakeEnv =
      method === 'create' || method === 'decision' || (method === 'chat' && name === 'leader') ? cleanEnv() : undefined
    return callRuntime({
      method,
      wakeEnv,
      runId: runId(dir),
      workspace: ws,
      fleet: dir ? basename(dir) : undefined,
      name,
      args: { ...args, dir },
    })
  }
  return {
    runId,
    async screen(dir: string) {
      const ticket = ++sequence
      const prior = frame?.dir === dir ? frame : undefined
      const { value } = await call('screen', dir, { version: prior?.version, gitPath: process.env.PATH })
      const response = value as Awaited<ReturnType<typeof screen>>
      const { version, positions, next } = response
      remember(dir, version.split('/')[0])
      const state = response.state ?? prior?.state
      if (!state) throw Error('Missing conversation')
      const history = response.history ? new Map(response.history) : prior!.history
      for (const row of next.tasks) {
        details.set(row, { ...row.details, history })
        delete row.details
      }
      if (ticket === sequence) {
        frame = { dir, version, state, history, forks: response.forks }
        cache = { dir, state, version, positions: new Map(positions) }
      }
      return { state, next }
    },
    forks(dir: string) {
      return frame?.dir === dir ? frame.forks : []
    },
    async snapshot(dir: string) {
      const ticket = ++sequence
      const previous = cache?.dir === dir ? cache : undefined
      const { value } = await call('snapshot', dir, { version: previous?.version })
      const { state = previous?.state, version, positions } = value as ReturnType<typeof changedRun>
      remember(dir, version.split('/')[0])
      if (!state) throw Error('Missing Run snapshot')
      if (ticket === sequence) cache = { dir, state, version, positions: new Map(positions) }
      return state
    },
    positions(dir: string) {
      return dir === cache?.dir ? cache.positions : undefined
    },
    async markRead(dir: string, sender: string, id: string) {
      await call('markRead', dir, { id }, sender)
    },
    watch(dir: string) {
      return watchRuntime({ method: 'watch', runId: runId(dir), workspace: ws, fleet: basename(dir), args: { dir } })
    },
    async catalog() {
      return (await call('catalog', '')).value as ReturnType<typeof runCatalog> & {
        permissions?: 'ask' | 'auto'
        access: string
      }
    },
    async list() {
      return (await call('list', '')).value as Summary[]
    },
    async usage(scope: UsageScope = 'project') {
      return (await call('usage', '', { scope })).value as ReturnType<typeof workspaceUsage>
    },
    async create(message: string, agent: Route, a: Fields, files?: DraftImage[]) {
      ws = workspace(ws.root)
      checkSandbox(ws.root, agent, a.permissions !== 'ask')
      const { permissions, timeout, publish, vendors } = a
      const { value, runId: id } = await call('create', '', {
        agent,
        message,
        permissions,
        members: a.members,
        remember: a.remember,
        defaultPermissions: a.defaultPermissions,
        timeout,
        publish,
        vendors,
        images: encode(files),
      })
      const dir = value as string
      if (id) remember(dir, id)
      return dir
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
        const assignment = {
          id: worker.id,
          state: worker.state,
          agent: worker.agent,
          runs: worker.runs.slice(-1).map((r) => ({ id: r.id })),
          transfer: { from: worker.transfer?.from },
        }
        await startWorker({ dir, runId: runId(dir), name, workspace: ws, assignment, timeout, message, images })
        return 'dispatching'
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
