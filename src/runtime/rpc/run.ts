import { originId } from '../../store/db/workspaces/access.ts'
import { encodeImages } from './protocol.ts'
import type { participantDetails, screen } from './methods/runs/inspect.ts'
import type { record } from '../orchestration/logs.ts'
import type { runCatalog } from '../orchestration/leader.ts'
import { cleanEnv } from '../../agents/stream.ts'
import { startWorker } from '../jobs/client.ts'
import type { changedRun } from '../../store/db/runs/activity.ts'
import { basename } from 'node:path'
import type { Fields, Run, Task, Route } from '../../types.ts'
import { workspace } from '../../store/workspace.ts'
import type { DraftImage } from '../../store/images.ts'
import type { summaries } from '../../store/view.ts'
import type { UsageScope, workspaceUsage } from '../../store/usage.ts'
import { startsOnMessage } from '../orchestration/dispatch.ts'
import { checkSandbox } from '../../agents/doctor.ts'
import { callRuntime, watchRuntime } from './client.ts'
import type { RunArgs } from './arguments.ts'
import type { Payload } from './protocol.ts'

type Summary = ReturnType<typeof summaries>[number] & { dir: string }

type RowDetail = ReturnType<typeof participantDetails> & { history: Map<string, ReturnType<typeof record>> }
const details = new WeakMap<Fields, RowDetail>()
export const rowDetail = (row: Fields) => details.get(row)
export function runClient(ws: ReturnType<typeof workspace>) {
  const expectedOrigin = originId(ws)
  const identities = new Map<string, string>()
  const runId = (dir: string) => identities.get(dir)
  function remember(dir: string, id: string) {
    if (runId(dir) && runId(dir) !== id) throw Error('Run replaced. Reopen Fleet before continuing.')
    identities.set(dir, id)
  }
  let cache: { dir: string; state: Run; version: string; positions: Map<string, string> } | undefined
  let sequence = 0
  let frame: { dir: string; version: string; state: Run; history: RowDetail['history'] } | undefined
  function call(
    payload: Payload<keyof RunArgs | 'catalog' | 'navigation' | 'list' | 'usage' | 'create'>,
    name?: string,
  ) {
    const {
      method,
      args: { dir = '' },
    } = payload
    if (method === 'navigation' && (process.env.FLEET_ROLE || process.env.FLEET_TURN))
      throw Error('Only a user can browse workspaces')
    const wakeEnv =
      method === 'create' || method === 'decision' || (method === 'chat' && name === 'leader') ? cleanEnv() : undefined
    return callRuntime({
      ...payload,
      wakeEnv,
      runId: runId(dir),
      workspace: ws,
      run: dir ? basename(dir) : undefined,
      name,
    })
  }
  return {
    runId,
    async linkedDir(name: string, id: string) {
      if (!name || basename(name) !== name || name === '.' || name === '..') throw Error('Invalid Run name')
      const { value } = await callRuntime({
        method: 'inspect',
        workspace: ws,
        run: name,
        runId: id,
        args: { op: 'locate', cmd: 'status' },
      })
      const dir = value as string
      remember(dir, id)
      return dir
    },
    async screen(dir: string) {
      const ticket = ++sequence
      const prior = frame?.dir === dir ? frame : undefined
      const { value } = await call({
        method: 'screen',
        args: { dir, version: prior?.version, gitPath: process.env.PATH },
      })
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
        frame = { dir, version, state, history }
        cache = { dir, state, version, positions: new Map(positions) }
      }
      return { state, next }
    },
    async snapshot(dir: string) {
      const ticket = ++sequence
      const previous = cache?.dir === dir ? cache : undefined
      const { value } = await call({ method: 'snapshot', args: { dir, version: previous?.version } })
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
      await call({ method: 'markRead', args: { dir, id } }, sender)
    },
    watch(dir: string) {
      return watchRuntime({ method: 'watch', runId: runId(dir), workspace: ws, run: basename(dir), args: { dir } })
    },
    origin: expectedOrigin,
    async navigation() {
      return (await call({ method: 'navigation', args: {} })).value as ReturnType<
        typeof import('../workspaces/navigation.ts').localNavigation
      >
    },
    async validate(target: import('../workspaces/navigation.ts').Destination, run?: string) {
      if (expectedOrigin !== target.root) throw Error('Workspace changed')
      const { value } = await call({ method: 'navigation', args: { target, run } })
      if (run) remember(String(value), run)
      return value as string | undefined
    },
    async catalog() {
      return (await call({ method: 'catalog', args: { dir: '' } })).value as ReturnType<typeof runCatalog> & {
        workMode: import('../../store/settings.ts').WorkMode
        permissions?: 'ask' | 'auto'
        hasConversations?: boolean
        access: string
      }
    },
    async list() {
      return (await call({ method: 'list', args: { dir: '' } })).value as Summary[]
    },
    async usage(scope: UsageScope = 'project') {
      return (await call({ method: 'usage', args: { dir: '', scope } })).value as ReturnType<typeof workspaceUsage>
    },
    async create(message: string, agent: Route, a: Fields, files?: DraftImage[]) {
      originId(workspace(ws.root), expectedOrigin)
      checkSandbox(ws.root, agent, a.permissions !== 'ask')
      const { permissions, timeout, publish, vendors } = a
      const { value, runId: id } = await call({
        method: 'create',
        args: {
          dir: '',
          agent,
          message,
          expectedOrigin,
          permissions,
          members: a.members,
          remember: a.remember,
          defaultPermissions: a.defaultPermissions,
          timeout,
          publish,
          vendors,
          images: encodeImages(files),
        },
      })
      const dir = value as string
      if (id) remember(dir, id)
      return dir
    },
    async rename(dir: string, title: string) {
      return (await call({ method: 'rename', args: { dir, title } })).value as string
    },
    async decision(dir: string, id: string, message: string) {
      return (await call({ method: 'decision', args: { dir, id, message } })).wake
    },
    async stop(dir: string, name: string, attempt: string) {
      return (await call({ method: 'stop', args: { dir, attempt } }, name)).value as Fields | string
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
      const images = encodeImages(files)
      if (worker && startsOnMessage(worker)) {
        const assignment = {
          id: worker.id,
          state: worker.state,
          agent: worker.agent,
          attempts: worker.attempts.slice(-1).map((r) => ({ id: r.id })),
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
      await call({ method: 'chat', args: { dir, expected, message, images } }, name)
      return 'queued'
    },
  }
}
