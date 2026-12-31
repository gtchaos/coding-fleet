import type { Fields, AcpOptions, Adapter, Tool } from '../types.ts'
import { createInterface } from 'node:readline'
import { need } from '../governance/git.ts'
import { adapters } from './adapters.ts'
import { permissionQueue, type Permit } from './stream.ts'

function adapterOf(tool?: string): Adapter | undefined {
  return tool !== undefined && Object.hasOwn(adapters, tool) ? adapters[tool as Tool] : undefined
}

const release = /^v?(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/

/** Whether a named release is older than the floor. A pre-release is older than the release it leads to.
 *  A name that is not a release is older than nothing. */
export function olderRelease(named: unknown, floor: string) {
  const mine = typeof named === 'string' ? release.exec(named) : null,
    least = release.exec(floor)
  if (!mine || !least) return false
  for (const part of [1, 2, 3]) if (+mine[part] !== +least[part]) return +mine[part] < +least[part]
  return !!mine[4] && !least[4]
}

/** Refuses an agent older than its adapter runs, by the release it named when the protocol opened. One that names
 *  none is left to run. Both the one-turn and the persistent transport ask. */
export function requireRelease(tool: string | undefined, init: Fields) {
  const floor = adapterOf(tool)?.acpMinimum,
    named = init.agentInfo?.version
  need(!floor || !olderRelease(named, floor), `ACP needs ${tool} ${floor} or newer · ${named} is installed`)
}

/** The failure when an agent stopped to ask for a sign-in instead of opening the protocol. Whatever Fleet sent next
 *  would be read as the answer. The line itself is a credential in the making and goes nowhere. */
export function signInAsked(tool: string | undefined, line: string) {
  if (line.length <= 8192 && adapterOf(tool)?.asksSignIn?.(line))
    return Error('Authentication required · sign in with the ' + tool + ' CLI first')
}

// Context occupancy is a snapshot, separate from the billable usage in the prompt reply.
export function contextUpdate(update?: Fields) {
  if (update?.sessionUpdate !== 'usage_update') return
  const { used, size } = update
  if (Number.isSafeInteger(used) && used >= 0 && Number.isSafeInteger(size) && size > 0)
    return { type: 'usage_update', used, size }
}

/** ACP's answer to session/request_permission. Both the one-turn and the persistent transport send it. */
/** The session an ACP agent opened: the one it names, or the one it was asked for when it names none.
 *  The caller decides what a session nobody asked for means. */
export function namedSession(old: string | undefined, named: unknown) {
  const id = named ?? old
  need(typeof id === 'string' && /^[^\s\x00-\x1f]{1,256}$/.test(id), 'Invalid ACP session')
  return id
}

export function permissionReply(
  id: unknown,
  { optionId, withdrawn }: { optionId?: string; withdrawn: boolean },
): Fields {
  if (withdrawn) return { id, error: { code: -32800, message: 'Request cancelled' } }
  return { id, result: { outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } } }
}

