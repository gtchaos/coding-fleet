import {
  isRecord,
  type Adapter,
  type Run,
  type ProcessOutcome,
  type Fields,
  type Route,
  type Tool,
  type AcpOptions,
  type Attempt,
  type Supervision,
} from '../types.ts'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { need, text } from '../governance/git.ts'

import { adapters } from './adapters.ts'
import { converse } from './acp.ts'
import { cleanEnv, turnEnv, extractTokens, classifyFailure } from './stream.ts'
import { guard } from './guard.ts'
export { cleanEnv, turnEnv }
export { piArgs } from './pi.ts'

const tools: string[] = Object.keys(adapters)
const aliases = new Map(
  Object.entries({
    'openai-codex': 'openai',
    'google-vertex': 'google',
    'google-gemini-cli': 'google',
    glm: 'zhipuai',
    zai: 'zhipuai',
    kimi: 'moonshotai',
    'kimi-coding': 'moonshotai',
  }),
)
const token = /^[a-z0-9][a-z0-9_.-]{0,80}$/
export function vendorList(value?: string) {
  if (value === undefined) return []
  const ids = value.split(',').map((v) => v.trim().toLowerCase())
  need(
    ids.every((v) => token.test(v)),
    'Use comma-separated vendor IDs',
  )
  return [...new Set(ids.map((v) => aliases.get(v) ?? (tools.includes(v) ? adapters[v as Tool].vendor : null) ?? v))]
}

export function discover(env = process.env) {
  const found: Record<string, string> = {}
  for (const name of tools) {
    for (const dir of (env.PATH ?? '').split(':').filter(path.isAbsolute)) {
      const bin = path.join(dir, adapters[name as Tool].command ?? name)
      try {
        fs.accessSync(bin, fs.constants.X_OK)
        if (fs.statSync(bin).isFile()) {
          found[name] = bin
          break
        }
      } catch {}
    }
  }
  return found
}

export function route(input: Fields): Route {
  return hostRoute(input, process.env)
}
export function validModelName(model: unknown): model is string {
  return text(model) && /^[\w][\w.:/@+() -]{0,127}$/.test(model)
}

export function hostRoute(input: Fields, env: NodeJS.ProcessEnv): Route {
  const { tool, provider, model, effort } = input ?? {}
  need(tools.includes(tool) || tool === 'native', 'Unknown agent tool')
  const adapter = adapters[tool as Tool]
  // An explicit CLI choice is recorded only where ACP is the default, so pinned routes compare equal.
  const transport =
    input.transport === 'cli'
      ? adapter?.acpDefault
        ? 'cli'
        : undefined
      : (input.transport ?? (adapter && (!adapter.launch || adapter.acpDefault) ? 'acp' : undefined))
  need(input.transport !== 'cli' || adapter?.launch, 'Unsupported transport')
  need(transport === undefined || transport === 'cli' || (transport === 'acp' && adapter?.acp), 'Unsupported transport')
  const id = adapter?.vendor ?? provider
  need(typeof id === 'string' && token.test(id) && (!provider || id === provider), 'Invalid agent provider')
  const vendor = aliases.get(id) ?? id
  if (model !== undefined) need(validModelName(model), 'Invalid model')
  if (adapter?.modelPattern) need(adapter.modelPattern.test(model ?? ''), 'Select a Gemini model from agy models')
  if (adapter && !adapter.vendor) need(model, 'A confirmed backend model is required')
  if (effort !== undefined)
    need(
      (adapter?.effort || tool === 'native') && ['minimal', 'low', 'medium', 'high', 'xhigh'].includes(effort),
      'Unsupported effort',
    )
  const binary = discover(env)[tool]
  need(binary || tool === 'native', 'Missing CLI: ' + tool)
  return { tool, provider: id, vendor, model, effort, binary, transport }
}

export function originalHost(s: Run, agent: Route) {
  return agent.tool === 'native' && s.leader && agent.vendor !== s.leader.agent?.vendor ? agent.vendor : undefined
}

