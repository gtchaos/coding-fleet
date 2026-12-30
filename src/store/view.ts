import type { Attempt, Fields, Task, Run, Message, Leader } from '../types.ts'
import { commit, need, pollCommit } from '../governance/git.ts'
import { hasGithubOrigin, pollGithubOrigin } from '../integrations/github.ts'
import { attached, observe, originalHost, recovery, stalled, stalledAudit } from '../agents/agents.ts'
import { read, optionalRun, type location } from './store.ts'
import {
  isLeader,
  designExhausted,
  needsDesign,
  integrated,
  blockers,
  turnLimit,
  idleTurns,
  attemptLimit,
  strikes,
  slots,
  budgetExhausted,
} from './rules.ts'

// The read-only projection of a Run that status and the dashboard show.
const icons: Record<string, string> = {
  openai: '🟢',
  anthropic: '🟠',
  google: '✨',
  deepseek: '🐋',
  moonshotai: '🌙',
  zhipuai: '🔷',
  minimax: '🟣',
  bedrock: '☁',
}
export function verification(t: Task) {
  const v = t.verification
  if (!v || t.checking || !['done', 'verification_failed'].includes(t.state)) return
  if (v.attempt && v.attempt !== t.attempts.at(-1)?.id) return
  return v
}
type ReviewRow = Pick<Task, 'agent' | 'goal' | 'attempts' | 'commit'> & { id: 'review'; state: string }

