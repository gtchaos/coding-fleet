import { operate } from '../../runtime/rpc/client.ts'
import { wrapTextWithAnsi } from '@earendil-works/pi-tui'
import { randomUUID } from 'node:crypto'
import type { LinkedWork } from '../../store/db/conversations.ts'
import { confirmAction } from '../agent-controls.ts'
import { clean, prose } from '../format.ts'
import { automationMenu } from './automations.ts'
import { progress } from './conversations.ts'
import type { Host, Runtime } from './host.ts'
import type { runSession } from './run.ts'
import type { DashboardState } from './state.ts'
import type { pendingWork } from './work.ts'

type Action = 'automation' | 'schedule' | 'work' | 'follow' | 'answer' | 'fix'
type Target = { run: LinkedWork; question?: { id: string; body: string } }

export function linkedCommands(
  ui: DashboardState,
  session: ReturnType<typeof runSession>,
  runtime: Runtime,
  work: ReturnType<typeof pendingWork>,
  { show, draw, rows, chatWidth }: Pick<Host, 'show' | 'draw' | 'rows' | 'chatWidth'>,
) {
  const client = session.client
  function choose(action: Action, body: string, proposalId?: string) {
    const thread = ui.thread
    if (!thread) throw Error('Open a conversation first')
    const id = thread.id
    const ticket = ui.inputSequence
    function check() {
      if (thread !== ui.thread) throw Error('Conversation changed. Choose the target again.')
      // /resume draws history before watch admission. Check the connection inside the queue.
      if (thread?.disconnected) throw Error('Conversation disconnected · reopen with /resume')
    }
    function confirm(title: string, detail: string, label: string, send: () => Promise<string>) {
      // The editor dock does not scroll. Require review of each page before
      // offering the action, even on a narrow terminal.
      const lines = prose(detail)
        .split('\n')
        .flatMap((line) => wrapTextWithAnsi(line, Math.max(1, chatWidth() - 6)))
      function page(start: number, number = 1) {
        const end = start + Math.max(1, rows() - 11)
        const part = lines.slice(start, end).join('\n')
        if (end < lines.length) {
          confirmAction(show, title + ' · page ' + number, part, 'Continue review', () => page(end, number + 1))
          draw()
          return
        }
        confirmAction(show, title, part, label, () => {
          work.queue(async (committed) => {
            check()
            const notice = await send()
            committed()
            if (!thread || thread !== ui.thread) return
            ui.notice = notice
            draw()
            await thread.reload()
          })
        })
        draw()
      }
      page(0)
    }
    function select({ run, question }: Target) {
      check()
      if (action === 'work') {
        work.queue(async () => {
          check()
          const dir = await runtime.linkedDir(run.name, run.run)
          check()
          await session.openRun(dir)
        })
        return
      }
      if (action === 'fix') {
        const pr = run.pr!
        confirm(
          'Repair PR #' + pr.number + ' in ' + run.name + '?',
          pr.head + '\nCheck current failures and request a repair. No publication.',
          'Request repair',
          async () => {
            const dir = await runtime.linkedDir(run.name, run.run)
            check()
            const result = await operate(
              {
                op: 'pr',
                dir,
                sub: 'fix',
                args: { linked: { conversation: id, run: run.run, ...pr, transferId: run.transferId } },
              },
              run.run,
            )
            return run.name + ' · ' + clean(result.action)
          },
        )
        return
      }
      const request = randomUUID()
      confirm(
        (question ? 'Answer ' : 'Follow up on ') + run.name + '?',
        (question?.body ?? run.objective) + '\n\n' + body,
        'Send to leader',
        async () => {
          await client.followWork(id, run, body, question?.id, request)
          return 'Sent to ' + run.name
        },
      )
    }
    work.queue(async () => {
      check()
      if (action === 'automation' || action === 'schedule') {
        if (thread.workMode !== 'workers')
          throw Error('Use /mode workers in a blank chat with Claude, then send a message first.')
        return automationMenu(client, id, thread.title, body, {
          scheduling: action === 'schedule',
          show,
          draw,
          confirm,
          check,
          current: () => ticket === ui.inputSequence,
        })
      }
      if (action === 'work' && body) {
        const plan = await client.workPlan(id, proposalId)
        if (ticket !== ui.inputSequence) return
        check()
        confirm(
          'Start work with ' + plan.agent.tool + '?',
          [
            plan.root,
            plan.base,
            'Send only this goal to a fresh leader. Ask for permissions. No publication.',
            body,
          ].join('\n'),
          'Start work',
          async () => {
            await client.startWork(plan, body)
            void runtime.catalog().then(
              (catalog) => {
                ui.catalog = catalog
              },
              () => {},
            )
            return 'Work started · /work to open'
          },
        )
        return
      }
      if ((action === 'follow' || action === 'answer') && !body) throw Error('Use /' + action + ' MESSAGE')
      const { runs } = await client.linked(id)
      if (ticket !== ui.inputSequence) return
      check()
      const targets: Target[] = []
      for (const run of runs ?? []) {
        if (run.archived) continue
        if (action === 'answer') {
          for (const question of run.questions) targets.push({ run, question })
        } else if (action !== 'fix' || run.pr) targets.push({ run })
      }
      const last = thread.items.findLast(
        (item) => item.from === 'agent' || item.from === 'user' || item.from === 'work',
      )
      const proposal = action === 'work' && last?.proposal && last.body ? last : undefined
      if (!targets.length && !proposal)
        throw Error(
          action === 'answer'
            ? 'No open leader questions'
            : action === 'fix'
              ? 'No linked PRs'
              : 'Use /work GOAL to start work',
        )
      show({
        id: action + '-' + id,
        title: { work: 'Open a Run', fix: 'Choose a PR', answer: 'Choose a question', follow: 'Choose a leader' }[
          action
        ],
        hint: 'Enter select · Esc cancel',
        requireEnter: true,
        items: [
          ...(proposal ? [{ value: 'proposal', label: 'Review proposal', description: clean(proposal.body) }] : []),
          ...targets.map(({ run, question }, index) => ({
            value: String(index),
            label: run.name + ' · ' + (question ? clean(question.body) : progress(run)),
            description: clean(run.objective),
          })),
        ],
        pick: (value) => {
          check()
          if (value === 'proposal' && proposal?.body) return choose('work', proposal.body, 'proposal:' + proposal.id)
          select(targets[Number(value)])
        },
      })
      draw()
    })
  }
  return {
    automation: (body: string) => choose('automation', body),
    schedule: (body: string) => choose('schedule', body),
    work: (body: string) => choose('work', body),
    follow: (body: string) => choose('follow', body),
    answer: (body: string) => choose('answer', body),
    fix: () => choose('fix', ''),
  }
}