// A PID recorded before this boot names no current process, whoever holds the number now.
const rebooted = (at?: string) => !!at && Date.parse(at) < Date.now() - os.uptime() * 1000 - 5000
export function alive(pid: number | undefined, at?: string) {
  if (rebooted(at)) return false
  // A record without a PID proves nothing about its process. Only a reboot settles it.
  if (pid === undefined) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    if (!(e instanceof Error)) throw e
    return (e as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}
// A controller that died before it recorded the child's PID leaves nothing to wait for.
// Requiring that PID would keep the attempt running until the next reboot.
export function exited(record: Supervision) {
  return (
    rebooted(record.startedAt) ||
    (!alive(record.owner, record.startedAt) && (!record.pid || !alive(-record.pid, record.startedAt)))
  )
}

/** Whether some process still keeps an attempt's time limit and reads its stop marker:
 *  its controller, or the guard once the controller is gone. */
export function supervised(record: Supervision) {
  return (
    alive(record.owner, record.startedAt) ||
    (!!record.guard && !!record.pid && alive(record.guard, record.startedAt) && alive(-record.pid, record.startedAt))
  )
}

/** Whether someone asked to stop an attempt. The marker is left before the Run records the stop,
 *  so it is the request even when that record was never written. */
export const stopRequested = (attempt: Partial<Attempt>) => !!attempt.log && fs.existsSync(attempt.log + '.stop')

/** The process that answers for what a task is doing now: its checks while they run, otherwise its attempt in progress. */
export const answering = (t: Fields): Partial<Attempt> | undefined =>
  t.checking ??
  (t.state === 'running'
    ? t.attempts.at(-1)
    : t.dispatch && { id: t.dispatch.id, owner: t.dispatch.pid, startedAt: t.dispatch.startedAt })
/** Whether that process is gone without having reported. */
export function stalled(t: Fields) {
  const at = answering(t)
  return !!at?.owner && exited(at)
}
/** The review in progress, if the process that ran it is gone without having reported. */
export function stalledAudit(s: Run) {
  const audit = s.audits.at(-1)
  return audit?.state === 'running' && audit.owner && exited(audit) ? audit : undefined
}
/** Whether any work of a Run stopped without a word to its leader. */
export const stranded = (s: Run) => s.tasks.some(stalled) || !!stalledAudit(s)

export function identified(attempt: Partial<Attempt> | undefined) {
  return (
    !!attempt?.session &&
    (attempt.resuming
      ? attempt.evidence === 'confirmed' && attempt.requested === attempt.session
      : attempt.evidence === 'observed' && (!attempt.requested || attempt.requested === attempt.session))
  )
}

/** Record the session an agent names for an attempt. Any other than the one asked for is a conflict, and stays one. */
export function witness(attempt: Partial<Attempt>, sid: string) {
  if (attempt.evidence === 'mismatch' || (attempt.requested && sid !== attempt.requested)) attempt.evidence = 'mismatch'
  else {
    attempt.session = sid
    attempt.evidence = attempt.resuming ? 'confirmed' : 'observed'
  }
  return attempt.evidence !== 'mismatch'
}

// A resume refused by an expired login or an outage may retain the prior target, never proof of completion.
export function resumable(attempt: Partial<Attempt> | undefined) {
  return (
    identified(attempt) ||
    !!(
      attempt?.resuming &&
      (attempt.failure === 'login_required' || attempt.failure === 'unavailable') &&
      attempt.evidence === 'unverified' &&
      attempt.requested &&
      attempt.session === attempt.requested
    )
  )
}

// Recovery decisions apply equally to live exits, crash receipts and status.
export function recovery(attempt: Partial<Attempt>, stopped = false) {
  const conflict = attempt.evidence === 'mismatch' || !!attempt.unexpectedModel
  const canResume = !conflict && attempt.failure !== 'quota_exhausted' && resumable(attempt)
  const pause = stopped ? 'user_stopped' : conflict ? 'inspection_required' : attempt.failure
  const rejectedBeforeStart =
    pause === 'login_required' &&
    attempt.state === 'failed' &&
    attempt.authRejected === true &&
    !attempt.session &&
    !attempt.requested &&
    !attempt.resuming
  return { pause, canResume, rejectedBeforeStart }
}

/** What Fleet promises for an adapter, by how far a real CLI has exercised it. Best first, one row per level of
 *  evidence. An adapter moves up when its `checked` record does, never by being named here. */
const tiers = [
  { level: 'session', name: 'Supported', evidence: 'session checked on' },
  { level: 'handshake', name: 'Preview', evidence: 'protocol checked on' },
  { level: undefined, name: 'Experimental', evidence: 'stand-in tests only' },
] as const
export const tier = (checked: Adapter['checked']) => tiers.find((t) => t.level === checked?.level)!

export function capabilities(found = discover()) {
  return Object.entries(adapters).map(([tool, a]) => ({
    tool,
    installed: !!found[tool],
    vendor: a.vendor ?? 'backend',
    requiresModel: !!a.modelPattern || !a.vendor,
    authorization: 'unknown',
    transports: [...(a.launch ? ['cli'] : []), ...(a.acp ? ['acp'] : [])],
    effort: !!a.effort,
    resume: a.resume,
    interactiveResume: !!a.session,
    fork: !!a.session?.fork,
    checked: a.checked,
    tier: tier(a.checked).name,
  }))
}

export function invocation(agent: Route, previous?: Partial<Attempt>, review = false, auto = false, folder = false) {
  const { tool, binary, transport } = agent,
    adapter = adapters[tool as Tool]
  need(binary && discover()[tool] === binary, 'CLI unavailable or changed')
  const old = previous?.session ?? undefined
  if (previous) need(resumable(previous), 'Missing or mismatched session evidence')
  const session = old ?? (!review && adapter.assign ? randomUUID() : null)
  const argv =
    transport === 'acp'
      ? [binary, ...adapter.acp!]
      : adapter.launch!({ ...agent, binary, folder }, old, session, review, auto)
  const acp =
    transport === 'acp' ? { tool, old, model: agent.model, effort: agent.effort, env: adapter.env } : undefined
  const evidence: Attempt['evidence'] = session ? 'requested' : 'unknown'
  return { agent, argv, transport, acp, session, requested: session, resuming: !!old, evidence }
}

export function attached(owner: Fields) {
  const a = owner.attachment
  return !!a && (a.kind !== 'process' || a.version !== 1 || alive(a.pid, a.startedAt))
}

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i
export function nativeSession(tool: string, transport?: string) {
  return transport === 'acp' ? undefined : adapters[tool as Tool]?.session
}

function interactive(agent: Route, env: NodeJS.ProcessEnv) {
  const { tool } = agent,
    session = nativeSession(tool, agent.transport)
  need(session, 'No native interactive session for ' + tool + ' via ' + (agent.transport ?? 'CLI'))
  const binary = discover(env)[tool]
  need(binary && (!agent.binary || binary === agent.binary), 'CLI unavailable or changed')
  return { binary, session }
}

export function forkArgs(agent: Route, id: string, env = process.env) {
  const { binary, session } = interactive(agent, env)
  need(session.fork, 'Native fork unavailable for ' + agent.tool + '. Use /new for a fresh conversation.')
  need((session.idPattern ?? uuid).test(id), 'Invalid native session ID')
  return { argv: [binary, ...session.fork(id)], nativeWorktree: session.nativeWorktree }
}

export function attachArgs(agent: Route, id: string, env = process.env) {
  const { binary, session } = interactive(agent, env)
  return [binary, session.attach, id]
}

// Match only a provider failure envelope. Generic 429s and assistant text are ambiguous.
function accessFailure(error: unknown) {
  const e = isRecord(error) ? error : undefined
  const detail =
    typeof error === 'string' ? error : [e?.code, e?.type, e?.message].filter((x) => typeof x === 'string').join(' ')
  return classifyFailure(detail)
}

// The dashboard reads every running log again on each refresh. While a log has not grown and the
// attempt's inputs are the same, the last result still holds.
const derived = [
  'tokens',
  'evidence',
  'session',
  'actual',
  'unexpectedModel',
  'failure',
  'authRejected',
  'error',
  'incomplete',
  'success',
] as const
const observed = new Map<string, { key: string; answer: string; fields: Partial<Attempt> }>()
export function observe(tool: string, attempt: Partial<Attempt>) {
  if (!attempt.log || !fs.existsSync(attempt.log)) {
    attempt.success = false
    attempt.incomplete = true
    return ''
  }
  const { size, mtimeMs } = fs.statSync(attempt.log)
  const key = JSON.stringify([
    tool,
    size,
    mtimeMs,
    attempt.transport,
    attempt.agent?.provider,
    attempt.agent?.model,
    attempt.resuming,
    attempt.requested,
    derived.map((k) => attempt[k] ?? null),
  ])
  const hit = observed.get(attempt.log)
  if (hit?.key === key) {
    Object.assign(attempt, hit.fields)
    return hit.answer
  }
  const answer = parse(tool, attempt)
  observed.delete(attempt.log)
  observed.set(attempt.log, {
    key,
    answer,
    fields: Object.fromEntries(derived.filter((k) => k in attempt).map((k) => [k, attempt[k]])),
  })
  if (observed.size > 64) observed.delete(observed.keys().next().value!)
  return answer
}
function parse(tool: string, attempt: Partial<Attempt>) {
  const seen = new Set<string>()
  const acp = attempt.transport === 'acp',
    adapter = adapters[tool as Tool]
  let total: number | undefined,
    answer = '',
    success: boolean | undefined,
    failed = false
  const lines = fs
    .readFileSync(attempt.log!, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
  for (const line of lines) {
    let e: unknown
    try {
      e = JSON.parse(line)
    } catch {
      continue
    }
    if (!isRecord(e)) continue
    const event = acp ? e : e.type === 'session' && typeof e.sid === 'string' ? { sid: e.sid } : adapter.event?.(e)
    if (!event) continue
    const warned = acp && typeof event.delta === 'string' ? adapter.notice?.(event.delta) : undefined
    const { sid, usage, actual } = event,
      ok = warned ? false : event.ok
    if (warned) attempt.error ??= String(isRecord(warned) ? warned.message : warned).slice(0, 500)
    if (typeof event.answer === 'string') answer = event.answer
    if (typeof event.delta === 'string') answer += event.delta
    if (typeof actual === 'string' && actual) {
      attempt.actual = actual
      if (tool === 'pi' && actual !== attempt.agent?.provider + '/' + attempt.agent?.model)
        attempt.unexpectedModel ??= actual
      if (ok === undefined) success = undefined
    }
    if (ok === false) {
      failed = true
      const failure = accessFailure(warned || event.error)
      if (failure && attempt.failure !== 'login_required') attempt.failure = failure
      if (
        failure === 'login_required' &&
        lines.length === 1 &&
        !sid &&
        !usage &&
        !answer &&
        !attempt.resuming &&
        !attempt.requested &&
        !acp &&
        isRecord(event.error) &&
        typeof event.error.code === 'string' &&
        /^(login_expired|unauthenticated|authentication_error|invalid_grant)$/i.test(event.error.code)
      )
        attempt.authRejected = true
    }
    if (typeof ok === 'boolean') success = ok
    if (typeof sid === 'string' && (acp ? /^[^\s\x00-\x1f]{1,256}$/ : (adapter.session?.idPattern ?? uuid)).test(sid))
      seen.add(sid)
    const count = extractTokens(usage)
    if (count !== undefined) total = (total ?? 0) + count
  }
  attempt.tokens = Number.isSafeInteger(total) ? total : undefined
  if (seen.size > 1) attempt.evidence = 'mismatch'
  else if (seen.size) witness(attempt, [...seen][0])
  else if (attempt.resuming) attempt.evidence = 'unverified'
  if (tool === 'pi' && (!attempt.actual || attempt.unexpectedModel)) {
    failed = true
    attempt.error = 'Unconfirmed Pi route: ' + (attempt.unexpectedModel ?? 'unverified')
  }
  attempt.incomplete = (acp || !!adapter.terminal) && !failed && success === undefined
  if (failed || attempt.incomplete || success !== undefined) attempt.success = !failed && success === true
  return answer
}

// Only the process that spawned a group can stop it, or the guard it left for when it is gone. Never kill a PID read from disk.
export async function execute(
  argv: string[],
  cwd: string,
  log: string,
  seconds: number,
  onStart: (pid: number, guard?: number) => void = () => {},
  env: NodeJS.ProcessEnv = process.env,
  acp?: AcpOptions,
  permit?: (request: Fields, signal: AbortSignal, pause: () => void) => Promise<string | undefined>,
  signal?: AbortSignal,
  maxLogBytes?: number,
) {
  const out = fs.openSync(log, 'wx', 0o600)
  let err,
    child: ReturnType<typeof spawn> | undefined,
    timer: NodeJS.Timeout | undefined,
    watch,
    reason: ProcessOutcome | undefined,
    shutdown,
    keeper: ReturnType<typeof guard> | undefined
  function stop(why: ProcessOutcome) {
    if (reason || !child?.pid) return
    reason = why
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch (e) {
      if (!(e instanceof Error)) throw e
      if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e
    }
  }
  const interrupt = () => stop('interrupted')
  const waiting = new AbortController()
  let remaining = seconds * 1000,
    started = 0
  function arm() {
    started = performance.now()
    timer = setTimeout(() => stop('timed_out'), remaining)
  }
  function pause() {
    clearTimeout(timer)
    timer = undefined
    remaining -= performance.now() - started
    if (remaining <= 0) stop('timed_out')
  }
  try {
    signal?.throwIfAborted()
    err = fs.openSync(log + '.err', 'wx', 0o600)
    // Codex strips custom env vars from shell subprocesses unless explicitly set via shell_environment_policy.
    const fleetEnv =
      !acp && argv[1] === 'exec' && argv[2] === '--sandbox'
        ? turnEnv.flatMap((k) => (env[k] ? ['-c', `shell_environment_policy.set.${k}=${JSON.stringify(env[k])}`] : []))
        : []
    const args = fleetEnv.length
      ? [...argv.slice(1, 4), ...fleetEnv, ...argv.slice(4)]
      : argv.slice(1, acp ? -1 : undefined)
    const spawned = spawn(argv[0], args, {
      cwd,
      env: acp?.env ? { ...env, ...acp.env } : env,
      detached: true,
      stdio: acp
        ? ['pipe', 'pipe', err]
        : maxLogBytes === undefined
          ? ['ignore', out, err]
          : ['ignore', 'pipe', 'pipe'],
    })
    child = spawned
    if (!acp && maxLogBytes !== undefined) {
      // Keep draining even after the private preview fills. Truncation must not affect the command's exit status.
      for (const [pipe, fd] of [
        [spawned.stdout!, out],
        [spawned.stderr!, err],
      ] as const) {
        let remaining = maxLogBytes
        pipe.on('data', (chunk: Buffer) => {
          if (!remaining) return
          try {
            remaining -= fs.writeSync(fd, chunk, 0, Math.min(remaining, chunk.length))
          } catch {
            remaining = 0
          }
        })
        pipe.on('error', () => stop('interrupted'))
      }
    }
    const done = new Promise<{ code: number | null; state: ProcessOutcome }>((resolve, reject) => {
      spawned.once('error', reject)
      spawned.once('exit', (code) => resolve({ code, state: reason ?? (code === 0 ? 'passed' : 'failed') }))
    })
    if (spawned.pid) {
      // A Conversation can continue without a viewer, never without the host that owns this turn.
      keeper = guard(spawned.pid, env.FLEET_ROLE === ':chat' ? undefined : { log, seconds })
      onStart(spawned.pid, keeper.pid)
    }
    signal?.addEventListener('abort', interrupt, { once: true })
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(sig, interrupt)
    arm()
    watch = setInterval(() => {
      if (fs.existsSync(log + '.stop')) interrupt()
    }, 300)
    if (acp) {
      let error: string | undefined
      try {
        await Promise.race([
          done.then(() => {
            throw Error('ACP process exited')
          }),
          converse(
            spawned,
            cwd,
            acp,
            argv.at(-1)!,
            (e) => fs.writeSync(out, JSON.stringify(e) + '\n'),
            permit &&
              (async (request, withdrawn) => {
                // A human answers in their own time. The attempt clock covers agent work only.
                try {
                  return await permit(request, AbortSignal.any([waiting.signal, withdrawn]), pause)
                } finally {
                  if (!timer && !reason && !waiting.signal.aborted) arm()
                }
              }),
          ),
        ])
      } catch (e) {
        if (!(e instanceof Error)) throw e
        error = e.message
      }
      if (spawned.pid && !reason) {
        spawned.stdin!.end()
        shutdown = setTimeout(() => stop(error ? 'failed' : 'passed'), 500)
      }
      const result = await done
      const state: ProcessOutcome = reason ?? (error ? 'failed' : result.state)
      return { code: state === 'passed' ? 0 : 1, state, error }
    }
    return await done
  } catch (e) {
    interrupt()
    throw e
  } finally {
    signal?.removeEventListener('abort', interrupt)
    waiting.abort()
    // What a worker or a check left running could still write to the checkout Fleet is about to record. A leader may have
    // started something for the user.
    if (child?.pid && env.FLEET_ROLE !== 'leader')
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch {
        // The group ended with its first process.
      }
    keeper?.dismiss()
    clearTimeout(shutdown)
    clearTimeout(timer)
    clearInterval(watch)
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.off(sig, interrupt)
    if (maxLogBytes !== undefined) {
      child?.stdout?.removeAllListeners('data')
      child?.stderr?.removeAllListeners('data')
    }
    fs.closeSync(out)
    if (err !== undefined) fs.closeSync(err)
  }
}