function row(t: Task | Leader | ReviewRow): Fields {
  const worker = 'type' in t ? t : undefined
  const leader = isLeader(t) ? t : undefined
  const { tool, vendor, model, effort } = t.agent
  const last = t.attempts.at(-1)
  const attempt: Partial<Attempt> = { ...last }
  if (t.state === 'running' && attempt.log) observe(tool, attempt)
  const attempts = last ? [...t.attempts.slice(0, -1), attempt] : []
  const counts = tokenCounts(attempts)
  const tokensByVendor: Record<string, number | null> = Object.create(null)
  for (const attempt of attempts) {
    const key = attempt.agent?.vendor ?? 'unknown'
    if (Number.isSafeInteger(attempt.tokens)) tokensByVendor[key] = (tokensByVendor[key] ?? 0) + attempt.tokens!
    else tokensByVendor[key] ??= null
  }
  const partial = counts.length < t.attempts.length || ['running', 'native', 'claimed'].includes(t.state)
  const total = counts.reduce((n, x) => n + x, 0)
  const current: Partial<Attempt> = ['pending', 'claimed', 'dispatching', 'dispatch_failed', 'superseded'].includes(
    t.state,
  )
    ? {}
    : attempt
  // Status never repairs state. It only says that nothing is running any more.
  const stale = stalled(t)
  const limit = leader ? turnLimit(leader) : worker ? attemptLimit(worker) : undefined
  const spent = leader ? idleTurns(leader) : worker ? strikes(worker) : 0
  const remaining = limit === undefined ? undefined : Math.max(0, limit - spent)
  const exhausted = worker ? budgetExhausted(worker) : remaining === 0
  return {
    task: t.id,
    limit,
    remaining,
    left: limit ? remaining + '/' + limit : '—',
    transport: t.agent.transport ?? (tool === 'native' ? 'host' : 'cli'),
    type: worker?.type,
    goal: t.goal,
    state: stale ? 'stale' : worker?.checking ? 'checking' : t.state,
    stale,
    vendor: (icons[vendor] ?? '•') + ' ' + vendor,
    tool,
    unexpectedModel: current.unexpectedModel,
    model: current.actual ?? (model ? '~' + model : '?'),
    effort: current.actualEffort ?? (effort ? '~' + effort : '?'),
    tokens: counts.length ? total.toLocaleString('en-US') + (partial ? ' (partial)' : '') : '?',
    reportedTokens: counts.length ? total : null,
    tokensByVendor,
    partial,
    session: current.session ?? null,
    evidence: current.evidence,
    note: current.note,
    userStopped: 'userStopped' in t ? t.userStopped : undefined,
    budgetExhausted: exhausted,
    failure: current.failure,
    resumable:
      !exhausted &&
      recovery(current).canResume &&
      ((leader?.preflight === current.id && !!current.id) ||
        ['failed', 'timed_out', 'interrupted', 'no_output'].includes(current.state ?? '')),
    interactive: attached(t) || undefined,
    attempt: current.id,
    dispatchId: worker?.dispatch?.id,
    attempts: t.attempts.length,
    worktree: worker?.worktree,
    paths: worker?.paths,
    after: worker?.after,
    commit: 'commit' in t ? t.commit : undefined,
    error: stale
      ? 'Process exited. Run fleet recover ' + t.id + (worker?.checking ? '' : ' or fleet stop ' + t.id)
      : (worker?.dispatchError ?? (worker && verification(worker)?.error) ?? current.error),
  }
}
// Derive progress from persisted facts. Never schedule a model call here.
export function progress(s: Run, head = s.ref ? commit(s.root, s.ref) : s.base) {
  const stopped = [],
    exhausted = [],
    login = [],
    ready = [],
    running = [],
    blocked = [],
    inspect = [],
    integrate = [],
    input = []
  for (const t of s.tasks) {
    if (budgetExhausted(t)) exhausted.push(t.id)
    if (t.userStopped) stopped.push(t.id)
    else if (t.gate || t.rejected || (t.state !== 'done' && originalHost(s, t.agent))) input.push(t.id)
    else if (
      !['pending', 'claimed', 'dispatch_failed', 'dispatching'].includes(t.state) &&
      t.attempts.at(-1)?.failure === 'login_required'
    )
      login.push(t.id)
    else if (t.state === 'done') {
      if (!integrated(s, t, head)) integrate.push(t.id)
    } else if (t.checking || ['running', 'dispatching', 'native'].includes(t.state)) running.push(t.id)
    else if (t.state === 'pending' && (needsDesign(s) || slots(s) <= 0 || blockers(s, t, head).length))
      blocked.push(t.id)
    else if (['claimed', 'pending'].includes(t.state)) ready.push(t.id)
    else if (!budgetExhausted(t)) inspect.push(t.id)
  }
  const audit = s.audits.at(-1)
  const unacked = (s.mail ?? []).filter((m) => m.required && !m.ack).length
  if (needsDesign(s) && audit?.state !== 'running' && designExhausted(s)) exhausted.push('review')
  if (s.leader?.userStopped) stopped.push('leader')
  if (s.leader?.gate) input.push('leader')
  if (s.leader?.attempts.at(-1)?.failure === 'login_required') login.push('leader')
  if (audit?.state === 'fail' && audit.reviewAttempt?.failure === 'login_required') login.push('review')
  const pr = s.pr
  const delivery =
    pr?.state === 'MERGED'
      ? 'merged'
      : pr?.state === 'CLOSED'
        ? 'pr_closed'
        : s.follow
          ? 'pr_' + s.follow.phase
          : pr?.review === 'CHANGES_REQUESTED'
            ? 'changes_requested'
            : pr?.ci === 'failed'
              ? 'ci_failed'
              : pr?.ci === 'pending'
                ? 'ci_pending'
                : pr?.draft
                  ? 'draft'
                  : pr?.review === 'APPROVED'
                    ? 'approved'
                    : 'awaiting_review'
  const independentWork = ready.length || running.length || inspect.length || integrate.length
  const nextAction = stopped.length
    ? 'user_stopped'
    : exhausted.includes('review') || (exhausted.length && !independentWork)
      ? 'budget_exhausted'
      : login.length
        ? 'login_required'
        : s.base === ''
          ? input.length
            ? 'input_required'
            : (s.leader?.state ?? 'idle')
          : !s.ref
            ? 'planning_required'
            : needsDesign(s)
              ? audit?.state === 'running'
                ? 'reviewing_design'
                : 'design_review_required'
              : ready.length
                ? 'dispatch_required'
                : s.tasks.some((t) => t.state === 'verification_failed' && !t.checking)
                  ? 'repair_required'
                  : inspect.length
                    ? 'inspect_required'
                    : integrate.length
                      ? 'integration_required'
                      : input.length
                        ? 'input_required'
                        : running.length
                          ? 'running'
                          : unacked
                            ? 'ack_required'
                            : blocked.length
                              ? 'blocked'
                              : audit?.state === 'running'
                                ? stalledAudit(s)
                                  ? 'inspect_required'
                                  : 'reviewing'
                                : audit?.commit !== head
                                  ? 'review_required'
                                  : audit.state === 'fail'
                                    ? 'repair_required'
                                    : audit.state !== 'pass'
                                      ? 'review_required'
                                      : audit.protected && s.owner?.commit !== head
                                        ? 'approval_required'
                                        : pr?.head === head
                                          ? delivery
                                          : s.gated === audit.id
                                            ? 'ready'
                                            : 'gate_required'
  return {
    nextAction,
    stopped,
    exhausted,
    login,
    ready,
    running,
    blocked,
    input,
    inspect,
    integrate,
    unacked,
    detected: s.detected,
    vendors: s.vendors,
    cross: s.cross,
    singleVendorReason: s.singleVendorReason,
  }
}

