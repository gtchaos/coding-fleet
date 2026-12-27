/** Terminal client. Host commands and human-readable inspection share the same local state. */
import type { Fields } from '../types.ts'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { stdin, stdout } from 'node:process'
import { json, need, verify } from '../governance/git.ts'
import { nativeBrief } from '../governance/brief.ts'
import { location, read, edit, task } from '../store/store.ts'
import { init } from '../store/plan.ts'
import { requirePlan, requireProject, workspace as inspectWorkspace } from '../store/workspace.ts'
import { view, summaries, filtered } from '../store/view.ts'
import { deliveryReport, reportMarkdown } from '../store/report.ts'
import { leaderWork } from '../store/rules.ts'
import { dispatchedRun } from '../orchestration/dispatch.ts'
import { callHost } from '../runtime/jobs/actions.ts'
import { claim, bind, launch, diff, handoff, finish, cleanup } from '../orchestration/workers.ts'
import { doctor, checks, agentStatus, probeAcp, catalogs, type Diagnosis } from '../agents/doctor.ts'
import { attach, attachMode, attachTarget, newFork } from '../orchestration/attach.ts'
import { discover, vendorList } from '../agents/agents.ts'
import { startWorker } from '../runtime/jobs/client.ts'
import { start, wake } from '../orchestration/leader.ts'
import { followPR, pausePR } from '../orchestration/follow-pr.ts'
import { requestPrHelp } from '../orchestration/pr-notify.ts'
import { delivery } from '../orchestration/delivery.ts'
import { prLink, prSummary, clean, fit, format, roster } from '../tui/format.ts'
import { audit, gate, amend } from '../governance/audit.ts'

import { outcome } from '../tui/thread.ts'
import type { parseCommand } from '../cli/help.ts'
import { recent, follow, progressSteps } from '../orchestration/logs.ts'
import { configure, listen } from '../orchestration/notify.ts'

listen()

function overview(rows: ReturnType<typeof summaries>) {
  return [
    'RUN               STATE                TASKS    TOKENS       PR       TITLE / OBJECTIVE',
    ...rows.map((r) =>
      [
        fit(r.fleet, Math.max(17, r.fleet.length)),
        fit(r.state, 20),
        fit(r.done + '/' + r.tasks, 8),
        fit(r.tokens === null ? '?' : r.tokens + (r.partial ? '+' : ''), 12),
        fit(r.pr ? '#' + r.pr : '—', 8),
        fit(r.title ?? r.objective, 60).trimEnd(),
      ].join(' '),
    ),
  ].join('\n')
}

