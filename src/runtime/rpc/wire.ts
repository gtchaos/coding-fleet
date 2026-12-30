import { text } from '../../governance/git.ts'
import { attemptOutcomes, isRecord } from '../../types.ts'
import type { RpcRequest, RuntimeResult } from './protocol.ts'

function isNotice(value: unknown): value is NonNullable<RuntimeResult['notice']> {
  return isRecord(value) && ['event', 'title', 'body', 'run', 'root'].every((key) => typeof value[key] === 'string')
}

// JSON omits a void return value. The caller still needs the result envelope
// to distinguish that reply from a lost one.
function isResult(result: unknown): result is RuntimeResult {
  if (!isRecord(result)) return false
  const { runId, wake, liveWake, notice } = result
  return (
    (runId === undefined || typeof runId === 'string') &&
    (wake === undefined || typeof wake === 'string') &&
    (liveWake === undefined || typeof liveWake === 'boolean') &&
    (notice === undefined || isNotice(notice))
  )
}

function message(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && text(value.id) && text(value.from) && text(value.to) && typeof value.body === 'string'
}

function acknowledged(value: unknown, id: unknown) {
  return message(value) && value.id === id && isRecord(value.ack) && text(value.ack.by) && text(value.ack.at)
}

// Correlate mutation receipts with the submitted message, decision or attempt.
function validReceipt(request: RpcRequest, { value, runId }: RuntimeResult): boolean {
  switch (request.method) {
    case 'create':
      return typeof value === 'string' && value.length > 0 && text(runId)
    case 'rename':
      return text(value)
    case 'ack': {
      const ids: unknown = request.args.messageIds
      if (!Array.isArray(ids) || !ids.length) return false
      if (ids.length === 1) return acknowledged(value, ids[0])
      return (
        Array.isArray(value) &&
        value.length === ids.length &&
        value.every((item, index) => acknowledged(item, ids[index]))
      )
    }
    case 'send':
      if (request.args.note !== undefined)
        return isRecord(value) && text(value.task) && value.note === request.args.note
      return message(value) && value.to === request.name
    case 'chat':
      return message(value) && value.to === request.name
    case 'ask':
      return message(value)
    case 'reply':
      return message(value) && value.reply === request.name
    case 'gates':
      if (!request.args.sub) return Array.isArray(value)
      return message(value) && (request.args.sub === 'create' || value.reply === request.name)
    case 'decision':
      return message(value) && value.reply === request.args.id
    case 'inbox':
      return request.args.id !== undefined
        ? message(value) && value.id === request.args.id
        : Array.isArray(value) && value.every(message)
    case 'answer':
      return value === null || (message(value) && value.reply === request.args.id)
    case 'dispatch':
      return (
        isRecord(value) &&
        value.id === request.args.dispatchId &&
        value.pid === request.args.pid &&
        value.task === request.name
      )
    case 'finishLeader':
      return typeof value === 'boolean'
    case 'finishWorker':
      if (!isRecord(value)) return false
      if (request.result.state === 'dispatch_failed')
        return value.state === 'dispatch_failed' && typeof value.error === 'string'
      return value.id === request.attempt && attemptOutcomes.some((outcome) => value.state === outcome)
    default:
      return true
  }
}

export type Reply = { result: RuntimeResult } | { error: string }

// Each frame has one purpose. A log line cannot also acknowledge a mutation.
export function decodeReply(frame: string, id: string, request: RpcRequest): Reply | { line: string } | undefined {
  const message: unknown = JSON.parse(frame)
  if (!isRecord(message) || message.id !== id) return
  const { line, result, error } = message
  if (line !== undefined) {
    if (typeof line === 'string' && result === undefined && error === undefined) return { line }
    return
  }
  if (error !== undefined) {
    if (typeof error === 'string' && result === undefined) return { error }
    return
  }
  if (!isResult(result)) return
  if (!validReceipt(request, result)) return
  return { result }
}
