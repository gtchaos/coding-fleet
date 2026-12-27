import { loadRun } from '../../../../store/db/runs/run-store.ts'
import type { selectRuns } from '../../../../store/store.ts'
import { progressSteps } from '../../../../orchestration/logs.ts'
import type { Run, Fleet } from '../../../../types.ts'
import { clean, prose } from '../../../../tui/format.ts'

function gates(state: Fleet) {
  return [state.leader, ...state.tasks].flatMap((owner) => (owner?.gate ? [owner.gate as string] : []))
}

// Never send a command, its arguments, raw output or a native session identifier.
function participant(name: string, tool: string, state: string, run?: Run) {
  const steps = run?.log ? progressSteps(run).filter((step) => step.tool) : []
  return { name, tool, state, actions: steps.length, recent: steps.slice(-6).map((step) => step.result ?? 'started') }
}

function detail(state: Fleet) {
  const { leader, tasks, mail } = state
  const audit = state.audits.at(-1)
  return {
    participants: [
      ...(leader ? [participant('leader', leader.agent.tool, leader.state, leader.runs.at(-1))] : []),
      ...tasks.map((t) => participant(t.id, t.agent.tool, t.state, t.runs.at(-1))),
      ...(audit ? [participant('review', state.reviewer?.tool ?? 'native', audit.state, audit.run)] : []),
    ],
    decisions: gates(state).map((id) => {
      const q = mail.find((m) => m.id === id && m.kind === 'decision_gate')
      return q && !q.permission && !q.approval ? clean(q.body).slice(0, 500) : 'Review on host'
    }),
    messages: mail
      .filter(
        (m) =>
          m.kind === 'worker_done' ||
          (['message', 'objective'].includes(m.kind) && (m.from === 'user' || m.to === 'user')),
      )
      .slice(-40)
      .map((m) => ({
        from: m.from,
        to: m.to,
        at: m.at,
        body:
          m.kind === 'worker_done'
            ? 'Worker ' + (m.outcome === 'succeeded' ? 'succeeded' : 'failed')
            : prose(m.body).slice(0, 2000),
      })),
  }
}

// Project at the Runtime boundary. Reading a phone snapshot must not register
// dashboard presence, mark mail read or start a native session.
export async function observe(ws: ReturnType<typeof selectRuns>, selected: string | undefined, signal: AbortSignal) {
  const runs = []
  let current
  let unavailable = 0
  for (const name of ws.list) {
    await new Promise<void>((resolve) => setImmediate(resolve))
    signal.throwIfAborted()
    try {
      const dir = ws.runDir(name)
      const { id, state: s } = loadRun(dir, 'none')
      runs.push({
        id,
        title: clean(s.title || s.leader?.goal || s.tasks[0]?.goal || name).slice(0, 180),
        updated: s.updated,
        state:
          s.tasks.some((t) => t.state === 'running') || s.audits.at(-1)?.state === 'running'
            ? 'running'
            : (s.leader?.state ?? (s.tasks.every((t) => t.state === 'done') ? 'done' : 'idle')),
        needs: gates(s).length,
        agents: s.tasks.length + Number(!!s.leader),
      })
      if (selected === id) {
        const next = loadRun(dir, { limit: 120 })
        if (next.id === selected) current = { id, ...detail(next.state) }
      }
    } catch {
      unavailable++
    }
  }
  return { runs: runs.sort((a, b) => b.updated.localeCompare(a.updated)), current, unavailable }
}
