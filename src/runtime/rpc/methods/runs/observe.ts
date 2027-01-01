import { workspaceName } from '../../../../store/db/workspaces/access.ts'
import { pollCommit } from '../../../../governance/git.ts'
import { availableRunTools } from './agents.ts'
import { remoteTargets } from '../../../orchestration/remote.ts'
import { loadRun, runId } from '../../../../store/db/runs/run-store.ts'
import type { selectRuns } from '../../../../store/store.ts'
import { progressSteps, replyPreview } from '../../../orchestration/logs.ts'
import type { Attempt, Run, Message } from '../../../../types.ts'
import { clean, prose } from '../../../../tui/format.ts'

function gates(state: Run) {
  return [state.leader, ...state.tasks].flatMap((owner) => (owner?.gate ? [owner.gate as string] : []))
}

// Never send a command, its arguments, raw output or a native session identifier.
function participant(name: string, tool: string, state: string, attempt?: Attempt) {
  const steps = attempt?.log ? progressSteps(attempt).filter((step) => step.tool) : []
  return { name, tool, state, actions: steps.length, recent: steps.slice(-6).map((step) => step.result ?? 'started') }
}

function queued(mail: Run['mail']) {
  return mail
    .slice(-pageSize)
    .filter((m) => m.from === 'user' && m.status === 'queued')
    .map((m) => m.id)
}

function detail(state: Run, dir: string, id: string, allowTools: boolean) {
  const { leader, tasks, mail } = state
  const turn: Attempt | undefined = leader?.attempts.at(-1)
  const preview = turn && replyPreview(turn)
  const active =
    leader?.state === 'running' || mail.some((m) => m.from === 'user' && m.to === 'leader' && m.status === 'queued')
  const audit = state.audits.at(-1)
  // Pending decisions can predate the bounded chat window.
  const missing = gates(state).filter((id) => !mail.some((m) => m.id === id))
  const older = missing.length ? loadRun(dir, { ids: missing }) : undefined
  const questions = [...mail, ...(older?.id === id ? older.state.mail : [])].filter((m) => m.kind === 'decision_gate')
  return {
    active,
    queued: queued(mail),
    preview: preview && turn ? { id: turn.id, at: turn.startedAt, body: prose(preview) } : undefined,
    participants: [
      ...(leader
        ? [
            {
              ...participant('leader', leader.agent.tool, leader.state, leader.attempts.at(-1)),
              ...remoteTargets('leader', leader),
            },
          ]
        : []),
      ...tasks.map((t) => ({
        ...participant(t.id, t.agent.tool, t.state, t.attempts.at(-1)),
        ...remoteTargets(t.id, t),
      })),
      ...(audit ? [participant('review', state.reviewer?.tool ?? 'native', audit.state, audit.reviewAttempt)] : []),
    ],
    approvals: gates(state).flatMap((id, index) => {
      const q = questions.find((m) => m.id === id)
      if (allowTools && q?.permission && !q.approval && q.toolChoices && q.attempt)
        return [
          {
            index,
            kind: 'tool',
            gate: q.id,
            attempt: q.attempt,
            task: q.task,
            body: q.toolChoices.command,
            reason: q.toolChoices.reason,
          },
        ]
      return q?.permission || q?.approval ? [{ index, kind: q.permission ? 'tool' : 'approval' }] : []
    }),
    questions: gates(state).flatMap((id, index) => {
      const q = questions.find((m) => m.id === id)
      return q && !q.permission && !q.approval ? [{ index, id, body: clean(q.body), options: q.options ?? [] }] : []
    }),
    decisions: gates(state).map((id) => {
      const q = questions.find((m) => m.id === id)
      return q && !q.permission && !q.approval ? clean(q.body).slice(0, 500) : 'Review on host'
    }),
    ...conversationPage(mail),
  }
}

const pageSize = 40
function conversationPage(mail: Message[], full = false) {
  const messages = mail.slice(-pageSize).map((m) => {
    const text =
      m.kind === 'worker_done' ? 'Worker ' + (m.outcome === 'succeeded' ? 'succeeded' : 'failed') : prose(m.body)
    const body = full ? text : text.slice(0, 2000).replace(/[\uD800-\uDBFF]$/, '')
    const attachments =
      m.from === 'user'
        ? [
            ...(m.images ?? []).map((i) => ({ index: i.index, name: 'Image #' + i.index })),
            ...(m.files ?? []).map((f) => ({ index: f.index, name: f.name })),
          ]
            .sort((a, b) => a.index - b.index)
            .map((f) => f.name)
        : []
    return {
      id: m.id,
      from: m.from,
      to: m.to,
      at: m.at,
      body,
      truncated: body.length < text.length,
      attachments: attachments.length ? attachments : undefined,
    }
  })
  return { messages, hasMore: mail.length > pageSize }
}

