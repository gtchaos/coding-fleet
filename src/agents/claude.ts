import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { spawnSync } from 'node:child_process'
import {
  killGroup,
  startAgent,
  imageData,
  classifyFailure,
  extractTokens,
  permissionQueue,
  turnClock,
  turnPermit,
  type LiveTurnResult,
  type LiveHooks,
  type OpenLive,
} from './stream.ts'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { claudeUsage } from './usage.ts'
import { need } from '../governance/git.ts'
import type { Adapter, Fields } from '../types.ts'

function claudeActive(binary: string, root: string, id: string) {
  if (!['sessions', 'jobs'].some((d) => fs.existsSync(path.join(root, d)))) return false
  const result = spawnSync(binary, ['agents', '--json'], {
    cwd: os.homedir(),
    encoding: 'utf8',
    timeout: 3000,
    killSignal: 'SIGKILL',
  })
  let rows
  try {
    rows = JSON.parse(result.stdout)
  } catch {}
  need(
    result.status === 0 && Array.isArray(rows),
    'Cannot verify active Claude sessions. Check claude agents --json before resuming.',
  )
  return rows.some((row) => row?.sessionId === id && (row.pid || row.state === 'working' || row.state === 'blocked'))
}

/** One line for a Claude tool call: the shell command itself, or the tool with what it works on. */
export function toolLabel(name: string, input: Fields | undefined) {
  const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim().split('\n')[0] : undefined)
  const command = name === 'Bash' ? text(input?.command) : undefined
  const file = text(input?.file_path) ?? text(input?.path) ?? text(input?.notebook_path)
  const detail =
    command ??
    (file ? file.split('/').slice(-2).join('/') : undefined) ??
    text(input?.pattern) ??
    text(input?.url) ??
    text(input?.query) ??
    text(input?.description)
  const label = command ?? name + (detail ? ' ' + detail : '')
  return label.length > 100 ? label.slice(0, 99) + '…' : label
}

// Tool availability is fixed at process startup, including resume. A structured reply
// is only a proposal. No tool request can widen this set or authorize a Run.
export const isolated = ['--strict-mcp-config', '--disable-slash-commands', '--setting-sources', '']
const workersArgs = [
  '--tools',
  'Read,Grep,Glob',
  ...isolated,
  '--append-system-prompt',
  'Answer questions with kind answer. For requested code changes, propose one self-contained objective with kind work and end your turn. Clarify ambiguity first. Never execute work.',
  '--json-schema',
  JSON.stringify({
    type: 'object',
    additionalProperties: false,
    required: ['kind', 'body'],
    properties: { kind: { type: 'string', enum: ['answer', 'work'] }, body: { type: 'string', minLength: 1 } },
  }),
]

const allowOnce = 'allow'

