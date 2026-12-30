import type { Run, Route, Attempt } from '../types.ts'
import { planRef, commit } from '../governance/git.ts'
import { progress } from './view.ts'

// What a commit's delivery rests on, read from what audit, gate and publication saved. It decides nothing:
// `fleet gate` stays the judge, and `progress` stays the one answer to what happens next. This puts the two
// beside the evidence, for a person deciding whether to merge.

/** What still stands between the commit and publication, by next action. Any other action that is not an
 *  outcome below is unfinished work, named as it is. */
const blockers: Record<string, string> = {
  review_required: 'Needs an audit of this commit',
  reviewing: 'Audit in progress',
  repair_required: 'Audit failed · repair, then audit again',
  approval_required: 'Protected paths changed · needs owner approval',
  gate_required: 'Audit passed · run fleet gate',
}
/** Where a commit that passed the gate has got to. */
const outcomes: Record<string, string> = {
  ready: 'Ready · gate passed for this commit',
  draft: 'Published as a draft PR',
  awaiting_review: 'Published · awaiting review',
  approved: 'Published · approved',
  changes_requested: 'Published · changes requested',
  ci_pending: 'Published · CI running',
  ci_failed: 'Published · CI failed',
  merged: 'Merged',
  pr_closed: 'PR closed without merging',
}
/** A PR that Fleet follows after publication reports its own phases. */
const following = (next: string) => (next.startsWith('pr_') ? 'Published · follow-up ' + next.slice(3) : undefined)

const short = (sha?: string) => sha?.slice(0, 8) ?? '?'
const who = (agent?: Route, attempt?: Attempt) =>
  agent && { tool: agent.tool, vendor: agent.vendor, model: attempt?.actual ?? agent.model }

export function deliveryReport(s: Run, head: string = commit(s.root, planRef(s))) {
  // A design review covers a plan. Only an audit of commits is evidence for one.
  const audit = s.audits.findLast((a) => !a.plan)
  const current = audit?.commit === head
  const next = progress(s, head).nextAction
  const outcome = outcomes[next] ?? following(next)
  const blocker = outcome
    ? undefined
    : audit && !current && next === 'review_required'
      ? 'Evidence is stale · checked ' + short(audit.commit) + ', the branch is at ' + short(head)
      : (blockers[next] ?? 'Not ready · ' + next.replaceAll('_', ' '))
  const grant = s.publication
  return {
    run: s.name,
    branch: String(s.ref).replace('refs/heads/', ''),
    base: s.base,
    commit: head,
    status: outcome ?? blocker!,
    /** Unset once nothing stands between the commit and publication. */
    blocker,
    evidence: !audit ? 'none' : current ? 'current' : 'stale',
    audited: audit?.commit,
    checks: (audit?.checks ?? []).map((c) => ({ name: c.name as string, state: c.state as string, code: c.code })),
    review: audit?.review && {
      verdict: audit.review.verdict as string,
      findings: audit.review.findings as string[],
      coverage: audit.review.coverage as string,
      simplicity: (audit.review.simplicity ?? {}) as Record<string, string>,
      reviewer: who(audit.reviewAttempt?.agent, audit.reviewAttempt),
    },
    error: audit?.error,
    developers: s.tasks
      .filter((t) => t.state === 'done' && t.commit)
      .map((t) => ({ task: t.id, ...who(t.agent, t.attempts.at(-1)), commit: t.commit as string })),
    /** Why one vendor wrote and reviewed the change, when that is what happened. */
    singleVendorReason: s.cross ? undefined : (s.singleVendorReason as string | undefined),
    approval: audit?.protected ? (s.owner?.commit === head ? 'approved' : 'required') : undefined,
    gate: !!audit && current && s.gated === audit.id,
    publication: s.pr
      ? 'PR #' + s.pr.number + ' · ' + s.pr.url
      : s.autoPublish
        ? 'Automatic · --publish ' + s.autoPublish
        : grant && audit && grant.audit === audit.id && grant.head === head
          ? 'Authorized once' + (grant.draft ? ' as a draft' : '')
          : // Only a managed leader needs a grant. Without one the user publishes directly.
            s.leader
            ? 'Not authorized · fleet pr allow'
            : 'Not published · fleet pr create',
  }
}
export type DeliveryReport = ReturnType<typeof deliveryReport>