export function publicationHint(s: Run, head: string) {
  const audit = s.audits.at(-1)
  if (
    !s.leader ||
    !audit ||
    audit.commit !== head ||
    audit.state !== 'pass' ||
    s.gated !== audit.id ||
    s.pr?.head === head ||
    (s.pr && s.pr.state !== 'OPEN') ||
    (s.publication?.audit === audit.id && s.publication.head === head)
  )
    return
  // With --publish at startup the leader opens the PR itself.
  if (s.autoPublish) return
  return 'PR ready · fleet pr allow if publishing'
}

/** A pending decision as one line: what was asked and what can be answered. */
const asked = (q: Message) => q.body + (q.options?.length ? ' [' + q.options.join(' / ') + ']' : '')

/** Why a row needs a person, if it does. Status, the dashboard and scripts all read this one answer. */
function attention(
  s: Run,
  summary: ReturnType<typeof progress>,
  hint: string | undefined,
  t: Fields,
): string | undefined {
  if (t.gate) return t.question
  if (t.stale) return 'Process exited · fleet recover ' + t.task
  if (summary.login.includes(t.task)) return 'Sign in locally · /login ' + t.tool
  if (t.originalHost) return 'Confirm native host change'
  if (t.task === 'leader' && t.state === 'blocked' && t.budgetExhausted)
    return 'Paused after ' + t.limit + ' turns without progress · send a message to continue'
  if (summary.exhausted.includes(t.task)) return 'Attempt limit reached · inspect before authorizing more work'
  // A blocked leader moves nothing until a person resumes or hands it off. One they stopped themselves is no news to them.
  if (t.task === 'leader' && (t.phase ?? t.state) === 'blocked' && !t.userStopped) {
    const action = t.failure === 'quota_exhausted' ? 'fleet handoff leader' : 'fleet resume leader'
    return (t.error || 'Leader blocked') + ' · ' + action
  }
  if (s.pr && t.task === 'leader' && summary.nextAction === 'pr_exhausted')
    return 'PR #' + s.pr.number + ' · Review manually · Repair limit reached'
  if (s.pr && t.task === 'leader' && summary.nextAction === 'pr_conflict')
    return 'PR #' + s.pr.number + ' · Merge conflict with ' + s.pr.base + ' · Resolve it manually'
  if (t.task === 'leader' && summary.nextAction === 'ready') return hint
  if (t.task === 'review' && summary.nextAction === 'approval_required') return 'Owner approval required'
}

function current(dir: string, s: Run) {
  // A controller records its result and then exits. A snapshot taken just before can look stale, so read once more.
  return [s.leader, ...s.tasks].some((t) => t && stalled(t)) ? read(dir) : s
}

export function view(dir: string, selected?: string, s = read(dir)) {
  s = current(dir, s)
  const head = s.ref ? commit(s.root, s.ref) : s.base
  const hint = publicationHint(s, head)
  return project(s, head, hint && hasGithubOrigin(s.root) ? hint : undefined, selected)
}

export async function pollView(
  dir: string,
  load = async (dir: string) => read(dir),
  gitPath?: string,
  selected?: string,
) {
  const initial = await load(dir)
  const head = initial.ref ? await pollCommit(initial.root, initial.ref, gitPath) : initial.base
  const state = [initial.leader, ...initial.tasks].some((t) => t && stalled(t)) ? await load(dir) : initial
  const hint = publicationHint(state, head)
  return {
    state,
    next: project(state, head, hint && (await pollGithubOrigin(state.root, gitPath)) ? hint : undefined, selected),
  }
}

