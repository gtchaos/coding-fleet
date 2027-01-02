import { once } from 'node:events'
import { setTimeout as wait } from 'node:timers/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  callRuntime,
  independentTerminal,
  previewConversation,
  UncertainDelivery,
  type DeviceAction,
  type TerminalCall,
} from '../runtime/rpc/client.ts'
import { exactFields, uploadLimit } from '../shared/protocol/actions.ts'
import { permits, type Grant, type GrantRef } from '../devices/registry.ts'
import type { workspace } from '../store/workspace.ts'
import { need } from '../governance/git.ts'

type Workspace = ReturnType<typeof workspace>
export function reference({ id, host, workspace, page, origin, revision }: Grant): GrantRef {
  return { id, host, workspace, page, origin, revision }
}

async function json(req: IncomingMessage, fields: string[], optional: string[] = []) {
  const n = Number(req.headers['content-length'])
  const limit = optional.includes('attachments') ? Math.ceil(uploadLimit / 3) * 4 + 49152 : 32768
  need(n > 0 && n <= limit && req.headers['content-type'] === 'application/json', 'Invalid request')
  let data = ''
  req.setEncoding('utf8')
  for await (const chunk of req) data += chunk
  const value = JSON.parse(data)
  need(
    value && exactFields(value, [...fields, ...optional.filter((key) => Object.hasOwn(value, key))]),
    'Invalid request',
  )
  return value
}

async function terminalRequest(req: IncomingMessage, parts: string[]): Promise<TerminalCall> {
  if (req.method === 'GET') {
    if (!parts.length) return { op: 'list' }
    if (parts.length === 2 && parts[0] === 'receipts') return { op: 'lookup', requestId: parts[1] }
  }
  need(req.method === 'POST', 'Invalid request')
  if (!parts.length) return { op: 'create', ...(await json(req, ['requestId'])) }
  const [terminalId, op] = parts
  need(parts.length === 2, 'Invalid request')
  const lease = ['daemonEpoch', 'controllerId', 'generation']
  switch (op) {
    case 'attach':
    case 'stop':
      return { op, terminalId, ...(await json(req, ['daemonEpoch'])) }
    case 'detach':
    case 'read':
      return { op, terminalId, ...(await json(req, lease)) }
    case 'input':
      return { op, terminalId, ...(await json(req, [...lease, 'sequence', 'input'])) }
    case 'receipt':
      return { op, terminalId, ...(await json(req, [...lease, 'sequence'])) }
    case 'resize':
      return { op, terminalId, ...(await json(req, [...lease, 'cols', 'rows'])) }
    default:
      throw Error('Invalid request')
  }
}

async function conversationRequest(req: IncomingMessage, parts: string[]): Promise<DeviceAction> {
  const [conversation, method] = parts
  if (req.method === 'GET') {
    if (!parts.length) return { op: 'list' }
    if (parts.length === 1 && (conversation === 'usage' || conversation === 'automations')) return { op: conversation }
    if (parts.length === 1 && conversation === 'inbox') return { op: 'list', inbox: true }
    if (parts.length === 1 && conversation === 'options') return { op: 'agents', options: true }
    if (parts.length === 1 && conversation === 'tools') return { op: 'agents', options: 'tools' }
    if (parts.length === 2 && conversation === 'options') return { op: 'agents', options: true, tool: method }
    if (parts.length === 1 && conversation === 'agents') return { op: 'agents' }
    if (parts.length === 2 && conversation === 'receipts') return { op: 'receipt', requestId: method }
    if (
      method === 'attachments' &&
      parts.length === 4 &&
      /^[1-9][0-9]*$/.test(parts[3]) &&
      Number.isSafeInteger(Number(parts[3]))
    )
      return { op: 'attachment', conversation, item: parts[2], marker: Number(parts[3]) }
    if (method === 'history' && parts.length <= 3) return { op: 'history', conversation, before: parts[2] }
  }
  need(req.method === 'POST', 'Invalid request')
  if (parts.length === 3 && conversation === 'bots' && parts[2] === 'edit')
    return {
      op: 'editBot',
      id: method,
      ...(await json(req, ['revision', 'expectedHome', 'name', 'role', 'agent', 'execution'], ['model', 'provider'])),
    }
  if (parts.length === 3 && conversation === 'bots' && parts[2] === 'restart')
    return { op: 'restartBot', id: method, ...(await json(req, ['home'])) }
  if (parts.length === 1 && conversation === 'bots')
    return {
      op: 'createBot',
      ...(await json(req, ['id', 'name', 'role', 'agent'], ['model', 'provider', 'execution'])),
    }
  if (!parts.length)
    return {
      op: 'create',
      ...(await json(
        req,
        ['agent', 'body', 'requestId'],
        ['model', 'provider', 'execution', 'attachments', 'bot', 'botRevision'],
      )),
    }
  need(parts.length === 2, 'Invalid request')
  switch (method) {
    case 'messages':
      return { op: 'send', conversation, ...(await json(req, ['body', 'requestId'], ['attachments'])) }
    case 'permissions':
      return { op: 'answer', conversation, ...(await json(req, ['attempt', 'request', 'choice'])) }
    case 'stop':
      return { op: 'stop', conversation, ...(await json(req, ['attempt'])) }
    case 'read':
      return { op: 'markRead', conversation, ...(await json(req, ['item'])) }
    default:
      throw Error('Invalid request')
  }
}

