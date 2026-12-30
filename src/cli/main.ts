/** Terminal client. Keep input, output and terminal controls here. Runtime owns Run state. */
import type { Fields } from '../types.ts'
import type { OperationPayload } from '../runtime/rpc/protocol.ts'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { stdin, stdout } from 'node:process'
import { npmBuild } from '../paths.ts'
import { need, verify } from '../governance/git.ts'
import type { view, summaries } from '../store/view.ts'
import type { deliveryReport } from '../store/report.ts'
import type { Diagnosis } from '../agents/doctor.ts'
import type { attachMode, newFork } from '../runtime/orchestration/attach.ts'
import { prLink, prSummary, clean, fit, format, roster } from '../tui/format.ts'

import type { parseCommand } from '../cli/help.ts'

function overview(rows: ReturnType<typeof summaries>) {
  return [
    'RUN               STATE                TASKS    TOKENS       PR       TITLE / OBJECTIVE',
    ...rows.map((r) =>
      [
        fit(r.run, Math.max(17, r.run.length)),
        fit(r.state, 20),
        fit(r.done + '/' + r.tasks, 8),
        fit(r.tokens === null ? '?' : r.tokens + (r.partial ? '+' : ''), 12),
        fit(r.pr ? '#' + r.pr : '—', 8),
        fit(r.title ?? r.objective, 60).trimEnd(),
      ].join(' '),
    ),
  ].join('\n')
}

function filtered(data: ReturnType<typeof view>, filter: 'ready' | 'blocked' | 'running') {
  const ids = new Set(data.progress[filter])
  return { ...data, tasks: data.tasks.filter((t) => ids.has(t.task) || (!t.type && t.state === filter)) }
}

// CLI values are parsed dynamically. Pair them with the operation before crossing IPC.
function taskOperation(op: string, a: Fields): OperationPayload {
  const {
    timeout,
    summary,
    commit,
    reason,
    plan,
    brief,
    session,
    attempt,
    once,
    model,
    effort,
    agent,
    provider,
    transport,
  } = a
  switch (op) {
    case 'audit':
      return { op, args: { timeout, once, design: a.design, review: a.review } }
    case 'dispatch':
      return { op, args: { timeout, once, dispatch: a.dispatch, wait: a.wait, 'verify-only': a['verify-only'] } }
    case 'resume':
      return { op, args: { timeout, once, attempt, session, 'verify-only': a['verify-only'] } }
    case 'finish':
      return { op, args: { timeout, attempt, session } }
    case 'handoff':
      return {
        op,
        args: {
          agent,
          tool: agent,
          provider,
          model,
          effort,
          transport,
          summary,
          reason,
          session,
          attempt,
          once,
          reviewer: a.reviewer,
          'native-stopped': a['native-stopped'],
        },
      }
    case 'bind':
      return { op, args: { brief, session, model, effort, ack: a.ack, tokens: a.tokens } }
    case 'approve':
      return { op, args: { commit, reason } }
    case 'repair':
      return { op, args: { commit, reason, plan } }
    case 'cleanup':
      return { op, args: { retained: a.retained } }
    case 'gate':
      return { op, args: { auditId: a['audit-id'], rationale: a.rationale } }
    case 'claim':
      return { op, args: {} }
    default:
      throw Error('Unknown runtime operation')
  }
}

