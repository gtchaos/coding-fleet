import { readFileSync } from 'node:fs'
import type { DraftImage } from '../store/images.ts'
import { isRecord, type Failure, type Fields, type ImageFile, type Installed } from '../types.ts'
import { spawn } from 'node:child_process'
import { guard } from './guard.ts'

/** What tells Fleet that a command comes from an agent's turn, and from which one. */
export const turnEnv = ['FLEET_ROLE', 'FLEET_TURN', 'FLEET_RUN'] as const
/** The environment for a process that is not an agent's turn: everything except what identifies one. */
export const cleanEnv = (env = process.env) =>
  Object.fromEntries(Object.entries(env).filter(([k]) => !(turnEnv as readonly string[]).includes(k)))

// A refused native policy must never fall back to another launch path.
export class SessionPolicyError extends Error {}

export type LiveOptions = {
  workers?: boolean
  old?: string
  auto: boolean
  token: string
  signal?: AbortSignal
  onSpawn?: (pid: number) => void
}
export type OpenLive = (
  agent: Installed,
  cwd: string,
  env: NodeJS.ProcessEnv,
  opts: LiveOptions,
) => Promise<LiveSession>

export interface LiveHooks {
  onSession?: (sid: string) => void
  onProgress?: (text: string) => void
  onDelta?: (text: string) => void
  onTool?: (label: string, id?: string) => void
  onPhase?: (phase: string) => void
  onLog?: (event: Fields) => void
  /** Answers a permission request of this turn. Without it every request is refused. */
  permit?: Permit
}

/** An agent asks before it acts. The request has ACP's shape whatever the transport, so one policy
 *  answers them all. The answer is an option the agent offered, or nothing to refuse. */
export type Permit = (request: Fields, withdrawn: AbortSignal) => Promise<string | undefined>
type Answer = { optionId?: string; withdrawn: boolean }

/** Answers permission requests one at a time, in the order they arrived, while the agent's other
 *  output keeps flowing. A request the agent withdraws first is reported as withdrawn, never answered. */
export function permissionQueue(
  permit: Permit,
  reply: (id: unknown, answer: Answer, request: Fields) => void,
  fail: (error: Error, id: unknown, request: Fields) => void,
) {
  const open = new Map<unknown, AbortController>()
  let answers = Promise.resolve()
  return {
    /** Requests neither answered nor withdrawn. */
    get waiting() {
      return [...open.values()].filter((withdrawn) => !withdrawn.signal.aborted).length
    },
    ask(id: unknown, request: Fields) {
      if (open.has(id)) return
      const withdrawn = new AbortController()
      open.set(id, withdrawn)
      answers = answers.then(async () => {
        try {
          const optionId = withdrawn.signal.aborted ? undefined : await permit(request, withdrawn.signal)
          reply(id, { optionId, withdrawn: withdrawn.signal.aborted }, request)
        } catch (e) {
          fail(e instanceof Error ? e : Error(String(e)), id, request)
        } finally {
          open.delete(id)
        }
      })
    },
    withdraw(id: unknown) {
      open.get(id)?.abort()
    },
    /** The turn is over. Whatever is still open can no longer be answered. */
    withdrawAll() {
      for (const withdrawn of open.values()) withdrawn.abort()
    },
    settled: () => answers,
  }
}

/** A turn's time limit. It covers the agent's work only, so it stops while a person decides. */
export function turnClock(ms: number, expire: () => void) {
  let remaining = ms,
    started = 0,
    holds = 0,
    over = false,
    timer: NodeJS.Timeout | undefined
  const arm = () => {
    started = performance.now()
    timer = setTimeout(
      () => {
        over = true
        expire()
      },
      Math.max(0, remaining),
    )
  }
  arm()
  return {
    hold() {
      if (holds++ || over) return
      clearTimeout(timer)
      remaining -= performance.now() - started
    },
    release() {
      if (!--holds && !over) arm()
    },
    stop() {
      over = true
      clearTimeout(timer)
    },
  }
}

/** One turn's answer to permission requests. Its clock stops while each request waits. */
export function turnPermit(
  permit: Permit | undefined,
  clock: Pick<ReturnType<typeof turnClock>, 'hold' | 'release'> | undefined,
): Permit {
  return async (request, withdrawn) => {
    if (!permit) return
    clock?.hold()
    try {
      return await permit(request, withdrawn)
    } finally {
      clock?.release()
    }
  }
}