// Back off endpoint discovery once per offline target. Only an active
// viewer can initiate a probe. Never share a Device's snapshot.
export function passiveProbe() {
  let until = 0,
    backoff = 250,
    checking = false
  return async function probe<T>(read: () => Promise<T>, signal: AbortSignal) {
    if (signal.aborted || checking || performance.now() < until) return
    const retry = until > 0
    if (retry) checking = true
    try {
      const result = await read()
      backoff = 250
      until = 0
      return result
    } catch (e) {
      if (signal.aborted) return
      if (
        !['ENOENT', 'ECONNREFUSED'].includes((e as NodeJS.ErrnoException).code ?? '') &&
        !(e instanceof UncertainDelivery)
      )
        throw e
      until = performance.now() + backoff
      backoff = Math.min(8000, backoff * 2)
    } finally {
      if (retry) checking = false
    }
  }
}
export function resources(ws: Workspace, track = () => {}, probe = passiveProbe()) {
  const viewers = new Map<ServerResponse, string>()
  async function stream(res: ServerResponse, ref: GrantRef, id: string, valid: () => boolean) {
    if (viewers.size >= 16 || [...viewers.values()].filter((d) => d === ref.id).length >= 4)
      return res.writeHead(429).end()
    const controller = new AbortController()
    const { signal } = controller
    viewers.set(res, ref.id)
    res.once('close', () => {
      viewers.delete(res)
      controller.abort()
    })
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' })
    res.flushHeaders()
    let previous: string | undefined
    while (!signal.aborted && valid()) {
      let frame: string | undefined
      try {
        const result = await probe(() => previewConversation(ws, ref, id, signal), signal)
        frame = result === undefined ? '' : JSON.stringify(result)
      } catch {
        if (signal.aborted) return
        return res.end('event: unavailable\ndata: {}\n\n')
      }
      if (!valid() || signal.aborted) break
      const event =
        frame === previous ? ': alive\n\n' : frame ? 'data: ' + frame + '\n\n' : 'event: stale\ndata: {}\n\n'
      if (!res.write(event)) await once(res, 'drain', { signal })
      previous = frame
      await wait(500, undefined, { signal })
    }
    if (!res.writableEnded) res.end('event: expired\ndata: {}\n\n')
  }
  return async (req: IncomingMessage, res: ServerResponse, grant: Grant, valid: () => boolean) => {
    const deny = (status: number) => res.writeHead(status).end()
    const [, area, ...parts] = (req.url ?? '').split('/')
    if (parts.some((p) => !/^[-a-zA-Z0-9_]{1,96}$/.test(p))) return deny(404)
    const ref = reference(grant)
    const reply = (value: unknown) =>
      valid() ? res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(value)) : deny(403)
    if (req.method === 'POST' && req.headers.origin !== grant.page) return deny(403)
    try {
      if (area === 'terminals') {
        if (!permits(grant, 'terminal')) return deny(403)
        const call = await terminalRequest(req, parts)
        if (!valid()) return deny(403)
        return reply(await independentTerminal(ws, call, process.env, ref))
      }
      if (area !== 'conversations') return deny(404)
      if (!permits(grant, 'read')) return deny(403)
      if (parts.length === 2 && parts[1] === 'events' && req.method === 'GET')
        return await stream(res, ref, parts[0], valid)
      if (req.method === 'POST' && (!parts.length || parts[1] === 'messages') && !permits(grant, 'chat'))
        return deny(403)
      const action = await conversationRequest(req, parts)
      if (!valid()) return deny(403)
      const write = action.op === 'create' || action.op === 'send'
      try {
        const { value } = await callRuntime({
          method: 'conversation',
          workspace: ws,
          args: { op: 'device', grant: ref, action },
          wakeEnv:
            write || action.op === 'agents' || action.op === 'createBot' || action.op === 'editBot'
              ? process.env
              : undefined,
        })
        if (write) track()
        return reply(value)
      } catch (error) {
        if (write && error instanceof UncertainDelivery) track()
        throw error
      }
    } catch (error) {
      if (res.headersSent) return res.destroy()
      if (error instanceof UncertainDelivery) return deny(503)
      const message = error instanceof Error ? error.message : ''
      if (message.includes('access denied')) return deny(403)
      if (message === 'Restricted agent signed out') return deny(422)
      if (message === 'Unknown conversation') return deny(404)
      if (error instanceof SyntaxError || message.startsWith('Invalid')) return deny(400)
      return deny(409)
    }
  }
}