type Command = ReturnType<typeof parseCommand> & { panel: boolean; filters: ('ready' | 'blocked' | 'running')[] }
export async function runCommand(parsed: Command, tty: boolean) {
  const { a, cmd, name, sub, chatFirst, panel, filters } = parsed
  if (cmd === 'serve' || cmd === 'pair') {
    need(!process.env.FLEET_ROLE && !process.env.FLEET_TURN, 'Only a user can manage Server access')
    const { remote } = await import('../server/control.ts')
    return remote(sub ?? cmd, name, a)
  }
  if (cmd === 'update') {
    need(!process.env.FLEET_ROLE, 'Updates must be initiated by the user')
    need(
      !npmBuild,
      'Update with npm install -g https://github.com/gtchaos/coding-fleet/releases/latest/download/coding-fleet.tgz',
    )
    execFileSync('sh', ['install.sh', '--update'], {
      cwd: fileURLToPath(new URL('../../', import.meta.url)),
      stdio: 'inherit',
    })
    return
  }
  if (cmd === 'skills') {
    need(!process.env.FLEET_ROLE, 'Only a user can change which agents load the Fleet skill')
    need(sub, 'Use fleet skills link or fleet skills remove')
    execFileSync('sh', ['install.sh', npmBuild ? '--npm-skills' : '--skills', sub], {
      cwd: fileURLToPath(new URL('../../', import.meta.url)),
      stdio: 'inherit',
    })
    return
  }
  // The user's own settings. They apply to every repository, so no repository is needed.
  if (cmd === 'notify') {
    const { operate } = await import('../runtime/jobs/client.ts')
    return console.log(
      await operate<string>({
        op: 'notify',
        dir: '',
        args: { words: [sub, name].filter((word): word is string => !!word) },
      }),
    )
  }
  const repo = a.repo ?? '.'
  const output = (data: unknown) =>
    console.log(a.json || typeof data === 'object' ? JSON.stringify(data, null, 2) : format(data))
  if (cmd === 'storage') {
    const { resolve } = await import('node:path')
    const { manageStorage } = await import('../runtime/rpc/storage.ts')
    return output(await manageStorage(repo, sub, sub === 'import' && name ? resolve(name) : name, a.confirm))
  }
  if (cmd === 'doctor') {
    const { doctor, checks, agentStatus, probeAcp } = await import('../agents/doctor.ts')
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
    if (!a.models) {
      const { discover } = await import('../agents/agents.ts')
      return output(discover())
    }
    const { catalogs } = await import('../agents/doctor.ts')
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
    const { workspace, requireProject } = await import('../store/workspace.ts')
    requireProject(workspace(repo))
    const data = verify(repo, a.base, a.head, a.protect)
    process.exitCode = data.code
    return output(data)
  }
  if (cmd === 'init') {
    const { operate } = await import('../runtime/jobs/client.ts')
    return output(await operate({ op: cmd, dir: '', args: a, name }))
  }
  const { inspector } = await import('../runtime/rpc/inspect.ts')
  const inspect = inspector(repo, a.run)
  async function runLeader(dir: string, resume?: Fields) {
    const { operate } = await import('../runtime/jobs/client.ts')
    const live = !a.json && process.stderr.isTTY
    const color = live && !('NO_COLOR' in process.env) && process.env.TERM !== 'dumb'
    const paint = (s: string, code: number) => (color ? '\x1b[' + code + 'm' + s + '\x1b[0m' : s)
    let timer: NodeJS.Timeout | undefined,
      seenLog = '',
      offset = 0
    if (live) {
      const s = await inspect({ op: 'progress', dir }),
        tool = resume?.agent && resume.agent !== 'auto' ? resume.agent : s.tool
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
      let polling = false
      const poll = async () => {
        if (polling) return
        polling = true
        try {
          const run = await inspect({ op: 'progress', dir, after: seenLog, offset })
          if (!run.id || !timer) return
          seenLog = run.id
          for (const step of run.steps)
            process.stderr.write('  ' + paint(step.line[0], step.tool ? 36 : 2) + step.line.slice(1, 162) + '\n')
          offset = run.total
        } catch {
        } finally {
          polling = false
        }
      }
      timer = setInterval(poll, 400)
    }
    let result: Fields
    try {
      result = await operate({
        ...(resume ? taskOperation(cmd, resume) : { op: 'wake' as const, args: {} }),
        dir,
        name: 'leader',
      })
    } finally {
      clearInterval(timer)
      timer = undefined
    }
    const pr = (await inspect({ op: 'progress', dir })).pr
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
        outPaint(result.run, 1) +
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
    const { operate } = await import('../runtime/jobs/client.ts')
    const { dir, duplicate } = await operate({ op: 'start', dir: '', args: { ...a, timeout: a.timeout }, name })
    if (!a.json && stdin.isTTY && stdout.isTTY) {
      const { dashboard } = await import('../tui/dashboard.ts')
      return dashboard({ dir, repo, cmd: 'tui', options: a, startInChat: true })
    }
    if (!duplicate) return runLeader(dir)
    const { data } = await inspect({ op: 'status', dir })
    return output({
      run: data.run,
      duplicate,
      state: (await inspect({ op: 'progress', dir })).state,
      progress: data.progress,
      head: data.head,
    })
  }
  if (cmd === 'list') {
    const rows = await inspect<ReturnType<typeof summaries>>({ op: 'list' })
    return output(a.json ? rows : overview(rows))
  }
  if (cmd === 'status' && !panel) {
    const { result, data: full } = await inspect<{ result: string[]; data: ReturnType<typeof view> }>(
      { op: 'status' },
      name,
    )
    const data = filters.length ? filtered(full, filters[0]) : full
    if (name) {
      if (a.json) return output({ ...data, result })
      return console.log([...result, format(data.tasks[0])].join('\n'))
    }
    if (a.json) return output(data)
    console.log(roster(data, stdout.columns || Infinity).join('\n'))
    if (data.project)
      console.log(clean(data.project.branch + ' · ' + data.project.root + ' · ' + data.project.members.join(', ')))
    if (data.pr) console.log(clean(prSummary(data.pr)) + '\n' + prLink(data.pr))
    return
  }
  if (cmd === 'brief' || cmd === 'history' || cmd === 'diff') return output(await inspect({ op: cmd }, name))
  if (cmd === 'logs') {
    if (a.follow)
      return void (await inspect({ ...a, op: 'logs' }, name, (line) =>
        console.log(a.json ? JSON.stringify(line) : line),
      ))
    return output(await inspect({ ...a, op: 'logs' }, name))
  }
  if (cmd === 'report') {
    const report = await inspect<ReturnType<typeof deliveryReport>>({ op: 'report' })
    if (a.json) return output(report)
    const { reportMarkdown } = await import('../store/report.ts')
    return console.log(reportMarkdown(report))
  }
  const dir =
    cmd === 'tui' && chatFirst && !a.resume && !a.run
      ? ''
      : await inspect<string>({ op: 'locate', cmd, chatFirst, resume: a.resume }, name)
  if (!panel) {
    const { operate, startWorker } = await import('../runtime/jobs/client.ts')
    if (cmd === 'pr') {
      const pr = await operate({ op: cmd, dir, args: a, name, sub })
      if (sub && ['notify', 'follow', 'pause', 'allow'].includes(sub)) return output(pr)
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
    if (name === 'leader' && (cmd === 'resume' || cmd === 'handoff')) return runLeader(dir, a)
    if (cmd === 'wake') return runLeader(dir)
    if (cmd === 'dispatch' && !a.wait) {
      const { workspace } = await import('../store/workspace.ts')
      const { task, pid, id } = await startWorker({
        dir,
        name,
        workspace: workspace(repo),
        role: process.env.FLEET_ROLE,
        turn: process.env.FLEET_TURN,
        timeout: a.timeout,
        'verify-only': a['verify-only'],
        once: a.once,
      })
      return output({ task, pid, id })
    }
    if (cmd === 'fork') {
      need(tty, 'Fork requires an interactive terminal')
      const fork = await operate<ReturnType<typeof newFork>>({ op: 'fork', dir, args: {}, name: name ?? 'leader' })
      const { dashboard } = await import('../tui/dashboard.ts')
      return dashboard({ dir, repo, cmd: 'tui', options: a, startInChat: true, reconnect: fork })
    }
    if (cmd === 'attach') {
      const target = name ?? 'leader'
      if (a.json) return output(await operate({ op: 'attachTarget', dir, args: {}, name: target }))
      const { mode, attempt } = await inspect<ReturnType<typeof attachMode>>({ op: 'session', dir }, target)
      if (tty && mode === 'observe') {
        console.log('Observing ' + target + ' · Ctrl+C to leave the task running')
        return void (await inspect({ op: 'logs', dir, attempt, follow: true }, target, (line) => console.log(line)))
      }
      if (tty && mode === 'reconnect') {
        need(attempt, 'No confirmed session to attach yet')
        const { dashboard } = await import('../tui/dashboard.ts')
        return dashboard({ dir, repo, cmd: 'tui', options: a, startInChat: true, reconnect: { target, attempt } })
      }
      const { attach } = await import('../runtime/rpc/session.ts')
      await attach(dir, target, attempt)
      return
    }
    if (cmd === 'stop' || cmd === 'recover') {
      const { callHost } = await import('../runtime/jobs/actions.ts')
      return output(
        (
          await callHost({
            method: 'control',
            role: process.env.FLEET_ROLE,
            turn: process.env.FLEET_TURN,
            run: process.env.FLEET_RUN,
            dir,
            pid: process.pid,
            name,
            attempt: a.attempt,
            session: a.session,
            command: cmd,
          })
        ).value,
      )
    }
    const result = await operate({ ...taskOperation(cmd, a), dir, name, sub })
    // A managed leader's audit goes on in the background. Its receipt is no verdict, and no failure either.
    const pending = cmd === 'audit' && result.state === 'running'
    if (
      ['gate', 'audit', 'dispatch', 'resume'].includes(cmd) &&
      !pending &&
      !['pass', 'passed'].includes(result.state ?? '')
    )
      process.exitCode = result.state === 'review_required' ? 3 : 1
    return output(result)
  }

  const { dashboard } = await import('../tui/dashboard.ts')
  // A Run with a leader opens on its conversation, whatever state the leader is in. The thread says what stopped it.
  return dashboard({
    dir,
    repo,
    cmd: a.watch ? 'watch' : cmd,
    options: a,
    startInChat: !dir || (chatFirst && 'leader'),
  })
}