/** How long an agent has to confirm that a turn it was asked to stop is over. */
export const stopGrace = 2000

export interface LiveTurnResult {
  proposal?: true
  timedOut?: boolean
  ok: boolean
  session?: string
  answer: string
  tokens?: number
  error?: string
  failure?: Failure
}

type TurnImage = ImageFile | DraftImage

export function imageData(image: TurnImage) {
  return 'bytes' in image ? Buffer.from(image.bytes).toString('base64') : readFileSync(image.path, 'base64')
}

export interface LiveSession {
  readonly acceptsImages: boolean
  readonly tool: string
  readonly token: string
  readonly sessionId?: string
  readonly requestedId?: string
  readonly pid?: number
  readonly closed: boolean
  turn(prompt: string, hooks: LiveHooks, timeoutMs: number, images?: TurnImage[]): Promise<LiveTurnResult>
  interrupt(): void
  close(): void
}

/** Whether a failure notice names an outage of the provider or the network. Read it only from an error the CLI
 *  reported, never from what a model wrote. */
export const outage = (detail: string) =>
  /\b(?:overloaded(?:_error)?|service[ _]unavailable|bad gateway|gateway time-?out|internal server error|rate[ _]limit(?:ed|_error|_exceeded)?|too many requests|stream disconnected|connection (?:reset|refused|error)|network error|fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|(?:api error|status|http)[ :]*(?:429|50[0234]|529))\b/i.test(
    detail,
  )

export function classifyFailure(detail: string): Failure | undefined {
  if (
    /\b(?:unauthenticated|authentication_error|(?:login|session|token|credentials?)[ _-](?:has |have )?expired|invalid_grant|please (?:log|sign) in again|authentication required)\b/i.test(
      detail,
    )
  )
    return 'login_required'
  if (
    /\b(?:quota[ _-](?:has been |is )?(?:exhausted|exceeded|depleted)|insufficient[ _-]quota|out of quota|exceeded your current quota|usage limit (?:has been )?(?:reached|exceeded)|(?:hit|reached) your usage limit|exhausted (?:your |the )?(?:model )?quota|resource_exhausted)\b/i.test(
      detail,
    )
  )
    return 'quota_exhausted'
  if (outage(detail)) return 'unavailable'
}

function tokenCount(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
}

export function extractTokens(usage: unknown): number | undefined {
  if (!isRecord(usage)) return undefined
  const input = usage.input_tokens ?? usage.inputTokens ?? usage.input
  const output = usage.output_tokens ?? usage.outputTokens ?? usage.output
  const reported = usage.totalTokens ?? usage.total_tokens ?? usage.total
  if (reported != null) return tokenCount(reported) ? reported : undefined
  // Pi separates cache reads and writes. Codex cached_input_tokens is already in input.
  const parts = [input, output, usage.cacheRead ?? 0, usage.cacheWrite ?? 0]
  if (!parts.every(tokenCount)) return
  const total = parts.reduce((sum, n) => sum + n, 0)
  return Number.isSafeInteger(total) ? total : undefined
}

export function killGroup(pid?: number) {
  if (!pid) return
  try {
    process.kill(-pid, 'SIGTERM')
  } catch {}
  setTimeout(() => {
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {}
  }, 400).unref()
}

/** Start the agent of a protocol session in a process group of its own. This process alone reaches it, over
 *  its pipes, so a guard ends the group should this process die first. `end` ends it now. */
export function startAgent(
  binary: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  { signal, onSpawn }: LiveOptions,
) {
  const child = spawn(binary, args, { cwd, env, detached: true, stdio: ['pipe', 'pipe', 'ignore'] })
  const keeper = child.pid ? guard(child.pid) : undefined
  child.once('exit', () => keeper?.dismiss())
  const kill = () => killGroup(child.pid)
  signal?.addEventListener('abort', kill, { once: true })
  try {
    if (child.pid) onSpawn?.(child.pid)
  } catch (error) {
    kill()
    throw error
  }
  return {
    child,
    end() {
      signal?.removeEventListener('abort', kill)
      try {
        child.stdin.end()
      } catch {
        /* Already closed. */
      }
      kill()
    },
  }
}
