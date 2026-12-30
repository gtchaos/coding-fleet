import type { RemoteMethod } from '../../remote/access.ts'
import type { DraftImage } from '../../store/images.ts'
import type { Fields, Attempt } from '../../types.ts'
import type { workspace } from '../../store/workspace.ts'
export const methods = ['inbox', 'ack', 'send', 'reply', 'ask', 'gates'] as const
export type MailboxMethod = (typeof methods)[number]
export function isMailboxMethod(cmd: string): cmd is MailboxMethod {
  return methods.some((m) => m === cmd)
}
export type DashboardMethod =
  | RemoteMethod
  | 'runtimeStatus'
  | 'restartIdle'
  | 'watch'
  | 'screen'
  | 'inspect'
  | 'markRead'
  | 'chat'
  | 'access'
  | 'catalog'
  | 'create'
  | 'snapshot'
  | 'list'
  | 'usage'
  | 'storage'
  | 'decision'
  | 'rename'
  | 'stop'
  | 'dispatch'
  | 'conversation'
export interface RuntimeRequest {
  runId?: string
  method: MailboxMethod | DashboardMethod | 'answer'
  workspace: ReturnType<typeof workspace>
  run?: string
  role?: string
  turn?: string
  name?: string
  args: Fields
  wakeEnv?: NodeJS.ProcessEnv
}
export interface RuntimeResult {
  runId?: string
  value: unknown
  liveWake?: boolean
  wake?: string
  notice?: { event: string; title: string; body: string; run: string; root: string }
}
export function requestTimeout(request: RuntimeRequest | HostRequest) {
  // Checkout filters can take minutes. A timeout here restores the TUI
  // draft while the server can still commit and wake its first turn.
  if (request.method === 'create' && request.args.members !== undefined) return 0
  if (request.method === 'storage') return 0
  if (request.method === 'operation') return 0
  if (request.method === 'inspect' && request.args.follow) return 0
  if (request.method === 'job') return request.job.kind === 'resume' ? 0 : 150000
  return request.method === 'dispatch' || request.method === 'finishWorker' ? 120000 : 30000
}
export const requestLimit = 48 * 1024 * 1024

export function images(input: { index: number; mimeType: string; bytes: string }[] = []): DraftImage[] {
  return input.map(({ index, mimeType, bytes }) => ({ index, mimeType, bytes: Buffer.from(bytes, 'base64') }))
}

export type BackgroundJob =
  | { kind: 'worker'; worker: Fields }
  | { kind: 'wake'; live?: boolean }
  | { kind: 'follow' | 'view' | 'open' }
  | { kind: 'resume'; name: string; attempt: string; session?: string }

export type FollowAction =
  { op: 'claim'; retry: boolean } | { op: 'release'; startedAt: string; error?: string } | { op: 'pause' }
export const operations = [
  'init',
  'start',
  'wake',
  'resume',
  'handoff',
  'dispatch',
  'pr',
  'approve',
  'repair',
  'claim',
  'finish',
  'cleanup',
  'bind',
  'gate',
  'audit',
  'notify',
  'notice',
  'fork',
  'attachTarget',
  'remoteCode',
] as const
export type Operation = {
  op: (typeof operations)[number]
  dir: string
  name?: string
  sub?: string
  args: Fields
}
export type OperationRequest = Operation & { method: 'operation'; cwd: string; env: NodeJS.ProcessEnv }
export type SessionRequest = { runId?: string; dir: string; env: NodeJS.ProcessEnv } & (
  | { method: 'leaderStream' }
  | { method: 'attachSession'; name: string; attempt?: string | null }
)
/** Watch a conversation that has no Run. Its turns belong to a host the Runtime shares between viewers. */
export type ChatStreamRequest = {
  method: 'conversationStream'
  root: string
  conversation: string
  env: NodeJS.ProcessEnv
  role?: string
  turn?: string
}
export type HostRequest = { runId?: string } & (
  | { method: 'terminal'; dir: string; env: NodeJS.ProcessEnv; name: string; attempt?: string }
  | OperationRequest
  | { method: 'prMonitor'; dir: string; pid: number; action: FollowAction }
  | {
      method: 'control'
      role?: string
      turn?: string
      run?: string
      dir: string
      pid: number
      name: string
      attempt?: string
      session?: string
      command: 'stop' | 'recover'
    }
  | { method: 'job'; dir: string; env: NodeJS.ProcessEnv; job: BackgroundJob }
  | { method: 'finishLeader'; dir: string; pid: number; attempt: Attempt }
  | {
      method: 'finishWorker'
      dir: string
      pid: number
      name: string
      attempt: string
      result: Fields
      wakeEnv?: NodeJS.ProcessEnv
    }
)

// Both endpoints project the receipt. Launch arguments, environment and
// session ownership always come from the reservation, never from the result.
export function leaderResult(attempt: Attempt) {
  const {
    id,
    live,
    code,
    state,
    answer,
    error,
    success,
    failure,
    incomplete,
    tokens,
    evidence,
    session,
    actual,
    actualEffort,
    unexpectedModel,
    authRejected,
  } = attempt
  return {
    id,
    live,
    code,
    state,
    answer,
    error,
    success,
    failure,
    incomplete,
    tokens,
    evidence,
    session,
    actual,
    actualEffort,
    unexpectedModel,
    authRejected,
  }
}
