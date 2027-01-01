import { createInterface } from 'node:readline'
import { spawnSync } from 'node:child_process'
import {
  SessionPolicyError,
  turnEnv,
  killGroup,
  startAgent,
  imageData,
  classifyFailure,
  extractTokens,
  permissionQueue,
  turnClock,
  turnPermit,
  stopGrace,
  type LiveTurnResult,
  type LiveHooks,
  type OpenLive,
} from './stream.ts'
import path from 'node:path'
import { version } from '../paths.ts'
import { need } from '../governance/git.ts'
import type { Adapter, Fields } from '../types.ts'

function unwrapShell(cmd: string) {
  const m = /^\/(?:usr\/)?bin\/(?:z|ba)?sh\s+-[a-z]*c\s+(['"])([\s\S]*)\1$/.exec(cmd.trim())
  return m ? m[2] : cmd.trim()
}

// The approvals Codex asks its client for, and the decision each protocol generation takes.
// A request missing here has no yes-or-no answer, so Fleet reports it as unsupported and never guesses.
const approvals: Record<string, { kind: string; title: string; allow: string; refuse: string }> = {
  'item/commandExecution/requestApproval': {
    kind: 'execute',
    title: 'Run command',
    allow: 'accept',
    refuse: 'decline',
  },
  'item/fileChange/requestApproval': { kind: 'edit', title: 'Change files', allow: 'accept', refuse: 'decline' },
  execCommandApproval: { kind: 'execute', title: 'Run command', allow: 'approved', refuse: 'denied' },
  applyPatchApproval: { kind: 'edit', title: 'Change files', allow: 'approved', refuse: 'denied' },
}
/** A Codex approval as an ACP permission request, so Fleet's one policy can answer it. */
function approvalRequest(method: string, params: Fields): Fields | undefined {
  const approval = approvals[method]
  if (!approval) return
  const command = Array.isArray(params.command) ? params.command.join(' ') : params.command
  const reason = typeof params.reason === 'string' && params.reason.trim() ? params.reason.trim() : undefined
  return {
    // A flattened argv or an additional permission scope cannot be reviewed as one command.
    localOnly:
      typeof params.command !== 'string' ||
      !!params.additionalPermissions ||
      !!params.networkApprovalContext ||
      (params.reason != null && typeof params.reason !== 'string'),
    reason,
    toolCall: {
      kind: approval.kind,
      title: reason ? approval.title + ' (' + reason + ')' : approval.title,
      rawInput: typeof command === 'string' && command ? { command } : {},
    },
    // The refusal comes second. A request nobody answers gets it.
    options: [
      { optionId: approval.allow, name: 'Allow once', kind: 'allow_once' },
      { optionId: approval.refuse, name: 'Reject', kind: 'reject_once' },
    ],
  }
}

// Codex can fill totalTokens with the context limit during compaction.
// Match codex exec by differencing input and output independently.
function counters(usage?: Fields) {
  if (!usage) return
  const { inputTokens: input, outputTokens: output } = usage
  if (Number.isSafeInteger(input) && input >= 0 && Number.isSafeInteger(output) && output >= 0)
    return { input: Number(input), output: Number(output) }
  const total = extractTokens(usage)
  if (total !== undefined) return { input: total, output: 0 }
}

const openLive: OpenLive = async (agent, cwd, env, opts) => {
  const { binary } = agent
  const args = [
    'app-server',
    ...turnEnv.flatMap((k) => (env[k] ? ['-c', `shell_environment_policy.set.${k}=${JSON.stringify(env[k])}`] : [])),
    ...(agent.effort ? ['-c', 'model_reasoning_effort=' + JSON.stringify(agent.effort)] : []),
  ]
  const { child, end } = startAgent(binary, args, cwd, env, opts)
  let closed = false,
    seq = 0,
    threadId: string | undefined,
    activeTurnId: string | undefined
  // A resumed thread includes work from before this process. Its first
  // reported call is the only known increment until we have a baseline.
  let previousTotal = opts.old ? undefined : { input: 0, output: 0 }
  const pending = new Map<number, { resolve: (v: Fields) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>()
  let activeTurn:
    | {
        hooks: LiveHooks
        streamed: string
        commentary?: string
        finalText?: string
        ended?: boolean
        tokens?: number
        resolve: (r: LiveTurnResult) => void
        clock: ReturnType<typeof turnClock>
        expired?: boolean
        grace?: NodeJS.Timeout
      }
    | undefined
  // Whatever ends a turn ends its clock and the requests it left open.
  const endTurn = () => {
    const done = activeTurn!
    done.clock.stop()
    clearTimeout(done.grace)
    activeTurn = activeTurnId = undefined
    requests.withdrawAll()
    return done
  }
  const timedOut = (done: NonNullable<typeof activeTurn>): LiveTurnResult => ({
    ok: false,
    session: threadId,
    answer: done.finalText ?? done.streamed,
    tokens: done.tokens,
    timedOut: true,
    error: 'Leader turn timed out',
  })
  const requests = permissionQueue(
    (request, withdrawn) => turnPermit(activeTurn?.hooks.permit, activeTurn?.clock)(request, withdrawn),
    (id, { optionId, withdrawn }, request) => {
      if (!withdrawn) send({ id, result: { decision: optionId ?? request.options[1].optionId } })
    },
    (_, id, request) => send({ id, result: { decision: request.options[1].optionId } }),
  )
  const send = (frame: Fields) => {
    if (!closed && child.stdin.writable) child.stdin.write(JSON.stringify(frame) + '\n')
  }
  // `answered` reads the answer as it arrives, before the line after it. A promise would be a tick late.
  const request = (method: string, params: Fields, timeoutMs = 10000, answered?: (result: Fields) => void) =>
    new Promise<Fields>((resolve, reject) => {
      const id = ++seq
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(Error('Codex app-server timeout: ' + method))
      }, timeoutMs)
      pending.set(id, {
        resolve: (result) => {
          answered?.(result)
          resolve(result)
        },
        reject,
        timer,
      })
      send({ id, method, params })
    })
  const cleanup = (reason: string) => {
    if (closed) return
    closed = true
    for (const p of pending.values()) {
      clearTimeout(p.timer)
      p.reject(Error(reason))
    }
    pending.clear()
    if (activeTurn) {
      const done = endTurn()
      done.resolve(
        done.expired
          ? timedOut(done)
          : {
              ok: false,
              session: threadId,
              answer: done.finalText ?? done.streamed,
              tokens: done.tokens,
              error: reason,
              failure: classifyFailure(reason),
            },
      )
    }
  }
  child.once('error', (e) => cleanup(e.message))
  child.once('exit', (code) => cleanup('Codex app-server exited (' + (code ?? 'signal') + ')'))
  child.stdin.on('error', () => cleanup('Codex app-server stdin closed'))
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  lines.on('line', (line) => {
    let msg: Fields
    try {
      msg = JSON.parse(line)
    } catch {
      return
    }
    if (!msg || typeof msg !== 'object') return
    if (msg.id !== undefined && msg.method === undefined) {
      const p = pending.get(msg.id)
      if (!p) return
      pending.delete(msg.id)
      clearTimeout(p.timer)
      if (msg.error) p.reject(Error(String(msg.error.message ?? 'Codex app-server error')))
      else p.resolve(msg.result ?? {})
      return
    }
    const params = msg.params ?? {}
    const turnId = params.turnId ?? params.turn?.id
    const current =
      (params.threadId === undefined || params.threadId === threadId) &&
      (turnId === undefined || turnId === activeTurnId)
    if (msg.id !== undefined && typeof msg.method === 'string') {
      const request = approvalRequest(msg.method, msg.params ?? {})
      if (!request) send({ id: msg.id, error: { code: -32601, message: 'Unsupported client method' } })
      // Only the turn in progress can ask.
      else if (activeTurn && current) requests.ask(msg.id, request)
      else send({ id: msg.id, result: { decision: approvals[msg.method].refuse } })
      return
    }
    const method = msg.method
    // Codex withdrew a request, for instance because the turn was interrupted.
    if (method === 'serverRequest/resolved') {
      if (current) requests.withdraw(params.requestId)
      return
    }
    if (!activeTurn || typeof method !== 'string') return
    // A notification names its thread and turn. One from a thread the agent opened for itself, or from a turn
    // that is over, must not reach the turn in progress, least of all end it. A turn is first named by the
    // answer to its request or by its own start.
    if (typeof params.threadId === 'string' && params.threadId !== threadId) return
    if (typeof turnId === 'string' && turnId !== activeTurnId && (activeTurnId || method !== 'turn/started')) return
    activeTurn.hooks.onLog?.(msg)
    if (method === 'turn/started' && typeof turnId === 'string') {
      activeTurnId = turnId
      activeTurn.hooks.onPhase?.('thinking')
    } else if (method === 'mcpServer/startupStatus/updated' && typeof params.name === 'string') {
      if (params.status === 'starting') activeTurn.hooks.onPhase?.('starting MCP ' + params.name)
    } else if (
      (method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') &&
      typeof params.delta === 'string'
    ) {
      activeTurn.hooks.onPhase?.('reasoning')
    } else if (method === 'item/started' && params.item?.type === 'agentMessage') {
      activeTurn.commentary = params.item.phase === 'commentary' ? '' : undefined
    } else if (method === 'item/agentMessage/delta' && typeof params.delta === 'string') {
      // Codex marks progress separately. Never promote it to an answer on interrupt.
      if (activeTurn.commentary !== undefined) {
        activeTurn.commentary += params.delta
        activeTurn.hooks.onProgress?.(activeTurn.commentary)
        return
      }
      // Each message the agent finishes is a paragraph of its own, so a preamble does not run into the answer.
      const delta = (activeTurn.ended && activeTurn.streamed ? '\n\n' : '') + params.delta
      activeTurn.ended = false
      activeTurn.streamed += delta
      activeTurn.hooks.onDelta?.(delta)
    } else if (
      method === 'item/started' &&
      (params.item?.type === 'commandExecution' || params.item?.type === 'command_execution') &&
      typeof params.item?.command === 'string'
    ) {
      activeTurn.hooks.onTool?.('$ ' + unwrapShell(params.item.command), params.item.id)
    } else if (
      method === 'item/completed' &&
      (params.item?.type === 'agentMessage' || params.item?.type === 'agent_message') &&
      typeof params.item?.text === 'string'
    ) {
      if (params.item.phase === 'commentary' || (activeTurn.commentary !== undefined && !params.item.phase)) {
        if (activeTurn.commentary !== params.item.text) activeTurn.hooks.onProgress?.(params.item.text)
        activeTurn.commentary = undefined
        return
      }
      activeTurn.finalText = params.item.text
      activeTurn.ended = true
      if (!activeTurn.streamed) activeTurn.hooks.onDelta?.(params.item.text)
    } else if (method === 'thread/tokenUsage/updated') {
      const total = counters(params.tokenUsage?.total)
      const last = counters(params.tokenUsage?.last ?? params.usage)
      if (total && previousTotal) {
        const input = Math.max(0, total.input - previousTotal.input)
        const output = Math.max(0, total.output - previousTotal.output)
        activeTurn.tokens = (activeTurn.tokens ?? 0) + input + output
      } else if (last) {
        // Last-only snapshots have no unique call ID. Never sum their replays.
        activeTurn.tokens = last.input + last.output
      }
      previousTotal = total
    } else if (method === 'turn/completed') {
      const done = endTurn()
      if (done.expired) return done.resolve(timedOut(done))
      const status = params.turn?.status
      const errMsg =
        params.turn?.error?.message ?? (typeof params.turn?.error === 'string' ? params.turn.error : undefined)
      const ok = !errMsg && (!status || status === 'completed')
      const detail = errMsg ?? (ok ? '' : 'Turn ' + status)
      done.resolve({
        ok,
        session: threadId,
        answer: done.finalText ?? done.streamed,
        tokens: done.tokens,
        error: ok ? undefined : detail,
        failure: ok ? undefined : classifyFailure(detail),
      })
    }
  })
  try {
    await request(
      'initialize',
      {
        clientInfo: { name: 'coding_fleet', title: 'Coding Fleet', version: version() },
        capabilities: { experimentalApi: true },
      },
      8000,
    )
    send({ method: 'initialized' })
    const readOnly = agent.deviceMode === 'ask'
    const policy = {
      cwd,
      sandbox: opts.auto ? 'danger-full-access' : readOnly ? 'read-only' : 'workspace-write',
      approvalPolicy: opts.auto ? 'never' : 'on-request',
      ...(agent.model ? { model: agent.model } : {}),
    }
    // Once the app-server accepts initialization, a refused or unconfirmed
    // thread is not evidence that the CLI lacks live support.
    const opening = opts.old
      ? request('thread/resume', { threadId: opts.old, ...policy }, 10000)
      : request('thread/start', policy, 10000)
    const opened = await opening.catch(() => {
      throw new SessionPolicyError('Codex did not confirm the requested thread')
    })
    const sandbox = opts.auto ? 'dangerFullAccess' : readOnly ? 'readOnly' : 'workspaceWrite'
    if (
      opened?.cwd !== policy.cwd ||
      opened.approvalPolicy !== policy.approvalPolicy ||
      opened.sandbox?.type !== sandbox
    )
      throw new SessionPolicyError('Codex did not confirm the workspace and permission policy')
    threadId = opened?.thread?.id
    if (typeof threadId !== 'string' || !threadId.trim())
      throw new SessionPolicyError('Codex app-server missing thread id')
  } catch (e) {
    lines.close()
    killGroup(child.pid)
    throw e
  }
  // Whoever closes the session ends the turn in it too. Nothing is left that could.
  const close = () => {
    cleanup('Codex live session closed')
    lines.close()
    end()
  }
  return {
    tool: 'codex',
    token: opts.token,
    acceptsImages: true,
    get sessionId() {
      return threadId
    },
    get pid() {
      return child.pid
    },
    get closed() {
      return closed
    },
    async turn(prompt, hooks, timeoutMs, images = []) {
      need(!closed, 'Codex live session closed')
      hooks.onSession?.(threadId!)
      return await new Promise<LiveTurnResult>((resolve) => {
        // A turn that ran out of time must be over before the thread takes another one.
        // Ask Codex to interrupt it, and end the process if it does not confirm.
        const clock = turnClock(timeoutMs, () => {
          const turn = activeTurn
          if (!turn || turn.clock !== clock) return
          turn.expired = true
          if (activeTurnId) send({ id: ++seq, method: 'turn/interrupt', params: { threadId, turnId: activeTurnId } })
          turn.grace = setTimeout(() => killGroup(child.pid), stopGrace)
        })
        activeTurn = { hooks, streamed: '', resolve, clock }
        // The answer names the turn, and the turn's events follow it at once.
        request(
          'turn/start',
          {
            threadId,
            input: [
              { type: 'text', text: prompt },
              ...images.map((image) =>
                'path' in image
                  ? { type: 'localImage', path: image.path }
                  : { type: 'image', url: 'data:' + image.mimeType + ';base64,' + imageData(image) },
              ),
            ],
          },
          15000,
          (res) => {
            if (activeTurn?.clock === clock && typeof res.turn?.id === 'string') activeTurnId = res.turn.id
          },
        ).catch((e) => {
          if (!activeTurn) return
          const done = endTurn()
          const detail = e instanceof Error ? e.message : String(e)
          done.resolve({
            ok: false,
            session: threadId,
            answer: done.streamed,
            error: detail,
            failure: classifyFailure(detail),
          })
          // Whether the thread took the turn is unknown, and nothing names it. Its events must not meet the next one.
          close()
        })
      })
    },
    interrupt() {
      if (!closed && activeTurnId)
        send({ id: ++seq, method: 'turn/interrupt', params: { threadId, turnId: activeTurnId } })
    },
    close,
  }
}

export const codex: Adapter = {
  version: ['--version'],
  checked: { version: '0.180.0', level: 'handshake' },
  auth: {
    check: () => ['login', 'status'],
    parse: (code, out) =>
      code === 0 && /^Logged in\b/im.test(out)
        ? 'Signed in'
        : code === 1 && /^Not logged in\b/im.test(out)
          ? 'Signed out'
          : 'Unknown',
    login: () => ['login'],
  },
  // Bundled suggestions only. No server refresh or claim about account entitlement.
  modelHints(binary, cwd) {
    const r = spawnSync(binary, ['debug', 'models', '--bundled'], {
      cwd,
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
      killSignal: 'SIGKILL',
      maxBuffer: 4 * 1024 * 1024,
    })
    if (r.status !== 0) return []
    try {
      return JSON.parse(r.stdout).models.flatMap((m: Fields) =>
        m.visibility === 'list' && typeof m.slug === 'string' && /^[\w][\w.:/@+-]{0,127}$/.test(m.slug)
          ? [{ provider: 'openai', model: m.slug, efforts: m.supported_reasoning_levels?.map((l: Fields) => l.effort) }]
          : [],
      )
    } catch {
      return []
    }
  },
  openLive,
  session: {
    attach: 'resume',
    storage: (home, env = process.env) => env.CODEX_HOME || path.join(home, '.codex'),
    fork: (id) => ['fork', id, '--worktree'],
    nativeWorktree: true,
  },
  vendor: 'openai',
  modelHint: /^(gpt-|codex|o[134]\b)/i,
  resume: 'exec resume',
  terminal: true,
  effort: true,
  launch({ binary, model, effort, folder }, old, _session, review, auto) {
    const args = [binary, 'exec', '--sandbox', review ? 'read-only' : auto ? 'danger-full-access' : 'workspace-write']
    if (folder) args.push('--skip-git-repo-check')
    if (old) args.push('resume')
    if (effort) args.push('-c', 'model_reasoning_effort=' + JSON.stringify(effort))
    if (model) args.push('--model', model)
    args.push('--json')
    if (old) args.push(old)
    return args
  },
  event(e) {
    if (e.type === 'turn.failed') return { ok: false, error: e.error }
    if (e.type === 'thread.started') return { sid: e.thread_id }
    if (e.type === 'turn.completed') return { ok: true, usage: e.usage }
    if (e.type === 'item.completed' && e.item?.type === 'agent_message') return { answer: e.item.text }
  },
}
