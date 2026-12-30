import type { WorkPublication } from '../../types.ts'
import type { Schedule, ScheduledRule } from '../../store/db/automation-schedules.ts'
import type { Automation, AutomationDestination } from '../../store/db/conversations.ts'
import type { conversationClient } from '../../runtime/rpc/conversation.ts'
import { clean } from '../format.ts'
import type { Host } from './host.ts'

type Controls = Pick<Host, 'show' | 'draw'> & {
  confirm(title: string, detail: string, label: string, send: () => Promise<string>): void
  scheduling: boolean
  current(): boolean
  check(): void
}

function timerState(timer: ScheduledRule) {
  return timer.paused ? 'Paused' : timer.online ? 'Online' : 'Offline here'
}

function timerDetails(timer: ScheduledRule) {
  const last = timer.last
  return [
    timerState(timer) +
      ' · every ' +
      timer.minutes +
      ' min' +
      (timer.online ? ' · next ' + new Date(timer.next).toISOString() : ''),
    !timer.online && !timer.paused ? 'Another Runtime may still be running this timer.' : '',
    timer.lastAdmitted ? 'Last admitted · ' + new Date(timer.lastAdmitted).toISOString() : '',
    last
      ? 'Last · ' +
        new Date(last.slot).toISOString() +
        ' · ' +
        last.outcome +
        (last.slots > 1 ? ' × ' + last.slots : '') +
        (last.detail ? ' · ' + last.detail : '')
      : 'No scheduled turns yet',
    timer.check ? 'Check first · ' + clean(Object.keys(timer.check)[0]) + ' · manual runs skip it' : '',
  ]
    .filter(Boolean)
    .join('\n')
}