const name = (a?: { tool?: string; vendor?: string; model?: string }) =>
  a ? [a.tool, a.model, a.vendor && '(' + a.vendor + ')'].filter(Boolean).join(' ') : 'unknown'
const independence = (r: DeliveryReport) =>
  r.singleVendorReason
    ? 'One vendor · ' + r.singleVendorReason
    : r.review?.reviewer && r.developers.length && r.developers.every((d) => d.vendor !== r.review!.reviewer!.vendor)
      ? 'Reviewer is from another vendor than the developers'
      : undefined
/** Evidence that is not for the branch's commit says which commit it is for, wherever it is shown. */
const basis = (r: DeliveryReport) => short(r.audited) + (r.evidence === 'stale' ? ' (different HEAD)' : '')

/** The report as plain lines, for a terminal. */
export function reportLines(r: DeliveryReport): string[] {
  const lines = ['Commit · ' + short(r.commit) + ' on ' + r.branch, 'Status · ' + r.status]
  if (r.evidence !== 'none') {
    lines.push('Checks · ' + basis(r))
    for (const c of r.checks) lines.push('  ' + c.name + '  ' + c.state + '  exit ' + (c.code ?? '?'))
  }
  if (r.review) {
    lines.push('Review · ' + r.review.verdict + ' · ' + name(r.review.reviewer))
    for (const finding of r.review.findings) lines.push('Finding · ' + finding)
    lines.push('Coverage · ' + r.review.coverage)
    for (const [key, value] of Object.entries(r.review.simplicity)) lines.push(key + ' · ' + value)
  }
  if (r.error) lines.push('Error · ' + r.error)
  for (const d of r.developers) lines.push('Developer · ' + d.task + ' · ' + name(d) + ' · ' + short(d.commit))
  const apart = independence(r)
  if (apart) lines.push('Independence · ' + apart)
  if (r.approval) lines.push('Owner approval · ' + r.approval)
  lines.push('Publication · ' + r.publication)
  return lines
}

const cell = (text: string) => text.replace(/[\r\n]+/g, ' ').replaceAll('|', '\\|')
/** The report as Markdown, for a pull request. */
export function reportMarkdown(r: DeliveryReport): string {
  const rows: [string, string][] = [
    ['Commit', '`' + r.commit + '` on `' + r.branch + '`'],
    ['Status', r.status],
  ]
  if (r.evidence !== 'none')
    rows.push([
      'Checks' + (r.evidence === 'stale' ? ' on `' + short(r.audited) + '`' : ''),
      r.checks.map((c) => c.name + ' ' + c.state).join(', ') || 'none configured',
    ])
  if (r.review) {
    rows.push(['Review', r.review.verdict + ' by ' + name(r.review.reviewer)])
    rows.push(['Findings', r.review.findings.join('; ') || 'none'])
    rows.push(['Coverage', r.review.coverage])
  }
  if (r.developers.length)
    rows.push([
      'Developers',
      r.developers.map((d) => d.task + ': ' + name(d) + ' `' + short(d.commit) + '`').join(', '),
    ])
  const apart = independence(r)
  if (apart) rows.push(['Independence', apart])
  if (r.approval) rows.push(['Owner approval', r.approval])
  rows.push(['Publication', r.publication])
  return [
    '## Delivery report',
    '',
    '| | |',
    '| --- | --- |',
    ...rows.map(([label, value]) => '| ' + label + ' | ' + cell(value) + ' |'),
    '',
    'Recorded by Coding Fleet for this commit. A later commit makes it stale.',
  ].join('\n')
}
