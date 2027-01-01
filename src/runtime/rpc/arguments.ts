import type { AutomationAction } from '../automations/rules.ts'
import type { ConversationAction, Bound } from '../conversations/actions.ts'
import type { PermissionAnswer } from '../agent-session/live-stream.ts'
import type { RemoteMethod } from '../../shared/protocol/actions.ts'
import type { DraftImage } from '../../store/images.ts'
import type { UsageScope } from '../../store/usage.ts'
import type { workspace } from '../../store/workspace.ts'
import type { Message, Route, Run } from '../../types.ts'

export type EncodedImage = Omit<DraftImage, 'bytes'> & { bytes: string }
type Policy = { permissions?: Run['permissions']; publish?: Run['autoPublish']; vendors?: string }
type GateOptions = { key?: string; approval?: boolean; option?: string[] }
type Instruction = {
  message: string
  key?: string
  subject?: string
  priority?: Message['priority']
  'thread-id'?: string
  'require-ack'?: boolean
  payload?: string
}

export type MailboxArgs = {
  inbox: { id?: string; take?: boolean; pending?: boolean; limit?: string; ack?: string[] }
  ack: { messageIds: string[] }
  send: (Instruction & { note?: never }) | { note: string; message?: never }
  ask: GateOptions & { owner?: boolean; human?: boolean; timeout: number }
  reply: { message: string }
  gates: { sub?: undefined } | ({ sub: 'create'; message: string } & GateOptions) | { sub: 'resolve'; message: string }
}

export type ConversationArgs =
  | { op: 'devicePolicy' }
  | { op: 'deviceActivity'; grant: import('../../devices/registry.ts').GrantRef }
  | { op: 'recoverDevices'; grant: import('../../devices/registry.ts').GrantRef }
  | {
      op: 'device'
      grant: import('../../devices/registry.ts').GrantRef
      action: import('../conversations/device.ts').DeviceAction
    }
  | AutomationAction
  | ConversationAction<EncodedImage>
  | { op: 'stop'; conversation: string; attempt: string }
  | ({ op: 'answer' } & PermissionAnswer & Bound)

type Device = { device: string; origin: string; revision?: number }
export type Inspection =
  | { op: 'list' | 'status' | 'history' | 'session' | 'brief' | 'diff' | 'report'; dir?: string }
  | { op: 'locate'; cmd: string; chatFirst?: boolean; resume?: string }
  | { op: 'progress'; dir: string; after?: string; offset?: number }
  | {
      op: 'logs'
      dir?: string
      attempt?: string | null
      tail?: number
      follow?: boolean
      stderr?: boolean
      raw?: boolean
    }
  | { op: 'observe'; selected?: string; toolPath?: string; checkHead?: boolean; approval?: Device; passive?: true }
  | { op: 'chatHistory'; selected: string; mode: 'before' | 'message'; cursor: string; approval?: Device }

export type RunArgs = {
  watch: { dir: string }
  screen: { dir: string; version?: string; gitPath?: string }
  snapshot: { dir: string; version?: string }
  markRead: { dir: string; id: string }
  chat: { dir: string; expected: string | null; message: string; images?: EncodedImage[] }
  decision: { dir: string; id: string; message: string }
  rename: { dir: string; title: string }
  stop: { dir: string; attempt: string }
}
export type WorkspaceArgs = {
  access: { committed: boolean }
  list: { dir?: string }
  catalog: { dir?: string }
  navigation: { dir?: string; target?: import('../workspaces/navigation.ts').Destination; run?: string }
  usage: { dir?: string; scope?: UsageScope }
  storage: { action: string; target?: string; confirm?: boolean }
  create: Policy & {
    expectedOrigin?: string
    dir?: string
    permissions: Run['permissions']
    timeout?: number
    message: string
    agent: Route
    members?: string
    remember?: boolean
    defaultPermissions?: boolean
    images?: EncodedImage[]
  }
}
export type RuntimeArgs = MailboxArgs &
  WorkspaceArgs &
  RunArgs & {
    answer: { id: string; wait: number }
    inspect: Inspection
    conversation: ConversationArgs
    shell: import('../terminal/protocol.ts').TerminalCall
    runtimeStatus: { instance?: undefined; inventory?: true }
    restartIdle: { instance: string }
  } & Record<RemoteMethod, Device & { input: Record<string, unknown> }>

type Target = { attempt?: string; session?: string }
type AgentOptions = Partial<Pick<Route, 'provider' | 'model' | 'effort' | 'transport'>> & { agent?: string }
type Launch = { timeout: number; once?: boolean; 'verify-only'?: boolean }
export type Notice = { event: string; title: string; body: string; run: string; root: string }
export type OperationArgs = {
  init: Policy & { repo?: string; run?: string }
  start: Policy & AgentOptions & { repo?: string; run?: string; members?: string; timeout: number; key?: string }
  wake: Record<string, never>
  dispatch: Launch & { dispatch?: string; wait?: boolean }
  resume: Launch & Target
  handoff: Target &
    AgentOptions & {
      tool: string
      // Only task and reviewer handoffs require a summary.
      summary?: string
      reason?: string
      'native-stopped'?: boolean
      reviewer?: string
      once?: boolean
    }
  pr: {
    linked?: { conversation: string; run: string; head: string; number: number; transferId: string | null }
    base?: string
    draft?: boolean
    title?: string
    body?: string
    channel?: string
    mention?: string
    request?: string
    retry?: boolean
  }
  approve: { commit: string; reason: string }
  repair: { commit: string; reason: string; plan: string }
  claim: Record<string, never>
  finish: Target & { timeout: number }
  cleanup: { retained?: boolean }
  bind: { brief: string; session: string; tokens?: string; model?: string; effort?: string; ack?: string[] }
  gate: { auditId?: string; rationale?: string }
  audit: { review?: string; timeout: number; once?: boolean; design?: boolean }
  notify: { preview: true } | { preview?: false; words: string[]; chat?: boolean; revision?: string }
  notice: Notice
  fork: { attempt?: string }
  attachTarget: Record<string, never>
  remoteAgents: import('../jobs/agent-update.ts').AgentTarget
  remoteProjects: Device & { ws: ReturnType<typeof workspace>; branch: string }
  remoteCode: Device & {
    ws: ReturnType<typeof workspace>
    input: Record<string, unknown>
    action: 'repository' | 'publish' | 'merge'
  }
}
