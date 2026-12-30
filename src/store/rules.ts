import type { Attempt, Task, Run, Leader } from '../types.ts'
import { git, ancestor } from '../governance/git.ts'
import { task } from './store.ts'

// The rules that read a Run's state: what is integrated, what blocks a task, and when a budget is spent.
// One listing answers every task and dependency edge of a status. Asking Git per task and per edge
// cost 128 processes for 50 tasks. A SHA names its history, so the cached listing cannot go stale.
let reach: { key: string; commits: Set<string> } | undefined
function reachable(root: string, base: string, head: string) {
  const key = root + '\0' + base + '\0' + head
  if (reach?.key !== key) {
    const commits = ancestor(root, base, head)
      ? new Set([
          base,
          ...git(root, 'rev-list', '--end-of-options', base + '..' + head)
            .split('\n')
            .filter(Boolean),
        ])
      : new Set<string>()
    reach = { key, commits }
  }
  return reach.commits
}
export function integrated(state: Run, t: Task, head: string) {
  if (t.state !== 'done' || !t.commit) return false
  // Everything a Run accepts descends from its pinned base, so the listing is exact. A name instead of a SHA is asked directly.
  return /^[0-9a-f]{40,64}$/.test(head)
    ? reachable(state.root, state.base, head).has(t.commit)
    : ancestor(state.root, t.commit, head)
}
// Post-publication feedback has its own budget. Re-audits and restarts never reset it.
export const prRepairLimit = 3
export const repairsLeft = (s: Run) =>
  s.follow ? prRepairLimit + s.follow.startRepairs - (s.repairs ?? 0) : 2 - (s.repairs ?? 0)
export const needsDesign = (s: Run) => !!s.design && !s.designApproval
export const designExhausted = (s: Run) => s.audits.filter((a) => a.plan).length >= 2
export const blockers = (s: Run, t: Task, head: string) => t.after.filter((k) => !integrated(s, task(s, k), head))
export const turnLimit = (leader: Leader): number => leader.turnLimit ?? 8
// The leader's limit counts turns in a row that nobody asked for and that changed nothing. A person's message or
// any change to the work clears it, so it bounds what the leader does by itself and never a conversation.
export function idleTurns(leader: Leader): number {
  let n = 0
  for (let i = leader.attempts.length - 1; i >= 0 && !leader.attempts[i].progressed && !leader.attempts[i].asked; i--)
    n++
  return n
}
// Seconds before a leader takes up a turn that was cut off: the provider or its own process went away, or its time ran
// out. One entry per try in a row. A person decides after the last.
const outagePauses = [10, 60, 300]
export function outagePause(leader: Leader): number | undefined {
  let n = 0
  const cut = (attempt: Attempt) => attempt.failure === 'unavailable' || attempt.state === 'timed_out'
  for (let i = leader.attempts.length - 1; i >= 0 && cut(leader.attempts[i]); i--) n++
  return n ? outagePauses[n - 1] : undefined
}
// What a person sends the leader in their own words or as their own decision. The notes Fleet writes for a
// resume or a handoff are not among them, so an extra turn granted with --once stays exactly one turn.
const personal = new Set(['objective', 'message', 'decision_resolved', 'publication_allowed'])
type Event = { from: string; kind: string; automation?: string }
/** Whether a person is behind any of these events. */
export const asked = (batch: Event[]) => batch.some((m) => m.from === 'user' && !m.automation && personal.has(m.kind))
/** Whether the leader may take another turn: it has turns left, or a person is among those waiting for it. */
export const mayTurn = (leader: Leader, waiting: Event[]) => asked(waiting) || idleTurns(leader) < turnLimit(leader)
// Commands by which a leader moves the work. Reading, acknowledging, asking and chatting with the user are not among them.
export const leaderWork = (cmd: string, sub?: string, target?: string) =>
  ['init', 'repair', 'claim', 'dispatch', 'finish', 'cleanup', 'bind', 'handoff', 'audit', 'gate', 'reply'].includes(
    cmd,
  ) ||
  (cmd === 'send' && target !== 'user') ||
  (cmd === 'gates' && sub === 'create') ||
  (cmd === 'pr' && sub === 'create')
export const attemptLimit = (t: Task) => t.attemptLimit ?? 3
// Like Orca's Dispatch breaker, failed starts have their own streak. Fleet also bounds
// attempts without a usable result. The first streak to hit the limit pauses this task.
const struck = ['failed', 'timed_out', 'no_output', 'interrupted', 'inspection_required', 'modified', 'mismatch']
export function strikes(t: Task): number {
  let n = 0
  for (let i = t.attempts.length - 1; i >= 0 && struck.includes(t.attempts[i].state ?? ''); i--)
    if (!t.attempts[i].userStopped) n++
  const starts = t.dispatchFailures ?? 0
  // Older Runs may already have reassigned this checkout's slot under the combined limit.
  if (!t.separateStartFailures && t.state === 'dispatch_failed' && n + starts >= attemptLimit(t)) return n + starts
  return Math.max(n, starts)
}
export function independent(tasks: Task[], reviewer: { vendor: string }) {
  const authors = tasks.filter((t) => t.type === 'implement')
  return (authors.length ? authors : tasks).some((t) => t.agent.vendor !== reviewer.vendor)
}

/** A task or review in one of these states has work under way. */
export const inProgress = (state: unknown) => ['running', 'checking', 'queued', 'dispatching'].includes(state as string)
/** Whether a task has work under way: an attempt, or the checks that follow one. */
export const busy = (t: Task) => !!t.checking || inProgress(t.state)
/** Nothing is under way and nothing waits for the leader, so the next move is the user's. */
export const quiet = (s: Run) =>
  s.leader?.state !== 'running' &&
  !s.tasks.some(busy) &&
  s.audits.at(-1)?.state !== 'running' &&
  !(s.mail ?? []).some((m) => m.to === 'leader' && m.status === 'queued' && !m.turn && !m.ack)
/** A task out of attempts waits for a person. Its checkout stays, but it must not hold up independent work. */
export const slots = (s: Run) =>
  s.limit - s.tasks.filter((t) => t.worktree && t.state !== 'done' && !budgetExhausted(t)).length
export function budgetExhausted(t: Task) {
  return !!t.type && strikes(t) >= attemptLimit(t) && [...struck, 'dispatch_failed'].includes(t.state)
}

// Plans reserve this ID, even when the Run has no leader.
export function isLeader(owner: Task | Leader | { id: 'review' }): owner is Leader {
  return owner.id === 'leader'
}

export function activeTurn(owner?: Task | Leader) {
  if (!owner) return false
  return (
    owner.state === 'running' || ('checking' in owner && !!owner.checking) || ('dispatch' in owner && !!owner.dispatch)
  )
}
