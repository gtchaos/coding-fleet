import { attached, stopRequested, supervised } from '../../agents/agents.ts'
import type { Fields, Attempt } from '../../types.ts'

// A phone can queue to the current session, never start a ready worker or
// turn a stopped session back into a runnable one.
export function remoteTargets(name: string, owner?: Fields) {
  if (!owner || name === 'review' || owner.checking || attached(owner)) return {}
  const last: Attempt | undefined = owner.attempts.at(-1)
  if (owner.userStopped || last?.userStopped || (last && stopRequested(last))) return {}
  const running = owner.state === 'running' && last?.log && supervised(last)
  const leader = name === 'leader'
  const available = running || (leader && owner.state === 'idle')
  const target = leader ? (owner.attempts.findLast((r: Attempt) => r.handoff)?.id ?? 'original') : last?.id
  return { attempt: running ? last.id : undefined, expected: available && !owner.gate ? target : undefined }
}
