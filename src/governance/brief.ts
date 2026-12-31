import { byPriority } from '../store/db/messages/message-priority-order.ts'
import { needsDesign } from '../store/rules.ts'
import { originalHost } from '../agents/agents.ts'
import { cli, references } from '../paths.ts'
import type { Task, Run } from '../types.ts'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { planRef, commit, need } from './git.ts'

export function guidance(s: Run, t: Task) {
  const decisions = (s.mail ?? [])
    .filter((m) => m.to === t.id && m.kind === 'decision_resolved' && !m.permission)
    .map((m) => ({ question: m.question, answer: m.body }))
  const from = t.transfer?.from,
    prior = t.transfer && t.attempts.find((r) => r.id === from)
  const previous = prior && { vendor: prior.agent?.vendor, failure: prior.failure, changed: prior.changed }
  // The developer prepares its checkout and tests its own work with the commands delivery will run on the final commit.
  const commands = { setup: s.setup && Object.keys(s.setup).length ? s.setup : undefined, checks: s.checks }
  return {
    type: t.type,
    design: s.design,
    ...commands,
    suggestedSkills: t.skills?.length ? t.skills : undefined,
    previous,
    findings: t.findings,
    decisions: decisions.length ? decisions : undefined,
  }
}

// Resolve relative to the installed CLI, never the candidate worktree.
export function instructions(role: string) {
  const source = readFileSync(new URL('roles.md', references), 'utf8')
  const sections = source.split(/^## /m).slice(1)
  function section(name: string) {
    const matches = sections.filter((s) => s.split(/\r?\n/, 1)[0] === name)
    const body = matches[0]?.slice(name.length).trim()
    need(matches.length === 1 && body, 'Missing or duplicate Skill section: ' + name)
    return body
  }
  return ['Fleet role: ' + role, section('Shared'), section(role)].join('\n')
}

/** How an agent reaches this very CLI. A bare fleet on its PATH may be missing or another version. */
export const cliPrefix = (s: Run) =>
  'Use this CLI argv prefix (no shell interpolation): ' +
  JSON.stringify([process.execPath, cli, '-f', s.name, ...(s.project ? ['--repo', s.project.parent] : [])])

export function designInput(s: Run) {
  return {
    objective: s.leader?.goal,
    design: s.design,
    base: s.base,
    checks: s.checks,
    tasks: s.tasks.map(({ id, type, goal, paths, after, contracts, agent }) => ({
      id,
      type,
      goal,
      paths,
      after,
      contracts,
      agent,
    })),
  }
}

export function reviewGoals(s: Run) {
  const prior = s.tasks.findLast((t) => t.findings?.length)
  return { goals: s.tasks.map((t) => t.goal), priorFindings: prior?.findings }
}

export function nativeBrief(s: Run, t?: Task, rules?: string) {
  const review = !t
  const agent = review ? s.reviewer : t.agent
  need(agent?.tool === 'native', 'Require a native assignment')
  need(!originalHost(s, agent), 'Native assignment belongs to the original host. Confirm an explicit handoff first')
  if (t)
    need(
      ['claimed', 'native', 'verification_failed'].includes(t.state) && !t.gate && !t.rejected,
      'Native task unavailable',
    )
  const messages = review
    ? []
    : (s.mail ?? [])
        .filter(
          (m) =>
            m.to === t.id &&
            m.kind === 'message' &&
            (!m.ack || (t.state !== 'claimed' && m.turn === t.attempts.at(-1)?.id)) &&
            (!m.turn || m.required || m.ack),
        )
        .sort(byPriority)
        .map(({ id, body, required, subject, priority, threadId, payload }) => ({
          id,
          body,
          required,
          subject,
          priority,
          threadId,
          payload,
        }))
  const context = review
    ? needsDesign(s)
      ? { phase: 'design', commit: s.base, plan: designInput(s) }
      : { commit: commit(s.root, planRef(s)), base: s.base, ...reviewGoals(s) }
    : {
        task: t.id,
        goal: t.goal,
        paths: t.paths,
        contracts: t.contracts.length ? t.contracts : undefined,
        worktree: t.worktree,
        summary: t.transfer?.summary,
        ...guidance(s, t),
        messages: messages.length ? messages : undefined,
      }
  const body = (rules ?? instructions(review ? 'Reviewer' : 'Worker')) + '\nAssignment data: ' + JSON.stringify(context)
  const id = createHash('sha256')
    .update(JSON.stringify([s.root, s.name, agent.vendor, body]))
    .digest('hex')
    .slice(0, 20)
  const reply = review
    ? 'Return JSON with brief, session, commit, verdict (pass or fail), coverage and findings array. Set brief to '
    : (messages.length ? 'Report processed message IDs. ' : '') +
      (t?.type === 'verify' ? 'No edits. ' : '') +
      'Acknowledge brief '
  return { id, prompt: body + '\n' + reply + id }
}