const openLive: OpenLive = async (agent, cwd, env, opts) => {
  const { binary } = agent
  if (agent.restricted && opts.auto) throw Error('Restricted chat requires single-use permissions')
  const requested = opts.old ?? randomUUID()
  const args = [
    '--print',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--verbose',
    '--include-partial-messages',
    ...(opts.workers
      ? workersArgs
      : agent.restricted
        ? [
            ...isolated,
            '--permission-mode',
            agent.deviceMode === 'edit' ? 'acceptEdits' : 'default',
            '--tools',
            'Read,Grep,Glob,Bash,Edit,Write',
          ]
        : []),
    ...(agent.model ? ['--model', agent.model] : []),
    ...(agent.effort ? ['--effort', agent.effort] : []),
    // Without the bypass the CLI sends what it would prompt for to its host, as it does for the Agent SDK.
    ...(opts.auto ? ['--permission-mode', 'bypassPermissions'] : ['--permission-prompt-tool', 'stdio']),
    ...(opts.old ? ['--resume', opts.old] : ['--session-id', requested]),
  ]
  const { child, end } = startAgent(binary, args, cwd, env, opts)
  let closed = false,
    sessionId: string | undefined = opts.old
  let activeTurn:
    | {
        hooks: LiveHooks
        streamed: string
        tokens?: number
        resolve: (r: LiveTurnResult) => void
        clock: ReturnType<typeof turnClock>
      }
    | undefined
  const write = (frame: Fields) => {
    if (!closed && child.stdin.writable) child.stdin.write(JSON.stringify(frame) + '\n')
  }
  // Whatever ends a turn ends its clock and the requests it left open.
  const endTurn = () => {
    const done = activeTurn!
    done.clock.stop()
    activeTurn = undefined
    requests.withdrawAll()
    return done
  }
  const answer = (request_id: unknown, response: Fields) =>
    write({ type: 'control_response', response: { subtype: 'success', request_id, response } })
  const refuse = (id: unknown) => answer(id, { behavior: 'deny', message: 'Declined in Fleet.' })
  const requests = permissionQueue(
    (request, withdrawn) => turnPermit(activeTurn?.hooks.permit, activeTurn?.clock)(request, withdrawn),
    (id, { optionId, withdrawn }, request) => {
      // The CLI gave up on a withdrawn request. It expects no answer.
      if (withdrawn) return
      if (optionId === allowOnce) answer(id, { behavior: 'allow', updatedInput: request.toolCall.rawInput })
      else refuse(id)
    },
    (_, id) => refuse(id),
  )
  let ready: ((ok: boolean) => void) | undefined
  const cleanup = (reason: string) => {
    if (closed) return
    closed = true
    ready?.(false)
    if (activeTurn) {
      const done = endTurn()
      done.resolve({
        ok: false,
        session: sessionId,
        answer: done.streamed,
        tokens: done.tokens,
        error: reason,
        failure: classifyFailure(reason),
      })
    }
  }
  child.once('error', (e) => cleanup(e.message))
  child.once('exit', (code) => cleanup('Claude stream-json exited (' + (code ?? 'signal') + ')'))
  child.stdin.on('error', () => cleanup('Claude stdin closed'))
  await once(child, 'spawn')
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  const calls = new Map<unknown, { name: string; json: string; id?: string }>()
  lines.on('line', (line) => {
    let msg: Fields
    try {
      msg = JSON.parse(line)
    } catch {
      return
    }
    if (!msg || typeof msg !== 'object') return
    if (msg.type === 'control_response') return ready?.(msg.response?.subtype === 'success')
    if (msg.type === 'control_cancel_request') return requests.withdraw(msg.request_id)
    if (msg.type === 'control_request') {
      const { subtype, tool_name, input } = msg.request ?? {}
      // Only the turn in progress can ask, and only about a tool call.
      if (subtype !== 'can_use_tool' || !activeTurn) return refuse(msg.request_id)
      return requests.ask(msg.request_id, {
        reason:
          typeof input?.description === 'string' && input.description.trim() ? input.description.trim() : undefined,
        toolCall: {
          kind: tool_name === 'Bash' ? 'execute' : undefined,
          title: String(msg.request.display_name ?? tool_name ?? 'tool call'),
          rawInput: input && typeof input === 'object' ? input : {},
        },
        options: [
          { optionId: allowOnce, name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
        ],
      })
    }
    if (!activeTurn) return
    // A CLI can echo user input. Keep image data out of the persisted event log.
    if (msg.type === 'user' && Array.isArray(msg.message?.content)) {
      msg.message.content = msg.message.content.filter((part: Fields) => part?.type !== 'image')
    }
    activeTurn.hooks.onLog?.(msg)
    if (typeof msg.session_id === 'string') {
      sessionId = msg.session_id
      activeTurn.hooks.onSession?.(sessionId)
      // Whoever hears the session named may close it, and the turn with it.
      if (!activeTurn) return
    }
    if (msg.type === 'stream_event') {
      const ev = msg.event
      if (ev?.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && typeof ev.delta.text === 'string') {
        activeTurn.streamed += ev.delta.text
        activeTurn.hooks.onDelta?.(ev.delta.text)
      } else if (
        ev?.type === 'content_block_start' &&
        ev.content_block?.type === 'tool_use' &&
        typeof ev.content_block.name === 'string'
      ) {
        // The arguments arrive in pieces after the name. Report the call once they are complete.
        calls.set(ev.index, { id: ev.content_block.id, name: ev.content_block.name, json: '' })
        activeTurn.hooks.onPhase?.('calling ' + ev.content_block.name)
      } else if (
        ev?.type === 'content_block_delta' &&
        ev.delta?.type === 'input_json_delta' &&
        typeof ev.delta.partial_json === 'string'
      ) {
        const call = calls.get(ev.index)
        if (call) call.json += ev.delta.partial_json
      } else if (ev?.type === 'content_block_stop' && calls.has(ev.index)) {
        const call = calls.get(ev.index)!
        calls.delete(ev.index)
        let input: Fields | undefined
        try {
          input = JSON.parse(call.json)
        } catch {}
        activeTurn.hooks.onTool?.('$ ' + toolLabel(call.name, input), call.id)
      }
    } else if (msg.type === 'result') {
      const done = endTurn()
      const tokens = extractTokens(claudeUsage(msg.usage))
      const structured = opts.workers ? msg.structured_output : undefined
      const valid =
        structured &&
        (structured.kind === 'answer' || structured.kind === 'work') &&
        typeof structured.body === 'string' &&
        structured.body.trim() &&
        (structured.kind !== 'work' || structured.body.length <= 4000)
      const ok = !msg.is_error && (!opts.workers || !!valid)
      // On failure the result is the CLI's error notice, not the model's reply.
      const answer = ok && typeof msg.result === 'string' && msg.result ? msg.result : done.streamed
      const detail = ok ? '' : String(msg.result ?? msg.error ?? 'Claude turn failed')
      done.resolve({
        ok,
        session: sessionId ?? requested,
        answer: ok && opts.workers ? structured.body : answer,
        ...(ok && structured?.kind === 'work' ? { proposal: true as const } : {}),
        tokens,
        error: ok ? undefined : detail,
        failure: ok ? undefined : classifyFailure(detail),
      })
    }
  })
  if (!opts.auto) {
    // The Agent SDK opens the control channel this way before the CLI sends it any request.
    const opened = new Promise<boolean>((resolve) => {
      ready = resolve
    })
    const timer = setTimeout(() => ready?.(false), 8000)
    write({ type: 'control_request', request_id: randomUUID(), request: { subtype: 'initialize', hooks: null } })
    const ok = await opened
    clearTimeout(timer)
    ready = undefined
    if (!ok) {
      lines.close()
      killGroup(child.pid)
      throw Error('Claude did not open its permission channel')
    }
  }
  return {
    tool: 'claude',
    token: opts.token,
    acceptsImages: true,
    requestedId: requested,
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
      need(!closed, 'Claude live session closed')
      const content = images.length
        ? [
            { type: 'text', text: prompt },
            ...images.map((image) => ({
              type: 'image',
              source: { type: 'base64', media_type: image.mimeType, data: imageData(image) },
            })),
          ]
        : prompt
      return await new Promise<LiveTurnResult>((resolve) => {
        const clock = turnClock(timeoutMs, () => {
          if (activeTurn?.clock !== clock) return
          const done = endTurn()
          killGroup(child.pid)
          done.resolve({
            ok: false,
            session: sessionId,
            answer: done.streamed,
            tokens: done.tokens,
            timedOut: true,
            error: 'Leader turn timed out',
          })
        })
        activeTurn = { hooks, streamed: '', resolve, clock }
        write({ type: 'user', message: { role: 'user', content } })
      })
    },
    interrupt() {
      killGroup(child.pid)
    },
    // Whoever closes the session ends the turn in it too. Nothing is left that could.
    close() {
      cleanup('Claude live session closed')
      lines.close()
      end()
    },
  }
}

