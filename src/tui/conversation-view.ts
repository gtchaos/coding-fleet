import { views } from './runtime.ts'
import type { LiveStreamState } from '../runtime/rpc/client.ts'
import type { Fields, Run, Route } from '../types.ts'
import { version } from '../paths.ts'
import type { Block, Conversation } from './chat.ts'
import { clean, fit, hung } from './format.ts'
import { outcome, recap, lasted, transcript } from './thread.ts'

interface ThreadState {
  snapshot: Run
  row: Fields
  head: string
}

export function welcome(
  agent: Route | undefined,
  publish: string | undefined,
  access: string,
  installed: number,
  preview = false,
): Block[] {
  const intro = agent
    ? 'Ask a question or describe a task.'
    : installed
      ? 'Check installed agents with /doctor. Use /login to sign in and /agents to choose an agent.'
      : 'No coding agent found. Install a supported CLI and sign in, then restart Fleet. See /doctor.'
  return [
    {
      id: 'welcome',
      head: 'Coding Fleet v' + version(),
      body: [
        intro,
        preview && 'Workspace upgrade preview · /doctor',
        access !== 'ok' && access + ' · /doctor',
        publish && 'PR publication enabled · ' + publish,
      ]
        .filter(Boolean)
        .join('\n'),
    },
  ]
}

export function historyBlocks(
  { snapshot, row, head }: ThreadState,
  expanded: ReadonlySet<string>,
  absent?: Block,
): Block[] {
  if (row.task === 'review')
    return [{ id: 'review', head: '', body: outcome(snapshot, row.task, head).join('\n') || 'No review yet.' }]
  // A finished turn leaves what it did in the thread. The turn under way shows its steps as they happen.
  const runs = (row.task === 'leader' ? snapshot.leader : snapshot.tasks.find((t) => t.id === row.task))?.attempts ?? []
  const mail = transcript(snapshot.mail ?? [], row.task, runs, (attempt) => {
    if (attempt.state === 'running' && attempt === runs.at(-1)) return ''
    const work = views.rowDetail(row)?.history.get(attempt.id) ?? { calls: [] }
    return { body: recap(work, expanded.has(attempt.id)), foldable: work.calls.length > 1 }
  })
  // The host can be connecting before it claims the first message. Only a
  // previous turn in flight should push queued input below the live reply.
  if (row.task === 'leader' && runs.at(-1)?.state !== 'running') {
    for (const block of mail)
      if (block.late) {
        block.late = false
        if (['queued', 'idle'].includes(row.state)) block.head = ''
      }
  }
  // A worker's thread opens with what it was asked to do, so it is never an empty screen.
  if (row.task !== 'leader' && row.goal)
    mail.unshift({
      id: 'goal',
      head: 'Task',
      body: clean(row.goal) + (row.paths?.length ? '\nPaths · ' + row.paths.join(', ') : ''),
    })
  if (row.task !== 'leader' && ['passed', 'done', 'failed', 'verification_failed'].includes(row.state)) {
    // The worker's completion message already contains its report.
    const result = outcome(snapshot, row.task, head, true)
      .filter((line) => !line.startsWith('Agent report · '))
      .slice(0, 3)
    if (!result.length && row.error) result.push(clean(row.error))
    if (result.length)
      mail.push({
        id: 'result',
        head: 'Result · ' + row.state,
        error: ['failed', 'verification_failed'].includes(row.state),
        body: result.join('\n'),
      })
  }
  // The thread itself says why the leader stopped, unless the person stopped it.
  if (row.task === 'leader' && (row.phase ?? row.state) === 'blocked' && row.error && !row.userStopped)
    mail.push({ id: 'stopped', head: '', error: true, body: 'Leader stopped · ' + clean(row.error) })
  if (absent && row.task === 'leader') mail.push(absent)
  return mail.length ? mail : [{ id: 'empty', head: '', body: 'No messages yet.' }]
}

interface Progress {
  snapshot: Run
  row: Fields
  tasks: Fields[]
  columns: number
  live?: LiveStreamState
  tips: boolean
  interruptible: boolean
}

/** Update the transient progress area without rebuilding completed turns. */
export function updateLive(talk: Conversation, { snapshot, row, tasks, columns, live, tips, interruptible }: Progress) {
  const worker = row.task === 'leader' ? undefined : snapshot.tasks.find((t) => t.id === row.task)
  const owner = row.task === 'leader' ? snapshot.leader : worker
  const attempt = owner?.attempts.at(-1)
  let tokenStats = attempt?.state === 'running' ? undefined : views.rowDetail(row)?.current?.stats
  // A warm leader can still be idle between accepting a message and claiming it.
  const pendingTurn =
    row.task === 'leader' &&
    row.state === 'idle' &&
    snapshot.mail?.findLast((m) => m.from === 'user' && m.to === 'leader')?.status === 'queued'
  if (!row.userStopped && (live?.streaming || pendingTurn || ['running', 'queued', 'checking'].includes(row.state))) {
    const start = live?.streaming
      ? live.startedAt
      : Date.parse(worker?.checking?.startedAt ?? (attempt?.state === 'running' ? (attempt.startedAt ?? '') : ''))
    const seconds = start ? Math.max(0, Math.floor((Date.now() - start) / 1000)) : 0
    const current = row.state === 'running' && attempt ? views.rowDetail(row)?.current : undefined
    if (current) tokenStats = current.stats
    const lines = live?.streaming ? views.rowDetail(row)?.tools : current?.lines
    const tools = lines?.length ? lines : live?.streaming ? live.tools : []
    const activeId = live?.turnId ?? attempt?.id
    const expanded = !!activeId && talk.expanded.has(activeId)
    const phase = live?.streaming ? live.phase : pendingTurn ? 'queued' : row.state
    const action =
      phase && !['running', 'thinking'].includes(phase) ? phase[0].toUpperCase() + phase.slice(1) : 'Working'
    // In the leader's thread the line also counts the workers at it, since their own threads are elsewhere.
    const others = row.task === 'leader' ? tasks.filter((t) => t.type && t.state === 'running').length : 0
    const pending = talk.queued
    let shortcut: [string, string] | undefined
    if (tips && !live?.text && phase !== 'queued') {
      if (tools.length > 1) shortcut = ['Ctrl+O', expanded ? 'collapse tool details' : 'expand tool details']
      else if (seconds >= 8 && interruptible && !talk.shell.running)
        shortcut =
          talk.shell.history.length || talk.editor.getText()
            ? ['Ctrl+R', 'search previous prompts']
            : row.task === 'leader' &&
                !snapshot.title &&
                owner &&
                owner.attempts.length > 0 &&
                owner.attempts.length % 2 === 0
              ? ['/rename <name>', 'find this thread later']
              : ['!', 'run a local command, e.g. !ls']
    }
    const notes = [
      seconds >= 1 ? lasted(seconds * 1000) : '',
      pending ? pending + ' queued' : '',
      others ? others + (others > 1 ? ' workers' : ' worker') + ' active' : '',
      tools.length > 1 && !shortcut ? 'Ctrl+O ' + (expanded ? 'collapse' : '+' + (tools.length - 1)) : '',
    ].filter(Boolean)
    // A step folded to one line leaves room for the margin and for the branch it hangs on.
    const width = Math.max(1, columns - 10)
    const steps = expanded ? tools : tools.slice(-1).map((line) => fit(line, width).trimEnd())
    const details = expanded ? hung(steps) : steps.map((line) => '▸ ' + line)
    talk.setLive(action, notes, { steps: details, text: live?.text, progress: live?.progress, shortcut })
  } else talk.setLive()
  return tokenStats
}