export function chatHistory(
  ws: ReturnType<typeof selectRuns>,
  selected: string,
  mode: 'before' | 'message',
  cursor: string,
) {
  if (!cursor || (mode !== 'message' && mode !== 'before')) return null
  for (const name of ws.list) {
    const dir = ws.runDir(name)
    try {
      if (runId(dir) !== selected) continue
    } catch {
      continue
    }
    const full = mode === 'message'
    const result = loadRun(
      dir,
      full ? { conversation: true, id: cursor } : { conversation: true, before: cursor, limit: pageSize + 1 },
    )
    if (result.id !== selected || !result.state.mail.length) return null
    return conversationPage(result.state.mail, full)
  }
  return null
}

// Project at the Runtime boundary. Reading a phone snapshot must not register
// dashboard presence, mark mail read or start a native session.
export async function observe(
  ws: ReturnType<typeof selectRuns>,
  selected: string | undefined,
  signal: AbortSignal,
  allowTools = false,
  allowCode = false,
  allowProjects = false,
  options: { toolPath?: string; checkHead?: boolean } = {},
) {
  const noHead =
    options.checkHead && ws.repository && (allowCode || allowProjects)
      ? !(await pollCommit(ws.root, 'HEAD').catch(() => undefined))
      : undefined
  const agents = options.toolPath ? availableRunTools({ PATH: options.toolPath }) : undefined
  const runs = []
  const rooms = new Map<string, { id: string; dir: string; tool: string; expected?: string }[]>()
  let current
  let unavailable = 0
  for (const name of ws.list) {
    await new Promise<void>((resolve) => setImmediate(resolve))
    signal.throwIfAborted()
    try {
      const dir = ws.runDir(name)
      const { id, state: s } = loadRun(dir, 'none')
      const waiting = gates(s)
      const protectedGates = waiting.length
        ? loadRun(dir, { ids: waiting }).state.mail.filter(
            (m) => waiting.includes(m.id) && (m.permission || m.approval),
          )
        : []
      const tools = allowTools
        ? protectedGates.filter((q) => q.permission && !q.approval && q.toolChoices && q.attempt).length
        : 0
      const project = allowProjects && !ws.repository && !!s.project
      const team = s.leader && !s.project && s.root === ws.root ? (s.remoteTeam ?? id) : undefined
      if (team && s.leader) {
        const group = rooms.get(team) ?? []
        group.push({ id, dir, tool: s.leader.agent.tool, expected: remoteTargets('leader', s.leader).expected })
        rooms.set(team, group)
      }
      runs.push({
        id,
        team,
        code: (allowCode && (project || (ws.repository && !!s.ref))) || undefined,
        title: clean(s.title || s.leader?.goal || s.tasks[0]?.goal || name).slice(0, 180),
        updated: s.updated,
        state:
          s.tasks.some((t) => t.state === 'running') || s.audits.at(-1)?.state === 'running'
            ? 'running'
            : (s.leader?.state ?? (s.tasks.every((t) => t.state === 'done') ? 'done' : 'idle')),
        tool: s.leader?.agent?.tool,
        finished: s.leader?.attempts.at(-1)?.state === 'passed' || undefined,
        needs: waiting.length,
        tools,
        onHost: protectedGates.length - tools,
        tasks: s.tasks.length,
        done: s.tasks.filter((task) => task.state === 'done').length,
        agents: s.tasks.length + Number(!!s.leader),
      })
      if (selected === id) {
        const next = loadRun(dir, { conversation: true, limit: pageSize + 1 })
        if (next.id === selected) {
          const pr = allowCode && next.state.pr
          current = {
            id,
            project: (allowCode && project) || undefined,
            pr: pr ? { repo: pr.repo, number: pr.number } : undefined,
            ...detail(next.state, dir, id, allowTools),
          }
        }
      }
    } catch {
      unavailable++
    }
  }
  // A team reference is not proof that its owner is visible. An archived
  // or out-of-scope owner cannot group otherwise independent rooms.
  const owners = new Set(runs.filter((run) => run.team === run.id).map((run) => run.id))
  for (const run of runs) if (run.team && !owners.has(run.team)) run.team = undefined
  if (current) {
    const team = runs.find((r) => r.id === selected)?.team
    // Room history is a browser projection only. Never feed it into another agent's mailbox.
    if (team) {
      const peers = []
      for (const member of rooms.get(team) ?? []) {
        if (member.id === selected) continue
        try {
          const next = loadRun(member.dir, { conversation: true, limit: pageSize })
          if (next.id !== member.id) continue
          const messages = conversationPage(
            next.state.mail.filter(
              (m) => (m.from === 'user' && m.to === 'leader') || (m.from === 'leader' && m.to === 'user'),
            ),
          ).messages
          peers.push({
            id: member.id,
            tool: member.tool,
            expected: member.expected,
            queued: queued(next.state.mail),
            messages,
          })
        } catch {
          unavailable++
        }
      }
      Object.assign(current, { peers })
    }
  }
  return {
    workspaceName: workspaceName(ws),
    runs: runs.sort((a, b) => b.updated.localeCompare(a.updated)),
    current,
    unavailable,
    agents,
    noHead,
  }
}