export const claude: Adapter = {
  version: ['--version'],
  checked: { version: '2.1.358', level: 'handshake' },
  auth: {
    check: () => ['auth', 'status', '--json'],
    parse(code, out) {
      const status = JSON.parse(out)
      return code === 0 && status.loggedIn === true ? 'Signed in' : status.loggedIn === false ? 'Signed out' : 'Unknown'
    },
    login: () => ['auth', 'login'],
  },
  modelHints: () => ['sonnet', 'opus', 'haiku'].map((model) => ({ provider: 'anthropic', model })),
  openLive,
  session: {
    attach: '--resume',
    autoOpen: true,
    aliases: ['-r', '--session-id'],
    active: claudeActive,
    storage: (home, env = process.env) => env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'),
    fork: (id) => ['--resume', id, '--fork-session'],
  },
  vendor: 'anthropic',
  modelHint: /^(claude|opus|sonnet|haiku)/i,
  resume: '--resume',
  effort: true,
  assign: true,
  terminal: true,
  launch({ binary, model, effort }, old, session, review, auto) {
    const args = [binary]
    if (model) args.push('--model', model)
    if (effort) args.push('--effort', effort)
    // A review reads the checkout and nothing else. The person's MCP servers stay out of it, as with Pi's --no-mcp.
    if (review) args.push('--tools', 'Read,Grep,Glob', '--strict-mcp-config')
    else args.push(old ? '--resume' : '--session-id', session!)
    // Headless Claude has nobody to ask, so a prompt is a refusal. Under the automatic policy it does not prompt.
    if (auto && !review) args.push('--permission-mode', 'bypassPermissions')
    // The init event confirms the session at startup. A final-only result loses it on a timeout or stop.
    args.push('--output-format', 'stream-json', '--verbose')
    return [...args, '-p']
  },
  event(e) {
    if (e.type === 'system' && e.subtype === 'init') return { sid: e.session_id, actual: e.model }
    if (e.type === 'result')
      return {
        sid: e.session_id,
        usage: claudeUsage(e.usage),
        answer: e.result,
        ok: e.is_error === false || (!e.is_error && e.subtype === 'success'),
        // The live session reads the same notice from the same field.
        error: e.is_error ? (e.error ?? e.result) : undefined,
      }
  },
}
