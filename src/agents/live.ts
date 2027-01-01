import type { Fields, Route, Tool } from '../types.ts'
import { createInterface } from 'node:readline'
import { adapters } from './adapters.ts'
import { discover } from './agents.ts'
import { need } from '../governance/git.ts'
import { contextUpdate, namedSession, permissionReply, requireRelease, signInAsked } from './acp.ts'
import {
  killGroup,
  startAgent,
  imageData,
  classifyFailure,
  extractTokens,
  permissionQueue,
  turnClock,
  turnPermit,
  stopGrace,
  type LiveHooks,
  type LiveSession,
  type LiveOptions,
} from './stream.ts'
export type { LiveSession } from './stream.ts'

export function requireWorkers(agent: Route | undefined): asserts agent is Route & { tool: 'claude' } {
  need(
    agent?.tool === 'claude' && agent.transport !== 'acp',
    'Workers requires Claude CLI. Choose /mode self or select Claude.',
  )
}

export function supportsLive(agent?: Route) {
  return !!agent && (!!adapters[agent.tool as Tool]?.openLive || agent.transport === 'acp')
}

async function openAcpLive(agent: Route, cwd: string, env: NodeJS.ProcessEnv, opts: LiveOptions): Promise<LiveSession> {
  const adapter = adapters[agent.tool as Tool],
    binary = discover()[agent.tool]
  need(binary && adapter?.acp && (!agent.binary || binary === agent.binary), 'ACP CLI unavailable')
  const deviceMode = agent.tool === 'agy' ? agent.deviceMode : undefined
  const args =
    deviceMode && deviceMode !== 'auto'
      ? [...adapter.acp, '--sandbox', '--include-default-customizations=false', '--process-per-session']
      : adapter.acp
  const { child, end } = startAgent(binary, args, cwd, adapter.env ? { ...env, ...adapter.env } : env, opts)
  let closed = false,
    closedBy = '',
    seq = 0,
    sessionId: string | undefined,
    acceptsImages = false
  const pending = new Map<
    number,
    { resolve: (v: Fields) => void; reject: (e: Error) => void; timer?: NodeJS.Timeout }
  >()
  let activeHooks: LiveHooks | undefined,
    clock: ReturnType<typeof turnClock> | undefined,
    streamed = '',
    noticeErr: unknown
  const send = (body: Fields) => {
    if (!closed && child.stdin.writable) child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...body }) + '\n')
  }
  // A prompt runs on the turn's own clock, which a waiting decision can stop.
  const request = (method: string, params: Fields, timeoutMs = 10000) =>
    new Promise<Fields>((resolve, reject) => {
      // A request made after the session ended would never be answered. Fail it with what ended the session.
      if (closed) return reject(Error(closedBy))
      const id = ++seq
      const timer = timeoutMs
        ? setTimeout(() => {
            pending.delete(id)
            reject(Error('ACP timeout: ' + method))
          }, timeoutMs)
        : undefined
      pending.set(id, { resolve, reject, timer })
      send({ id, method, params })
    })
  const requests = permissionQueue(
    (request, withdrawn) => turnPermit(activeHooks?.permit, clock)(request, withdrawn),
    (id, answer) => send(permissionReply(id, answer)),
    (_, id) => send(permissionReply(id, { withdrawn: false })),
  )
  const cleanup = (reason: string) => {
    if (closed) return
    closed = true
    closedBy = reason
    for (const p of pending.values()) {
      clearTimeout(p.timer)
      p.reject(Error(reason))
    }
    pending.clear()
  }
  child.once('error', (e) => cleanup(e.message))
  child.once('exit', (code) => cleanup('ACP exited (' + (code ?? 'signal') + ')'))
  child.stdin.on('error', () => cleanup('ACP stdin closed'))
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  lines.on('line', (line) => {
    let msg: Fields
    try {
      msg = JSON.parse(line)
    } catch {
      const asked = signInAsked(agent.tool, line)
      if (asked) {
        cleanup(asked.message)
        killGroup(child.pid)
      }
      return
    }
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return
    if (msg.method) {
      if (msg.id !== undefined) {
        if (msg.method === 'session/request_permission') {
          // Only the turn in progress can ask, and only for its own session.
          if (activeHooks && msg.params?.sessionId === sessionId) requests.ask(msg.id, msg.params)
          else send(permissionReply(msg.id, { withdrawn: false }))
        } else send({ id: msg.id, error: { code: -32601, message: 'Unsupported client method' } })
      } else if (msg.method === '$/cancel_request') requests.withdraw(msg.params?.requestId)
      // An update names its session. One from another session is not part of this turn.
      else if (msg.method === 'session/update' && activeHooks && msg.params?.sessionId === sessionId) {
        const update = msg.params?.update
        const context = contextUpdate(update)
        if (context) activeHooks.onLog?.(context)
        else if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
          const text = String(update.content.text)
          const warned = adapter.notice?.(text)
          if (warned) noticeErr = warned
          else {
            streamed += text
            activeHooks.onDelta?.(text)
            activeHooks.onLog?.({ delta: text })
          }
        }
      }
      return
    }
    const p = pending.get(msg.id)
    if (!p) return
    pending.delete(msg.id)
    clearTimeout(p.timer)
    if (msg.error) p.reject(Error(String(msg.error.message ?? 'ACP error')))
    else p.resolve(msg.result ?? {})
  })
  try {
    const init = await request('initialize', { protocolVersion: 1, clientCapabilities: {} }, 8000)
    need(init.protocolVersion === 1, 'Unsupported ACP version')
    requireRelease(agent.tool, init)
    const caps = init.agentCapabilities
    acceptsImages = caps?.promptCapabilities?.image === true
    const resume = caps?.sessionCapabilities?.resume ? 'session/resume' : caps?.loadSession ? 'session/load' : null
    need(!opts.old || resume, 'ACP resume unavailable')
    const session = await request(
      opts.old ? resume! : 'session/new',
      { cwd, mcpServers: [], sessionId: opts.old },
      10000,
    )
    // Another session than the one asked for is reported as it is. Whoever opened this one refuses it.
    sessionId = namedSession(opts.old, session?.sessionId)
    let config = session.configOptions
    const choices = (category: string) => {
      const opt = config?.find((x: Fields) => x.category === category || x.id === category)
      const legacy = !opt && category === 'model' && session.models
      const values = legacy
        ? legacy.availableModels.map((m: Fields) => ({ value: m.modelId, name: m.name }))
        : opt?.options?.flatMap((x: Fields) => x.options ?? [x])
      return { opt, legacy, values }
    }
    for (const [category, wanted] of [
      ['model', agent.model],
      ['thought_level', agent.effort],
      ['mode', deviceMode === 'edit' ? 'accept-edits' : deviceMode === 'ask' ? 'default' : deviceMode],
    ] as const) {
      if (!wanted) continue
      // agy exposes families in configOptions and exact model/effort IDs
      // in availableModels. Only select an exact ID advertised by this session.
      const { opt, legacy, values } = choices(category)
      if (
        category === 'model' &&
        agent.tool === 'agy' &&
        opt &&
        !values?.some((x: Fields) => x.value === wanted || x.name === wanted) &&
        session.models?.availableModels?.some((m: Fields) => m.modelId === wanted)
      ) {
        if (session.models.currentModelId !== wanted) await request('session/set_model', { sessionId, modelId: wanted })
        continue
      }
      const matches = values?.filter((x: Fields) => x.value === wanted || (category !== 'mode' && x.name === wanted))
      need(matches?.length === 1 && typeof matches[0].value === 'string', 'Unconfirmed ACP ' + category)
      const value = matches[0].value
      if (legacy) {
        if (legacy.currentModelId !== value) await request('session/set_model', { sessionId, modelId: value })
      } else if (opt.currentValue !== value)
        config = (await request('session/set_config_option', { sessionId, configId: opt.id, value })).configOptions
      if (category === 'mode') need(choices(category).opt?.currentValue === value, 'Unconfirmed ACP mode')
    }
  } catch (e) {
    lines.close()
    end()
    throw e
  }
  return {
    tool: agent.tool,
    token: opts.token,
    acceptsImages,
    get sessionId() {
      return sessionId
    },
    get pid() {
      return child.pid
    },
    get closed() {
      return closed
    },
    async turn(prompt, hooks, timeoutMs, images = []) {
      need(!closed, 'ACP live session closed')
      hooks.onSession?.(sessionId!)
      activeHooks = hooks
      streamed = ''
      noticeErr = undefined
      let expired = false,
        grace: NodeJS.Timeout | undefined
      // A turn that ran out of time must be over before the session takes another one.
      // Ask the agent to stop, and end the process if it does not confirm.
      clock = turnClock(timeoutMs, () => {
        expired = true
        send({ method: 'session/cancel', params: { sessionId } })
        grace = setTimeout(() => killGroup(child.pid), stopGrace)
      })
      const timedOut = () => ({
        ok: false,
        session: sessionId,
        answer: streamed,
        timedOut: true,
        error: 'Leader turn timed out',
      })
      try {
        const parts = acceptsImages
          ? images.map((image) => ({
              type: 'image',
              mimeType: image.mimeType,
              data: imageData(image),
            }))
          : []
        const res = await request(
          'session/prompt',
          { sessionId, prompt: [{ type: 'text', text: prompt }, ...parts] },
          0,
        )
        if (expired) return timedOut()
        if (noticeErr) {
          const msg = String((noticeErr as Fields).message ?? noticeErr)
          return { ok: false, session: sessionId, answer: streamed, error: msg, failure: classifyFailure(msg) }
        }
        const ok = res.stopReason === 'end_turn'
        return {
          ok,
          session: sessionId,
          answer: streamed,
          tokens: extractTokens(res.usage),
          error: ok ? undefined : 'Incomplete ACP turn',
        }
      } catch (e) {
        if (expired) return timedOut()
        const detail = e instanceof Error ? e.message : String(e)
        return { ok: false, session: sessionId, answer: streamed, error: detail, failure: classifyFailure(detail) }
      } finally {
        clock.stop()
        clearTimeout(grace)
        requests.withdrawAll()
        activeHooks = clock = undefined
      }
    },
    interrupt() {
      killGroup(child.pid)
    },
    // Whoever closes the session ends the turn in it too. Nothing is left that could.
    close() {
      cleanup('ACP live session closed')
      lines.close()
      end()
    },
  }
}

export async function openLiveSession(
  agent: Route,
  cwd: string,
  env: NodeJS.ProcessEnv,
  opts: LiveOptions,
): Promise<LiveSession> {
  if (agent.deviceMode) need(!!opts.auto === (agent.deviceMode === 'auto') && !opts.workers, 'Inconsistent Device mode')
  if (opts.workers) {
    requireWorkers(agent)
    need(!opts.auto, 'Workers cannot use automatic approval')
  }
  if (agent.transport === 'acp') return openAcpLive(agent, cwd, env, opts)
  const open = adapters[agent.tool as Tool]?.openLive
  need(open, 'Live session unsupported for ' + agent.tool)
  const binary = discover()[agent.tool]
  need(binary && (!agent.binary || binary === agent.binary), 'CLI unavailable or changed')
  return open({ ...agent, binary }, cwd, env, opts)
}