export async function automationMenu(
  client: ReturnType<typeof conversationClient>,
  conversation: string,
  title: string,
  instruction: string,
  { show, draw, confirm, current, check, scheduling }: Controls,
) {
  function executionScope(destination: AutomationDestination) {
    return destination === 'new'
      ? 'New chat each time · Fresh Claude session, no chat history. Claude can read project files. The reply stays in the new chat. Claude cannot edit or publish.'
      : 'This chat · ' +
          clean(title) +
          '\nClaude can use the full session and read project files. The reply stays here. Claude cannot edit or publish.'
  }
  function scope(
    destination: AutomationDestination,
    resultChat?: string,
    base?: string,
    publication?: WorkPublication,
  ) {
    if (base)
      return [
        'Start work · ' + (destination === 'new' ? 'New Workers chat each time' : 'This chat'),
        'Fresh Run at ' + base,
        'Auto · The agent can run commands, edit files and delegate as your OS user. No chat history.',
        publication
          ? 'Publish · ' +
            publication.repo +
            ' · ' +
            publication.mode +
            ' · default branch after the gate.' +
            (publication.mode === 'merge'
              ? ' Automatically squash merge after independent review and passing checks.'
              : '')
          : 'No automatic publication.',
        resultChat ? 'Send a passive gate result to ' + resultChat + '.' : 'The gate result stays here.',
      ].join('\n')
    return (
      executionScope(destination) +
      (resultChat
        ? '\nAlso send each full answer as a passive card to Workers chat ' + resultChat + '. It cannot start a turn.'
        : '')
    )
  }
  function reviewSchedule(rule: Automation, spec: Schedule) {
    const check = spec.check
      ? [
          'Before each scheduled turn run this project command as your OS user, with a 30 second timeout.',
          'The command can modify files. Its output stays in private logs. Only exit 0 starts a turn.',
          spec.base,
          JSON.stringify(spec.check),
        ]
      : []
    confirm(
      rule.work ? 'Enable scheduled Runs?' : 'Enable scheduled turns?',
      [
        scope(rule.destination, rule.resultChat, rule.work?.base, rule.work?.publication),
        rule.instruction,
        '',
        'Every ' +
          spec.minutes +
          ' minutes in this workspace, including after Fleet closes. Each occurrence may incur model charges.',
        'Missed times are skipped. After a Runtime restart use /automation to resume.',
        ...(rule.schedule && !rule.schedule.paused ? ['Resuming here replaces any other Runtime for this timer.'] : []),
        ...check,
      ].join('\n'),
      'Enable timer',
      async () => {
        await client.scheduleAutomation(
          conversation,
          rule.id,
          { minutes: spec.minutes, check: spec.check, base: spec.base },
          rule.schedule?.generation,
        )
        return 'Timer enabled · /automation to manage'
      },
    )
  }
  let plan: Schedule | undefined
  if (scheduling) {
    const match = /^(\d+)(?:\s+(.+))?$/.exec(instruction.trim())
    if (!match) throw Error('Use /schedule MINUTES [CHECK_JSON] with a saved rule')
    let check
    try {
      check = match[2] === undefined ? undefined : JSON.parse(match[2])
    } catch {
      throw Error('Expected a named check such as {"ready":["git","diff","--quiet"]}')
    }
    plan = client.schedulePlan(Number(match[1]), check)
  } else if (instruction) {
    let publication: WorkPublication | undefined
    if (/^--publish(?:\s|=|$)/.test(instruction)) {
      const input = /^--publish(?:\s+|=)(\S+)\s+([\s\S]+)$/.exec(instruction)
      const mode = input?.[1]
      if (!input || (mode !== 'draft' && mode !== 'ready' && mode !== 'merge') || !input[2].trim())
        throw Error('Use /automation --publish draft|ready|merge GOAL')
      publication = client.publication(mode)
      instruction = input[2].trim()
    }
    const { conversations } = await client.list()
    const source = conversations.find((item) => item.conversation === conversation)
    const targets = conversations.filter(
      (item) =>
        item.workMode === 'workers' && !item.paused && item.route === source?.route && item.storage === source?.storage,
    )
    function review(destination: AutomationDestination, resultChat?: string, base?: string) {
      check()
      confirm(
        'Save manual automation?',
        scope(destination, resultChat, base, publication) + '\nSaving starts no turn.\n\n' + instruction,
        'Save rule',
        async () => {
          await client.saveAutomation(conversation, instruction, destination, resultChat, base, publication)
          return 'Rule saved · /automation to run'
        },
      )
    }
    if (!current()) return
    show({
      id: 'automation-destination-' + conversation,
      title: publication ? 'Start work and publish · ' + publication.mode : 'Where should the rule run?',
      hint: 'Enter review · Esc cancel',
      requireEnter: true,
      items: [
        { value: 'current', label: 'This chat', description: 'Use the full session' },
        { value: 'new', label: 'New chat each time', description: 'Start a fresh session' },
        { value: 'work', label: 'Start work', description: 'New Run · Auto · Track it here' },
        {
          value: 'new-work',
          label: 'Start work in a new chat',
          description: 'New Run · Auto · Report the gate result here',
        },
        { value: 'new-report', label: 'New chat and send result', description: 'Choose a Workers chat for the answer' },
        ...(targets.some((t) => t.conversation !== conversation)
          ? [
              {
                value: 'current-report',
                label: 'This chat and send result',
                description: 'Share the answer with another Workers chat',
              },
            ]
          : []),
      ].filter((item) => !publication || item.value === 'work' || item.value === 'new-work'),
      pick: (value) => {
        check()
        if (value === 'work' || value === 'new-work') {
          const base = client.workBase()
          if (!base) throw Error('Work requires a committed Git base')
          return value === 'work' ? review('current', undefined, base) : review('new', conversation, base)
        }
        if (value === 'current' || value === 'new') return review(value)
        const destination = value === 'new-report' ? 'new' : 'current'
        show({
          id: 'result-target-' + conversation,
          title: 'Who receives the full answer?',
          hint: 'Enter review · Esc cancel',
          requireEnter: true,
          items: targets
            .filter((t) => destination === 'new' || t.conversation !== conversation)
            .map((t) => ({
              value: t.conversation,
              label: (t.conversation === conversation ? 'This chat · ' : '') + clean(t.title),
              description: t.conversation,
            })),
          pick: (id) => review(destination, id),
        })
        draw()
      },
    })
    draw()
    return
  }
  const rules = (await client.automations(conversation)).filter((rule) => !scheduling || !rule.schedule)
  if (!current()) return
  check()
  if (!rules.length) throw Error('No eligible rules here. Use /automation INSTRUCTION to save one.')
  show({
    id: 'automations-' + conversation,
    title: scheduling ? 'Choose a rule to schedule' : 'Automations',
    hint: 'Enter choose · Esc cancel',
    requireEnter: true,
    items: rules.map((rule) => ({
      value: rule.id,
      label:
        (rule.work ? 'Start work · ' : '') +
        (rule.work?.publication ? rule.work.publication.mode + ' · ' : '') +
        (rule.schedule ? timerState(rule.schedule) + ' · ' : '') +
        (rule.destination === 'new' ? 'New chat · ' : 'This chat · ') +
        (rule.resultChat ? 'To ' + rule.resultChat.slice(-8) + ' · ' : '') +
        clean(rule.instruction),
      description: rule.latest
        ? 'Last · ' + rule.latest.phase + (rule.destination === 'new' ? ' · ' + rule.latest.conversation.slice(-8) : '')
        : 'Never run',
    })),
    pick: (id) => {
      check()
      const rule = rules.find((item) => item.id === id)!
      if (plan) return reviewSchedule(rule, plan)
      const timer = rule.schedule
      show({
        id: 'automation-' + id,
        detail: [
          timer ? timerDetails(timer) : 'Use /schedule MINUTES to set a timer.',
          rule.resultChat ? 'Results to ' + rule.resultChat + ' · ' + rule.pendingReports + ' pending' : '',
        ]
          .filter(Boolean)
          .join('\n'),
        title: 'Automation',
        hint: 'Enter review · Esc cancel',
        requireEnter: true,
        items: [
          {
            value: 'run',
            label: 'Run once',
            description: rule.work
              ? 'Start a fresh Run'
              : rule.destination === 'new'
                ? 'Start a new chat'
                : 'Queue a reply in this chat',
          },
          { value: 'revoke', label: 'Revoke rule', description: 'Cancel waiting occurrences' },
          ...(rule.pendingReports
            ? [
                {
                  value: 'retry',
                  label: 'Retry results',
                  description: 'Deliver up to 50 pending answers without running the rule',
                },
              ]
            : []),
          ...(timer && !timer.paused
            ? [{ value: 'pause', label: 'Pause timer', description: 'Stop scheduling across Runtimes' }]
            : []),
          ...(timer && !timer.online
            ? [{ value: 'resume', label: 'Resume timer', description: 'Run this timer here' }]
            : []),
        ],
        pick: (action) => {
          check()
          if (action === 'retry')
            return confirm(
              'Retry result delivery?',
              scope(rule.destination, rule.resultChat, rule.work?.base, rule.work?.publication) +
                '\n' +
                rule.instruction,
              'Deliver results',
              async () => {
                const count = await client.retryReports(conversation, id)
                return count + ' results delivered · /automation to check pending results'
              },
            )
          if (action === 'resume' && timer) return reviewSchedule(rule, timer)
          if (action === 'pause' && timer) {
            confirm(
              'Pause timer?',
              rule.instruction + '\nAlready admitted work can finish.',
              'Pause timer',
              async () => {
                await client.pauseSchedule(conversation, id, timer.generation)
                return 'Timer paused'
              },
            )
          } else if (action === 'revoke') {
            confirm(
              'Revoke automation?',
              scope(rule.destination, rule.resultChat, rule.work?.base, rule.work?.publication) +
                '\n\n' +
                rule.instruction +
                (rule.work
                  ? '\n\nAlready started Runs continue. Open /work to inspect them.'
                  : '\n\nWaiting turns are cancelled. A submitted turn can finish.\n' +
                    (rule.destination === 'new'
                      ? 'To interrupt it, use /resume to open the target chat and press Esc there.'
                      : 'Esc stops the active reply in this chat.')),
              'Revoke rule',
              async () => {
                await client.revokeAutomation(conversation, id)
                return 'Automation revoked'
              },
            )
          } else {
            confirm(
              'Run automation once?',
              scope(rule.destination, rule.resultChat, rule.work?.base, rule.work?.publication) +
                '\n\n' +
                rule.instruction,
              'Run once',
              async () => {
                const result = await client.runAutomation(conversation, id)
                if (result.run)
                  return (
                    'Run started · ' +
                    (rule.destination === 'new'
                      ? 'Automation ' + result.conversation.slice(-8) + ' · /resume to open'
                      : '/work to open')
                  )
                return rule.destination === 'new'
                  ? 'Automation ' + result.conversation.slice(-8) + ' queued · /resume to open'
                  : 'Automation queued'
              },
            )
          }
        },
      })
      draw()
    },
  })
  draw()
}