function project(s: Run, head: string, hint: string | undefined, selected?: string) {
  const summary = progress(s, head)
  const rows = s.tasks.map((t) => {
    const item = row(t)
    if (t.state !== 'done') item.originalHost = originalHost(s, t.agent)
    if (t.state === 'pending') {
      item.blocked = needsDesign(s) ? ['design review'] : blockers(s, t, head)
      item.state = summary.blocked.includes(t.id) ? 'blocked' : 'ready'
      if (item.state === 'blocked' && !item.blocked.length) item.error = 'Concurrency limit reached'
    }
    if (item.originalHost) item.state = 'host_change_required'
    if (t.rejected) Object.assign(item, { state: 'rejected', resumable: false })
    if (t.gate) {
      const q = s.mail.find((m) => m.id === t.gate)!
      // Nobody is left to receive a permission answer once the process has exited.
      if (!(item.stale && q.permission))
        Object.assign(item, { gate: t.gate, question: asked(q), phase: t.state, state: 'input_required' })
    }
    return item
  })
  const audit = s.audits.at(-1)
  const status = audit?.plan
    ? 'design_' + audit.state
    : audit
      ? audit.commit === head
        ? audit.state
        : 'stale'
      : 'reserved'
  if (s.leader) {
    const item: Fields = {
      ...row(s.leader),
      transferId: s.leader.attempts.findLast((r: Attempt) => r.handoff)?.id,
      error: s.leader.error,
    }
    const q = s.leader.gate && s.mail.find((m) => m.id === s.leader?.gate)
    if (q && !(item.stale && q.permission))
      Object.assign(item, { gate: q.id, question: asked(q), phase: item.state, state: 'input_required' })
    rows.unshift(item)
  }
  if (s.reviewer) {
    const item = row({
      id: 'review',
      goal: 'Independent review',
      state: status,
      agent: s.reviewer,
      attempts: s.audits.flatMap((a) => (a.reviewAttempt ? [a.reviewAttempt] : [])),
      commit: audit?.commit,
    })
    if (stalledAudit(s))
      Object.assign(item, { state: 'stale', stale: true, error: 'Process exited. Run fleet recover review' })
    rows.push(item)
  }
  for (const item of rows) {
    const reason = attention(s, summary, hint, item)
    if (reason) item.attention = reason
  }
  const tasks = rows.filter((r) => !selected || selected === r.task)
  need(tasks.length, 'Unknown task')
  const pr = s.pr && { ...s.pr, stale: s.pr.head !== head, follow: s.follow }
  return {
    run: s.name,
    title: s.title,
    project: s.project && {
      root: s.root,
      branch: s.project.branch,
      members: s.project.members.map((m) => m.name),
    },
    head,
    pr,
    progress: summary,
    slots: slots(s),
    audit: status,
    tasks,
  }
}

function tokenCounts(attempts: Partial<Attempt>[]) {
  return attempts.map((r) => r.tokens).filter((n): n is number => Number.isSafeInteger(n))
}

// A local overview uses persisted evidence only. Do not tail every live log or query GitHub.
export function summaries({ list, runDir }: Pick<ReturnType<typeof location>, 'list' | 'runDir'>) {
  return list
    .map((name) => {
      let s = optionalRun(runDir(name), { pending: true })
      const gone = (x: typeof s) => !!x?.leader && stalled(x.leader)
      if (gone(s)) s = optionalRun(runDir(name), { pending: true })
      if (!s)
        return {
          run: name,
          state: 'unavailable',
          updated: '',
          tokens: null,
          partial: true,
          done: 0,
          tasks: 0,
          objective: 'Unreadable run',
          pr: undefined,
        }
      const runs = [
        ...(s.leader?.attempts ?? []),
        ...s.tasks.flatMap((t) => t.attempts),
        ...s.audits.flatMap((a) => (a.reviewAttempt ? [a.reviewAttempt] : [])),
      ]
      const counts = tokenCounts(runs)
      let state: string = s.leader?.state ?? 'unavailable'
      if (gone(s)) state = 'stale'
      if (!['running', 'blocked', 'queued'].includes(state)) {
        try {
          state = progress(s).nextAction
        } catch {
          state = 'unavailable'
        }
      }
      return {
        run: name,
        title: s.title,
        objective: s.leader?.goal ?? s.tasks[0]?.goal,
        state,
        done: s.tasks.filter((t) => t.state === 'done').length,
        tasks: s.tasks.length,
        tokens: counts.length ? counts.reduce((a, b) => a + b, 0) : null,
        partial: counts.length < runs.length || runs.some((r) => r.state === 'running'),
        pr: s.pr?.number,
        updated: s.updated,
      }
    })
    .sort((a, b) => b.updated.localeCompare(a.updated))
}
