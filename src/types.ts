// External JSON and optional provider-specific fields are validated at their use sites.
export type Fields = Record<string, any>
export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

// Persist the reservation and its child independently of any viewer lease.
export interface TerminalBinding {
  terminalId: string
  daemonEpoch: string
  reservationId: string
}
export interface ChildEvidence {
  pid: number
  startedAt: string
}

export type Checks = Record<string, string[]>
export type Tool = keyof typeof import('./agents/adapters.ts').adapters
export interface Route {
  restricted?: true
  // Native policy pinned to the Device conversation across resumes.
  deviceMode?: 'ask' | 'read' | 'edit' | 'plan' | 'auto'
  tool: Tool | 'native'
  provider: string
  vendor: string
  binary?: string
  model?: string
  effort?: string
  transport?: 'acp' | 'cli'
}
export type Installed = Route & { binary: string }
export interface AcpOptions {
  /** The agent whose adapter reads what the protocol leaves open: a sign-in prompt and the oldest release to run. */
  tool?: string
  old?: string
  model?: string
  effort?: string
  probe?: boolean
  catalog?: boolean
  env?: Record<string, string>
}
export interface AgentEvent {
  sid?: string
  ok?: boolean
  usage?: Fields
  actual?: string
  answer?: string
  delta?: string
  error?: unknown
}
export type AuthState = 'Signed in' | 'Signed out' | 'Ready' | 'Not ready' | 'Unknown'
export interface Adapter {
  auth?: {
    provider?: boolean
    supported?: (binary: string, cwd: string) => boolean
    check: (provider: string) => string[]
    parse: (code: number, output: string) => AuthState
    login: (provider: string) => string[]
  }
  openLive?: import('./agents/stream.ts').OpenLive
  /** Arguments that print the CLI's version and nothing else. Declare them once the real CLI is seen to honour them. */
  version?: string[]
  /** The newest real CLI this adapter was checked against, and how far: a session that recalled an earlier turn,
   *  or only the opening of its protocol. Without it, only stand-in CLIs have exercised the adapter. */
  checked?: { version: string; level: 'session' | 'handshake' }
  vendor?: string
  resume: string
  // Interactive CLI capabilities are distinct from managed (including ACP) resume.
  session?: {
    attach: string
    autoOpen?: boolean
    idPattern?: RegExp
    aliases?: string[]
    fork?: (id: string) => string[]
    nativeWorktree?: boolean
    storage?: (home: string, env?: NodeJS.ProcessEnv) => string
    active?: (binary: string, root: string, id: string) => boolean
  }
  effort?: boolean
  assign?: boolean
  modelHint?: RegExp
  modelPattern?: RegExp
  catalog?: string[]
  modelHints?: (binary: string, cwd: string) => { provider: string; model: string; efforts?: string[] }[]
  terminal?: boolean
  acp?: string[]
  // Use ACP unless a route asks for the CLI.
  acpDefault?: boolean
  /** The oldest release Fleet runs over ACP. The agent names its own release when the protocol opens. */
  acpMinimum?: string
  /** Whether a line the agent printed outside the protocol asks for a sign-in. Its answer would be read from stdin,
   *  where the protocol's own messages arrive. */
  asksSignIn?(line: string): boolean
  // Executable name when it differs from the tool ID.
  command?: string
  env?: Record<string, string>
  // Omitted by agents that Fleet drives over ACP alone.
  launch?(
    agent: Installed & { folder?: boolean },
    old: string | undefined,
    session: string | null,
    review: boolean,
    auto?: boolean,
  ): string[]
  event?(e: Fields): AgentEvent | undefined
  // A reply chunk that is the agent's own failure notice, not model prose.
  notice?(text: string): unknown
}
/** What a host can report before Fleet checks the session and checkout. */
export const processOutcomes = ['passed', 'failed', 'interrupted', 'timed_out'] as const
export type ProcessOutcome = (typeof processOutcomes)[number]
export const attemptOutcomes = [...processOutcomes, 'no_output', 'inspection_required', 'modified', 'mismatch'] as const
export type AttemptOutcome = (typeof attemptOutcomes)[number]
/** Where one attempt stands: still going, or how it ended. */
export type AttemptState = 'running' | AttemptOutcome
/**
 * Where a task stands. Before work starts it is waiting, reserved or starting. While an attempt runs and after it
 * ends, the task shows that attempt's state until Fleet verifies the result. `done` means the checks passed on its commit.
 */