// One ACP v1 turn per supervised process. Only this turn can request permission.
export async function converse(
  child: import('node:child_process').ChildProcess,
  cwd: string,
  options: AcpOptions,
  prompt: string,
  emit: (event: Fields) => void,
  permit?: Permit,
) {
  need(child.stdout && child.stdin, 'Missing ACP pipes')
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  const input = lines[Symbol.asyncIterator]()
  let seq = 0,
    sessionId: string | undefined,
    denied = false,
    broken: Error | undefined
  // The agent can withdraw a request with $/cancel_request before it is answered.
  const requests = permissionQueue(
    async (request, withdrawn) => permit?.(request, withdrawn),
    (id, answer) => {
      if (!answer.withdrawn && !answer.optionId) denied = true
      send(permissionReply(id, answer))
    },
    (e) => {
      broken ??= e
      lines.close()
    },
  )
  const send = (body: Fields) => child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', ...body }) + '\n')
  child.stdin.on('error', () => lines.close())
  async function call(method: string, params: Fields) {
    const id = ++seq
    send({ id, method, params })
    for (;;) {
      const { value, done } = await input.next()
      if (broken) throw broken
      need(!done, 'ACP closed before reply')
      // An agent may print a banner, a warning or its own log line on stdout. Only protocol frames count.
      let msg: Fields
      try {
        msg = JSON.parse(value)
      } catch {
        const asked = signInAsked(options.tool, value)
        if (!asked) continue
        emit({ ok: false, error: 'unauthenticated' })
        throw asked
      }
      if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') continue
      if (msg.method) {
        if (msg.id !== undefined) {
          if (msg.method === 'session/request_permission') {
            need(
              method === 'session/prompt' && sessionId && msg.params?.sessionId === sessionId,
              'ACP permission session mismatch',
            )
            requests.ask(msg.id, msg.params)
          } else send({ id: msg.id, error: { code: -32601, message: 'Unsupported client method' } })
        } else if (msg.method === '$/cancel_request') requests.withdraw(msg.params?.requestId)
        else if (msg.method === 'session/update') {
          const sid = msg.params?.sessionId,
            update = msg.params?.update
          need(sid === (sessionId ?? options.old), 'ACP session mismatch')
          // session/load replays history. Never count it as output from this turn.
          if (method !== 'session/prompt') continue
          const context = contextUpdate(update)
          if (context) emit(context)
          else if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text')
            emit({ delta: update.content.text })
        }
        continue
      }
      need(msg.id === id, 'Unexpected ACP response')
      if (msg.error) {
        // Agents report a lost login as -32000, as HTTP 401 or only in the error's data.
        let data = ''
        try {
          data = typeof msg.error.data === 'string' ? msg.error.data : JSON.stringify(msg.error.data ?? '')
        } catch {
          data = ''
        }
        const detail = String(msg.error.message ?? '') + ' ' + data.slice(0, 2000)
        const error =
          msg.error.code === -32000 ||
          msg.error.code === 401 ||
          /^Authentication required\b|\bunauthori[sz]ed\b|\bunauthenticated\b/i.test(detail)
            ? 'unauthenticated'
            : msg.error.code === 429 || /\bRESOURCE_EXHAUSTED\b|\bquota (?:exceeded|exhausted)\b/i.test(detail)
              ? { code: 'quota_exhausted', message: detail.trim().slice(0, 500) }
              : msg.error.message
        emit({ ok: false, error })
        throw Error('ACP request failed: ' + method)
      }
      // Abort any permission request abandoned by an early reply, then let the queue finish cleanup.
      const abandoned = requests.waiting > 0
      requests.withdrawAll()
      await requests.settled()
      if (broken) throw broken
      need(!abandoned, 'ACP returned with pending permission requests')
      need(!denied, 'ACP permission requires manual intervention')
      return msg.result
    }
  }
  try {
    const init = await call('initialize', { protocolVersion: 1, clientCapabilities: {} })
    need(init.protocolVersion === 1, 'Unsupported ACP version')
    requireRelease(options.tool, init)
    const caps = init.agentCapabilities
    const resume = caps?.sessionCapabilities?.resume ? 'session/resume' : caps?.loadSession ? 'session/load' : null
    if (options.probe) return emit({ protocolVersion: 1, resume })
    const { old, model, effort } = options
    need(!old || resume, 'ACP resume unavailable')
    const session = await call(old ? resume! : 'session/new', { cwd, mcpServers: [], sessionId: old })
    sessionId = namedSession(old, session?.sessionId)
    need(!old || sessionId === old, 'Invalid ACP session')
    if (!options.catalog) emit({ sid: sessionId })
    let config = session.configOptions
    function choices(category: string) {
      const opt = config?.find((x: Fields) => x.category === category || x.id === category)
      const legacy = !opt && category === 'model' && session.models
      const values = legacy
        ? legacy.availableModels.map((m: Fields) => ({ value: m.modelId, name: m.name }))
        : opt?.options?.flatMap((x: Fields) => x.options ?? [x])
      return { opt, legacy, values }
    }
    if (options.catalog) return emit({ models: choices('model').values ?? [] })
    for (const [category, wanted] of [
      ['model', model],
      ['thought_level', effort],
    ] as const) {
      if (!wanted) continue
      const { opt, legacy, values } = choices(category)
      const matches = values?.filter((x: Fields) => x.value === wanted || x.name === wanted)
      need(matches?.length === 1 && typeof matches[0].value === 'string', 'Unconfirmed ACP ' + category)
      const value = matches[0].value
      if (legacy) {
        if (legacy.currentModelId !== value) await call('session/set_model', { sessionId, modelId: value })
      } else if (opt.currentValue !== value) {
        config = (await call('session/set_config_option', { sessionId, configId: opt.id, value })).configOptions
        need(
          config.some((x: Fields) => x.id === opt.id && x.currentValue === value),
          'ACP setting rejected',
        )
      }
    }
    const result = await call('session/prompt', { sessionId, prompt: [{ type: 'text', text: prompt }] })
    need(result.stopReason === 'end_turn', 'Incomplete ACP turn')
    emit({ ok: true, usage: result.usage })
  } finally {
    requests.withdrawAll()
    lines.close()
  }
}