// Set once a Run is selected, to credit a leader's successful work command to its turn.
let acted: { dir: string; cmd: string; sub?: string; name?: string } | undefined
type Command = ReturnType<typeof parseCommand> & { panel: boolean; filters: ('ready' | 'blocked' | 'running')[] }
async function execute(parsed: Command, tty: boolean) {
  const { a, cmd, name, sub, chatFirst, panel, filters } = parsed
  if (cmd === 'update') {
    need(!process.env.FLEET_ROLE, 'Updates must be initiated by the user')
    execFileSync('sh', ['install.sh', '--update'], {
      cwd: fileURLToPath(new URL('../../', import.meta.url)),
      stdio: 'inherit',
    })
    return
  }
  if (cmd === 'skills') {
    need(!process.env.FLEET_ROLE, 'Only a user can change which agents load the Fleet skill')
    need(sub, 'Use fleet skills link or fleet skills remove')
    execFileSync('sh', ['install.sh', '--skills', sub], {
      cwd: fileURLToPath(new URL('../../', import.meta.url)),
      stdio: 'inherit',
    })
    return
  }
  // The user's own settings. They apply to every repository, so no repository is needed.
  if (cmd === 'notify') return console.log(await configure([sub, name].filter((word): word is string => !!word)))
  const repo = a.repo ?? '.'
  const output = (data: unknown) =>
    console.log(a.json || typeof data === 'object' ? JSON.stringify(data, null, 2) : format(data))
  if (cmd === 'doctor') {
    const d: Diagnosis & { acp?: Fields } = await doctor(repo, a.tool)
    if (a.transport) d.acp = await probeAcp(d, a.tool)
    const installed = d.agents.filter((x) => x.installed)
    if (d.local !== 'ok' || !installed.length || (d.mode === 'git' && d.git !== 'ok')) process.exitCode = 1
    if (a.json) return output(d)
    const env = checks(d)
    if (d.acp) env.push(['ACP v1', a.tool + ' · ' + (d.acp.resume ?? 'no resume')])
    const lines = env.map(
      ([label, detail]) =>
        '  ' +
        (detail === 'ok' ? '✓' : label === 'GitHub' || label === 'Project' ? '·' : '!') +
        ' ' +
        fit(label, Math.max(9, label.length + 1)) +
        clean(detail),
    )
    const agents = installed.map((c) => '  ' + fit(c.tool, 11) + agentStatus(c))
    if (!agents.length) agents.push('  ✗ Install and sign in to a supported coding agent')
    return console.log(
      [
        'Environment',
        ...lines,
        '',
        'Agents (' + installed.length + ')',
        ...agents,
        '',
        'Unknown = no confirmed login status. Quota is not checked.',
        'Supported = a real session recalled an earlier turn. Preview = the real CLI answered the opening',
        'exchange and no model was called. Experimental = stand-in tests only.',
      ].join('\n'),
    )
  }
  if (cmd === 'discover') {
    if (!a.models) return output(discover())
    const rows = await catalogs(repo, a.tool, a.transport)
    if (a.json) return output(rows)
    console.log('AGENT       PROVIDER          MODEL                                   EFFORT  SOURCE')
    for (const r of rows)
      for (const m of r.models.length
        ? r.models
        : [{ provider: r.provider, model: r.source === 'default' ? 'native default' : '?' }]) {
        console.log(fit(r.tool, 11), fit(m.provider, 17), fit(m.model, 39), fit(r.effort ? 'flag' : '—', 7), r.source)
      }
    return console.log('Login and quota unknown. Effort indicates CLI flag support only.')
  }
  if (cmd === 'verify') {
    need(a.base && !!a.head !== !!a.worktree, 'Supply --base and exactly one of --head or --worktree')
    requireProject(inspectWorkspace(repo))
    const data = verify(repo, a.base, a.head, a.protect)
    process.exitCode = data.code
    return output(data)
  }
  if (cmd === 'init') {
    need(name, 'Supply a plan file')
    const plan = json(name)
    need(!a.fleet || a.fleet === plan.name, 'Fleet name mismatch')
    const pinned = init(repo, plan, vendorList(a.vendors), { permissions: a.permissions, autoPublish: a.publish })
    acted = { dir: location(repo, plan.name).dir!, cmd }
    return output(pinned)
  }
  async function runLeader(dir: string, resume?: Fields) {
    const live = !a.json && process.stderr.isTTY
    const color = live && !('NO_COLOR' in process.env) && process.env.TERM !== 'dumb'
    const paint = (s: string, code: number) => (color ? '\x1b[' + code + 'm' + s + '\x1b[0m' : s)
    let timer: NodeJS.Timeout | undefined,
      seenLog = '',
      offset = 0
    if (live) {
      const s = read(dir),
        tool = resume?.agent && resume.agent !== 'auto' ? resume.agent : s.leader?.agent?.tool
      process.stderr.write(
        paint('▸ ', 36) +
          paint(s.name, 1) +
          paint(
            ' · ' +
              (tool ?? 'leader') +
              ' · running (open `fleet --resume ' +
              s.name +
              '` in another pane for dashboard)\n',
            2,
          ),
      )
      const poll = () => {
        try {
          const run = read(dir).leader?.runs.at(-1)
          if (!run?.log) return
          if (run.log !== seenLog) {
            seenLog = run.log
            offset = 0
          }
          const steps = progressSteps(run)
          for (const step of steps.slice(offset))
            process.stderr.write('  ' + paint(step.line[0], step.tool ? 36 : 2) + step.line.slice(1, 162) + '\n')
          offset = steps.length
        } catch {}
      }
      timer = setInterval(poll, 400)
    }
    let result: Fields
    try {
      result = await wake(dir, resume, cmd === 'handoff')
    } finally {
      clearInterval(timer)
    }
    const pr = read(dir).pr
    if (pr) result.url = pr.url
    if (cmd !== 'wake' && result.state === 'blocked' && !(a.once && result.lastTurn === 'passed')) process.exitCode = 1
    if (a.json) return output(result)
    const ok = result.state !== 'blocked' && !result.error
    const outColor = process.stdout.isTTY && !('NO_COLOR' in process.env) && process.env.TERM !== 'dumb'
    const outPaint = (s: string, code: number) => (outColor ? '\x1b[' + code + 'm' + s + '\x1b[0m' : s)
    const summary =
      result.state === result.progress.nextAction
        ? clean(result.state)
        : clean(result.state) + ' · next: ' + clean(result.progress.nextAction)
    console.log(
      outPaint(ok ? '✓ ' : '! ', ok ? 32 : 31) +
        outPaint(result.fleet, 1) +
        ' · ' +
        summary +
        outPaint(' (turns: ' + result.turns + ', remaining: ' + result.remaining + ')', 2),
    )
    if (result.error) console.log(outPaint('Error: ' + clean(result.error), 31))
    if (result.answer) console.log('\n' + String(result.answer).split('\n').map(clean).join('\n'))
    if (pr) console.log('\n' + prLink(pr))
    return
  }
  if (cmd === 'run') {
    const { dir, duplicate } = start(repo, a, name)
    if (!a.json && stdin.isTTY && stdout.isTTY) {
      const { dashboard } = await import('../tui/dashboard.ts')
      return dashboard({ dir, repo, cmd: 'tui', options: a, startInChat: true })
    }
    if (!duplicate) return runLeader(dir)
    const data = view(dir)
    return output({
      fleet: data.fleet,
      duplicate,
      state: read(dir).leader.state,
      progress: data.progress,
      head: data.head,
    })
  }
  const workspace = location(repo)
  const { list } = workspace
  if (a.resume) {
    // A custom Run name can itself look like a short ID. Exact names win.
    const key = a.resume
    a.fleet = !list.includes(key) && /^[0-9a-f]{8}$/i.test(key) ? 'run-' + key.toLowerCase() : key
    need(list.includes(a.fleet), 'Unknown Run. Use fleet list to find a saved Run in this workspace.')
  }
  // Bare interactive startup is a blank composer. Only the explicit roster infers a Run.
  if (cmd === 'tui' && !a.fleet && (chatFirst || !list.length)) {
    const { dashboard } = await import('../tui/dashboard.ts')
    return dashboard({ dir: '', repo, cmd: 'tui', options: a, startInChat: true })
  }
  if (cmd === 'tui' && !a.fleet && list.length > 1) {
    const latest = summaries(workspace).find((r) => r.state !== 'unavailable')
    if (latest) a.fleet = latest.fleet
  }
  if (cmd === 'list') {
    const rows = summaries(workspace)
    return output(a.json ? rows : overview(rows))
  }
  if (!list.length && ['audit', 'gate', 'pr', 'claim', 'dispatch', 'fork'].includes(cmd)) requireProject(workspace)
  need(
    a.fleet || list.length === 1,
    list.length
      ? 'Select ' + (cmd === 'tui' ? '--resume ID' : '--run NAME') + ' from ' + list.join(', ')
      : 'No runs here. Use fleet run GOAL.',
  )
  const { dir } = location(repo, a.fleet ?? list[0])
  need(dir && list.includes(a.fleet ?? list[0]), 'Unknown fleet')
  acted = { dir, cmd, sub, name }
  if (!panel) {
    if (cmd === 'pr') {
      if (sub === 'notify') return output(await requestPrHelp(dir, name, a))
      if (sub === 'follow') return output(await followPR(dir, a.retry))
      if (sub === 'pause') return output(await pausePR(dir))
      const pr: Fields = await delivery(dir, sub ?? 'view', a)
      if (sub === 'allow') return output(pr)
      if (sub === 'checks')
        process.exitCode = pr.stale
          ? 2
          : ({ none: 0, passed: 0, failed: 1, pending: 8 }[pr.ci as 'none' | 'passed' | 'failed' | 'pending'] ?? 2)
      if (a.json) return output(pr)
      console.log(clean(prSummary(pr)))
      if (sub === 'checks') for (const c of pr.checks) console.log(clean(c.state + '  ' + c.name))
      if (pr.action) console.log(clean(pr.action))
      return console.log(prLink(pr))
    }
    if (cmd === 'status') {
      const snapshot = read(dir),
        full = view(dir, name, snapshot)
      const data = filters.length ? filtered(full, filters[0]) : full
      if (name) {
        const result = outcome(snapshot, name, full.head)
        if (a.json) return output({ ...data, result })
        return console.log([...result, format(data.tasks[0])].join('\n'))
      }
      if (a.json) return output(data)
      console.log(roster(data, stdout.columns || Infinity).join('\n'))
      if (data.pr) console.log(clean(prSummary(data.pr)) + '\n' + prLink(data.pr))
      return
    }
    if (cmd === 'resume') {
      need(
        name !== 'review',
        'Review cannot resume. Use fleet recover review for an abandoned audit, then inspect before fleet audit.',
      )
      const s = read(dir),
        target = name === 'leader' ? s.leader : task(s, name)
      need(
        !target?.checking && !target?.dispatch && target?.state !== 'running',
        'Check fleet status ' +
          name +
          '. If the controller and process group exited, run fleet recover ' +
          name +
          ' first.',
      )
    }
    if (name === 'leader' && (cmd === 'resume' || cmd === 'handoff')) {
      if (cmd === 'handoff')
        need(
          a.agent && a.agent !== 'auto' && a.agent !== 'native' && !a.reviewer && !a['native-stopped'],
          'Select an explicit CLI leader',
        )
      return runLeader(dir, a)
    }
    if (cmd === 'wake') return runLeader(dir)
    if (cmd === 'dispatch' && !a.wait) {
      const { task, pid, id } = await startWorker({
        dir,
        name,
        workspace: inspectWorkspace(repo),
        role: process.env.FLEET_ROLE,
        turn: process.env.FLEET_TURN,
        timeout: a.timeout,
        'verify-only': a['verify-only'],
        once: a.once,
      })
      acted = undefined // The reservation already counted the leader action.
      return output({ task, pid, id })
    }
    if (cmd === 'brief') {
      const s = read(dir)
      return output(nativeBrief(s, name === 'review' ? undefined : task(s, name)))
    }
    if (cmd === 'history') return output(read(dir))
    if (cmd === 'report') {
      const s = read(dir)
      requirePlan(s)
      const report = deliveryReport(s)
      return a.json ? output(report) : console.log(reportMarkdown(report))
    }
    if (cmd === 'fork') {
      need(tty, 'Fork requires an interactive terminal')
      const fork = newFork(read(dir), name ?? 'leader')
      const { dashboard } = await import('../tui/dashboard.ts')
      return dashboard({ dir, repo, cmd: 'tui', options: a, startInChat: true, reconnect: fork })
    }
    if (cmd === 'attach') {
      const target = name ?? 'leader',
        state = read(dir)
      if (a.json) return output(attachTarget(state, target))
      const { mode, attempt } = attachMode(state, target)
      if (tty && mode === 'observe') {
        console.log('Observing ' + target + ' · Ctrl+C to leave the task running')
        return follow(dir, target, { attempt }, (line) => console.log(line))
      }
      if (tty && mode === 'reconnect') {
        const { dashboard } = await import('../tui/dashboard.ts')
        return dashboard({ dir, repo, cmd: 'tui', options: a, startInChat: true, reconnect: { target, attempt } })
      }
      attach(dir, target, attempt)
      return
    }
    if (cmd === 'logs') {
      if (a.follow) return follow(dir, name, a, (line) => console.log(a.json ? JSON.stringify(line) : line))
      return output(recent(dir, name, a))
    }
    if (cmd === 'diff') return output(diff(dir, name))
    if (cmd === 'stop' || cmd === 'recover')
      return output(
        (
          await callHost({
            method: 'control',
            dir,
            pid: process.pid,
            name,
            attempt: a.attempt,
            session: a.session,
            command: cmd,
          })
        ).value,
      )
    if (cmd === 'approve' || cmd === 'repair') return output(amend(dir, cmd, a))
    if (['claim', 'finish', 'cleanup', 'bind', 'handoff'].includes(cmd))
      return output(
        await { claim, finish, cleanup, bind, handoff }[cmd as 'claim' | 'finish' | 'cleanup' | 'bind' | 'handoff'](
          dir,
          name,
          a,
        ),
      )
    const result: Fields =
      cmd === 'gate'
        ? gate(dir)
        : cmd === 'audit'
          ? await audit(dir, a)
          : a.dispatch
            ? await dispatchedRun(dir, name, a)
            : await launch(dir, name, a, cmd)
    if (!['pass', 'passed'].includes(result.state ?? '')) process.exitCode = result.state === 'review_required' ? 3 : 1
    return output(result)
  }

  const { dashboard } = await import('../tui/dashboard.ts')
  // A Run with a leader opens on its conversation, whatever state the leader is in. The thread says what stopped it.
  return dashboard({
    dir,
    repo,
    cmd: a.watch ? 'watch' : cmd,
    options: a,
    startInChat: chatFirst && !!read(dir).leader,
  })
}

export async function runCommand(parsed: Command, tty: boolean) {
  await execute(parsed, tty)
  if (acted && process.env.FLEET_ROLE === 'leader' && !process.exitCode && leaderWork(acted.cmd, acted.sub, acted.name))
    edit(acted.dir, (s) => {
      const last = s.leader?.runs.at(-1)
      if (
        s.leader?.state === 'running' &&
        process.env.FLEET_TURN &&
        (last?.id === process.env.FLEET_TURN || last?.live === process.env.FLEET_TURN)
      )
        s.leader.actions = (s.leader.actions ?? 0) + 1
    })
}