export type TaskState =
  'pending' | 'claimed' | 'dispatching' | 'dispatch_failed' | 'native' | AttemptState | 'verification_failed' | 'done'
/** Where the leader stands between turns: not started yet, free, in a turn, or stopped until someone acts. */
export type LeaderState = 'queued' | 'idle' | 'running' | 'blocked'
/** What a saved record keeps about the processes behind it: the controller, the group it started and that group's guard. */
export interface Supervision {
  owner?: number
  pid?: number
  guard?: number
  startedAt?: string
}
/** Why a provider turned an attempt away. `unavailable` is an outage: the same request may work in a while. */
export const failures = ['login_required', 'quota_exhausted', 'unavailable'] as const
export type Failure = (typeof failures)[number]
export const sessionEvidence = [
  'unknown',
  'requested',
  'observed',
  'confirmed',
  'unverified',
  'mismatch',
  'host',
  'ephemeral',
] as const
/** One attempt by one agent: how it was started, what its log proves and how it ended. */
export interface Attempt extends Supervision, Isolated {
  id: string
  state?: AttemptState
  agent?: Route
  // How it was started.
  argv?: string[]
  transport?: Route['transport']
  acp?: AcpOptions
  log?: string
  /** A token of the live session that carries the turn. Absent for a process started per turn. */
  live?: string
  /** The native brief a host agent took the task with. */
  brief?: string
  // Session identity, and how far the log confirms it.
  session?: string | null
  requested?: string | null
  resuming?: boolean
  evidence?: (typeof sessionEvidence)[number]
  actual?: string
  actualEffort?: string
  unexpectedModel?: string
  authRejected?: boolean
  // How it ended.
  code?: number | null
  success?: boolean
  incomplete?: boolean
  failure?: Failure
  error?: string
  answer?: string
  tokens?: number
  note?: string
  userStopped?: boolean
  /** Permission requests answered by policy, without a person. */
  autoApproved?: number
  // A worker's checkout before and after.
  before?: string
  indexTree?: string
  tree?: string
  head?: string
  dirty?: boolean
  verifyOnly?: boolean
  changed?: string[]
  // A leader's turn.
  /** The message that handed the objective to this agent. */
  handoff?: string
  /** The clean state of the repository when the objective started. */
  startDigest?: string
  briefed?: boolean
  asked?: boolean
  /** Fleet actions taken before the turn, and whether the turn added any. */
  mark?: number
  progressed?: boolean
}
/** An attempt that starts a process of its own, which needs a command and a log to write. */
export type Launched = Attempt & { argv: string[]; log: string }
/** One unit of delegated work: its assignment, its checkout and every attempt at it. */
export interface Task {
  id: string
  agent: Route
  type: 'implement' | 'verify'
  goal: string
  state: TaskState
  paths: string[]
  after: string[]
  contracts: string[]
  skills?: string[]
  attempts: Attempt[]
  // Its checkout, once claimed.
  worktree?: string
  worktreeIdentity?: string
  branch?: string
  base?: string
  /** The commit it finished with, the paths that commit changed and the protected ones among them. */
  commit?: string
  changed?: string[]
  protected?: string[]
  /** Checkouts of earlier assignments, kept until cleanup. */
  retained?: string[]
  cleaned?: boolean
  // Starting an attempt.
  dispatch?: { id: string; pid: number; startedAt: string }
  dispatchError?: string
  dispatchFailures?: number
  separateStartFailures?: boolean
  attemptLimit?: number
  /** A terminal a person has open on its session. */
  attachment?:
    | { version: 1; kind: 'process'; id: string; pid: number; startedAt: string }
    | {
        version: 1
        kind: 'pane'
        id: string
        binding: TerminalBinding
        attempt: string
        writer: string
        child?: ChildEvidence
      }
  // What it waits for.
  gate?: string
  rejected?: string
  userStopped?: boolean
  // Moving the work to another agent.
  transfer?: { tree: string; summary?: string; reason?: string; from?: string }
  hostChange?: { from: string; to: string; summary?: string }
  // Verification of its result.
  checking?: CheckRecord
  verification?: CheckRecord
  failedChecks?: (Partial<CheckRecord> & { reason?: string })[]
  checkCount?: number
  /** Review findings it was reopened to repair. */
  findings?: string[]
}
/** A task in the checkout it was claimed into. */
export type Claimed = Task & { worktree: string; branch: string; base: string }
/** A task with the commit it finished with. */
export type Done = Task & { base: string; commit: string; changed: string[]; protected: string[] }
export interface ImageFile {
  index: number
  path: string
  mimeType: string
}
/** One durable event between participants. Every kind shares the routing fields, and a kind adds its own. */
export interface Message {
  /** Set by the Runtime on a rule's opening objective. */
  automation?: string
  subject?: string
  priority?: 'normal' | 'high' | 'urgent'
  threadId?: string
  payload?: Record<string, unknown>
  id: string
  /** The Run and participant it came from. */
  source: string
  from: string
  to: string
  kind: string
  /** The kind again, under the name older readers of history use. */
  type: string
  at: string
  body: string
  status: 'cancelled' | 'queued' | 'claimed' | 'unconfirmed' | 'uncertain' | 'processed'
  /** The attempt it belongs to, and the task it concerns. */
  attempt?: string
  task?: string
  /** Stable target at submission, even if delivery later moves to a new attempt. */
  remoteTarget?: string
  /** The sender's idempotency key. */
  key?: string
  /** The message this one answers. */
  reply?: string
  required?: boolean
  /** When the recipient may take it up. It stays queued until then. */
  notBefore?: string
  duplicate?: boolean
  images?: ImageFile[]
  files?: { index: number; name: string; path: string }[]
  attachmentDigest?: string
  /** The turn that took it up, and the turns that did so before without finishing. */
  turn?: string
  previousTurns?: string[]
  ack?: { by: string; at: string }
  // decision_gate
  options?: string[]
  approval?: boolean
  permission?: boolean
  // Protocol-supplied one-shot option indices. Never infer consent from display labels.
  toolChoices?: { allow_once: number; reject_once: number; command: string; reason?: string }
  // decision_resolved
  answeredByDevice?: string
  gateId?: string
  question?: string
  // worker_done and dispatch_failed
  dispatchOwner?: number
  outcome?: 'succeeded' | 'failed'
  phase?: TaskState
  failure?: Attempt['failure']
  // handoff
  goal?: string
  summary?: string
  reason?: string
  fromVendor?: string
  toVendor?: string
  // publication_allowed
  grant?: Publication
}
/** Work done in a checkout of its own, which is removed afterwards unless the code in it was changed. */
export interface Isolated {
  worktreeIdentity?: string
  worktree?: string
  cleaned?: boolean
}
/** Checks and reviews outlast the shell command that asks for them. A managed leader gets a receipt at once and the
 *  outcome as an event, the same way a worker reports. */
