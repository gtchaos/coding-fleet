import { need } from '../../governance/git.ts'
import type { Assignment } from '../orchestration/dispatch.ts'
import type { RuntimeArgs, OperationArgs, EncodedImage, MailboxArgs, Notice } from './arguments.ts'
import type { DraftImage } from '../../store/images.ts'
import type { LeaderResult, WorkerResult } from './completion.ts'
import type { workspace } from '../../store/workspace.ts'
export const methods = ['inbox', 'ack', 'send', 'reply', 'ask', 'gates'] as const satisfies MailboxMethod[]
export type MailboxMethod = keyof MailboxArgs
export function isMailboxMethod(cmd: string): cmd is MailboxMethod {
  return methods.some((m) => m === cmd)
}
type Caller = {
  runId?: string
  workspace: ReturnType<typeof workspace>
  run?: string
  role?: string
  turn?: string
  name?: string
  wakeEnv?: NodeJS.ProcessEnv
}
// Keep the method and its arguments together when narrowing a request.
export type Payload<M extends keyof RuntimeArgs = keyof RuntimeArgs> = {
  [K in M]: { method: K; args: RuntimeArgs[K] } & (K extends 'shell'
    ? { grant?: import('../../store/grants/repository.ts').GrantRef }
    : unknown)
}[M]
export type RuntimeRequest<M extends keyof RuntimeArgs = keyof RuntimeArgs> = Caller & Payload<M>
export interface RuntimeResult {
  runId?: string
  value: unknown
  liveWake?: boolean
  wake?: string
  notice?: Notice
}
export type RpcRequest = RuntimeRequest | DispatchRequest | HostRequest

export function requestTimeout(request: RpcRequest) {
  // Checkout filters can take minutes. A timeout here restores the TUI
  // draft while the server can still commit and wake its first turn.
  if (request.method === 'create' && request.args.members !== undefined) return 0
  if (request.method === 'storage') return 0
  if (request.method === 'operation') return 0
  if (request.method === 'inspect' && request.args.op === 'logs' && request.args.follow) return 0
  if (request.method === 'job') return request.job.kind === 'resume' ? 0 : 150000
  return request.method === 'dispatch' || request.method === 'finishWorker' ? 120000 : 30000
}
export const requestLimit = 48 * 1024 * 1024

export function encodeImages(images: DraftImage[] = []) {
  return images.map(({ bytes, ...fields }) => ({ ...fields, bytes: Buffer.from(bytes).toString('base64') }))
}

export function images(input: EncodedImage[] = []): DraftImage[] {
  need(Array.isArray(input), 'Invalid image attachments')
  return input.map((image) => {
    need(
      Number.isSafeInteger(image?.index) && typeof image.mimeType === 'string' && typeof image.bytes === 'string',
      'Invalid image attachment',
    )
    const bytes = Buffer.from(image.bytes, 'base64')
    need(bytes.toString('base64') === image.bytes, 'Invalid image encoding')
    return { index: image.index, mimeType: image.mimeType, bytes }
  })
}

type WorkerOptions = {
  timeout: number
  'verify-only'?: boolean
  once?: boolean
} & (
  | { assignment: Assignment; message: string; images?: EncodedImage[] }
  | { assignment?: never; message?: never; images?: never }
)

export type WorkerLaunch = WorkerOptions & Pick<Caller, 'workspace' | 'role' | 'turn'> & { name: string }

// The worker host adds its own identity before the Runtime reserves the assignment.
export type DispatchRequest = Omit<Caller, 'name'> & {
  method: 'dispatch'
  name: string
  args: WorkerOptions & { dir: string; pid: number; dispatchId: string }
}

export type BackgroundJob =
  | { kind: 'worker'; worker: WorkerLaunch }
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
  'remoteAgents',
  'remoteProjects',
  'remoteCode',
] as const satisfies (keyof OperationArgs)[]
export type OperationPayload = {
  [K in keyof OperationArgs]: { op: K; args: OperationArgs[K] }
}[keyof OperationArgs]
export type Operation = { dir: string; name?: string; sub?: string } & OperationPayload
export type OperationRequest = Operation & { method: 'operation'; cwd: string; env: NodeJS.ProcessEnv }
export interface PaneStreamRequest {
  method: 'paneStream'
  target: import('../orchestration/panes.ts').PaneTarget
  expected?: string
  size: import('../terminal/native.ts').PaneSize
  env: NodeJS.ProcessEnv
}
export type SessionRequest = { runId?: string; dir: string; env: NodeJS.ProcessEnv } & (
  | { method: 'leaderStream' }
  | { method: 'attachSession'; name: string; attempt?: string | null }
)
/** Watch a conversation that has no Run. Its turns belong to a host the Runtime shares between viewers. */
export type ConversationStreamRequest = {
  method: 'conversationStream'
  root: string
  conversation: string
  /** Where the caller's agent keeps sessions. */
  storage: string
  env: NodeJS.ProcessEnv
  role?: string
  turn?: string
}
export type HostRequest = { runId?: string } & (
  | { method: 'paneList'; root: string; dir: string; env: NodeJS.ProcessEnv }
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
  | { method: 'finishLeader'; dir: string; pid: number; attempt: LeaderResult }
  | {
      method: 'finishWorker'
      dir: string
      pid: number
      name: string
      attempt: string
      result: WorkerResult
      wakeEnv?: NodeJS.ProcessEnv
    }
)
