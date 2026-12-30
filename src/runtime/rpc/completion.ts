import { isRecord, processOutcomes, failures, sessionEvidence, type Attempt, type ProcessOutcome } from '../../types.ts'
import { need, text } from '../../governance/git.ts'

export type ProcessResult = Pick<Attempt, 'code' | 'error'> & { state: ProcessOutcome }
export type WorkerResult = ProcessResult | { state: 'dispatch_failed'; error: string }
export type LeaderResult = ProcessResult &
  Pick<
    Attempt,
    | 'id'
    | 'live'
    | 'answer'
    | 'success'
    | 'failure'
    | 'incomplete'
    | 'tokens'
    | 'evidence'
    | 'session'
    | 'actual'
    | 'actualEffort'
    | 'unexpectedModel'
    | 'authRejected'
  >

function isProcessResult(value: unknown): value is ProcessResult & Record<string, unknown> {
  if (!isRecord(value)) return false
  const { state, code, error } = value
  return (
    processOutcomes.some((outcome) => state === outcome) &&
    (code === undefined || code === null || Number.isSafeInteger(code)) &&
    (error === undefined || typeof error === 'string')
  )
}

export function workerResult(value: unknown): WorkerResult {
  if (isRecord(value) && value.state === 'dispatch_failed') {
    need(typeof value.error === 'string', 'Invalid worker outcome')
    return { state: 'dispatch_failed', error: value.error }
  }
  need(isProcessResult(value), 'Invalid worker outcome')
  return { state: value.state, code: value.code, error: value.error }
}

function isLeaderResult(value: unknown): value is LeaderResult {
  if (!isProcessResult(value) || !text(value.id)) return false
  const {
    live,
    answer,
    actual,
    actualEffort,
    unexpectedModel,
    success,
    incomplete,
    authRejected,
    session,
    tokens,
    failure,
    evidence,
  } = value
  return (
    [live, answer, actual, actualEffort, unexpectedModel].every((v) => v === undefined || typeof v === 'string') &&
    [success, incomplete, authRejected].every((v) => v === undefined || typeof v === 'boolean') &&
    (session === undefined || session === null || typeof session === 'string') &&
    (tokens === undefined || (typeof tokens === 'number' && Number.isSafeInteger(tokens) && tokens >= 0)) &&
    (failure === undefined || failures.some((item) => item === failure)) &&
    (evidence === undefined || sessionEvidence.some((item) => item === evidence))
  )
}

// Both endpoints project the receipt. Launch arguments, environment and
// session ownership always come from the reservation, never from the result.
export function leaderResult(attempt: unknown): LeaderResult {
  need(isLeaderResult(attempt), 'Invalid leader outcome')
  const {
    id,
    live,
    code,
    state,
    answer,
    error,
    success,
    failure,
    incomplete,
    tokens,
    evidence,
    session,
    actual,
    actualEffort,
    unexpectedModel,
    authRejected,
  } = attempt
  return {
    id,
    live,
    code,
    state,
    answer,
    error,
    success,
    failure,
    incomplete,
    tokens,
    evidence,
    session,
    actual,
    actualEffort,
    unexpectedModel,
    authRejected,
  }
}