export interface Background {
  started(receipt: Fields): void
  /** Runs in the transaction that records the outcome, so neither is saved without the other. */
  settled(s: Run, record: CheckRecord, originatingTurn?: string): void
}
/** One run of the required checks against a commit. */
export interface CheckRecord extends Supervision, Isolated {
  id: string
  commit: string
  state?: 'running' | 'pass' | 'fail' | 'superseded' | 'review_required'
  /** What prepared the checkout before the checks ran. */
  setup?: Fields[]
  checks: Fields[]
  /** The verification whose results stand for this commit, when the same checks already passed on it. */
  checksFrom?: string
  /** The attempt whose result a verification covers. */
  attempt?: string
  error?: string
}
/** One review of a commit, or of a design before implementation: its checks and the reviewer's verdict. */
export interface Audit extends CheckRecord {
  state: NonNullable<CheckRecord['state']>
  reviewAttempt?: Attempt
  /** The design under review. Absent when the audit covers a commit's changes. */
  plan?: Fields
  /** Whether the commit touches protected paths and so needs an approval record. */
  protected?: boolean
  /** The reviewer's verdict as it was returned. */
  review?: Fields
  /** What to do after a failed design review. */
  next?: string
}
/** The agent that plans and coordinates a Run: its objective and every turn it took. */
export interface Leader {
  id: 'leader'
  attachment?: Task['attachment']
  agent: Route
  goal: string
  state: LeaderState
  /** Its turns, oldest first. Each turn is one attempt. */
  attempts: Attempt[]
  /** Seconds one turn may take. */
  timeout?: number
  turnLimit?: number
  /** Fleet actions it has taken, which tell a turn that made progress from an idle one. */
  actions?: number
  /** The question it waits on. */
  gate?: string
  error?: string
  userStopped?: boolean
  /** Explicit owner-facing explanation for one reviewed change, never a transcript. */
  rationale?: { audit: string; body: string }
  /** The turn a wake was already retried for. */
  preflight?: string
}
/** Permission to publish one audited commit to a specific branch. */
export interface Publication {
  repo: string
  branch: string
  base: string
  head: string
  audit: string
  draft: boolean
}

export interface PullRequest extends Omit<Publication, 'audit'> {
  number: number
  url: string
  state: 'OPEN' | 'CLOSED' | 'MERGED'
  review: string
  ci: 'unknown' | 'none' | 'failed' | 'pending' | 'passed'
  checks: { name: string; state: string }[]
  stale: boolean
  updated: string
}

export interface PullRequestFollowUp extends Omit<Publication, 'draft'> {
  number: number
  url: string
  startRepairs: number
  rounds: string[]
  phase:
    | 'review'
    | 'checks'
    | 'blocked'
    | 'conflict'
    | 'unresolved'
    | 'repairing'
    | 'merging'
    | 'paused'
    | 'merged'
    | 'closed'
    | 'exhausted'
    | 'failed'
  notification?: 'sent' | 'unconfirmed'
  pushing?: string
  pid?: number
  startedAt?: string
  error?: string
}

/** The origin links the new Run to the conversation in the launch transaction. */
export interface WorkPublication {
  mode: NonNullable<Run['autoPublish']>
  repo: string
}

export type StartRequest = { key: string; request: string; origin?: import('./store/db/conversations.ts').WorkOrigin }

/** A pinned plan supplies the checkout, authorized routes and evidence requirements together. */
interface RunPlan {
  ref: string
  workspace: string
  routes: Route[]
  reviewer: Route
  checks: Checks
  setup?: Checks
  complexity?: 'small' | 'standard' | 'complex'
  design?: string
  cross?: boolean
  detected?: string[]
  singleVendorReason?: string
}

type ProjectMember = { name: string; base: string; source: string; checkout: string; identity: string }
export type ProjectTask = { parent: string; branch: string; members: ProjectMember[]; identity: string }

/** One collaboration on one objective. A conversation can precede the plan, and a plan can run without a leader. */
export interface Run extends Partial<RunPlan> {
  name: string
  title?: string
  root: string
  base: string
  updated: string
  startRequest?: Omit<StartRequest, 'origin'> & {
    linked?: true
    automation?: { id: string; active: boolean; publication?: WorkPublication }
  }
  project?: ProjectTask
  remoteTeam?: string

  // Startup policy belongs to the user who started the Run.
  vendors: string[]
  permissions: 'ask' | 'auto'
  autoPublish?: 'draft' | 'ready' | 'merge'

  leader?: Leader
  limit: number
  tasks: Task[]
  mail: Message[]

  audits: Audit[]
  reviewerChanges?: { previous: Route; summary?: string; at: string }[]
  designApproval?: string
  owner?: { commit: string; record: string }
  gated?: string
  repairs?: number
  publication?: Publication
  pr?: PullRequest
  follow?: PullRequestFollowUp
}

/** The store assigns the update time on the first write. */
export type NewRun = Omit<Run, 'updated' | 'startRequest'> & { startRequest?: StartRequest }
export type PlannedRun = Run & RunPlan
