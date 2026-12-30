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
  function scope(destination: AutomationDestination) {
    return destination === 'new'
      ? 'New chat each time · Fresh Claude session, no chat history. Claude can read project files. The reply stays in the new chat. Claude cannot edit or publish.'
      : 'This chat · ' +
          clean(title) +
          '\nClaude can use the full session and read project files. The reply stays here. Claude cannot edit or publish.'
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
      'Enable scheduled turns?',
      [
        scope(rule.destination),
        rule.instruction,
        '',
        'Every ' +
          spec.minutes +
          ' minutes in this workspace, including after Fleet closes. Each turn may incur model charges.',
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
    if (!current()) return
    show({
      id: 'automation-destination-' + conversation,
      title: 'Where should the rule run?',
      hint: 'Enter review · Esc cancel',
      requireEnter: true,
      items: [
        { value: 'current', label: 'This chat', description: 'Use the full session' },
        { value: 'new', label: 'New chat each time', description: 'Start a fresh session' },
      ],
      pick: (value) => {
        check()
        if (value !== 'new' && value !== 'current') throw Error('Choose an automation destination')
        const destination = value
        confirm(
          'Save manual automation?',
          scope(destination) + '\nSaving starts no turn.\n\n' + instruction,
          'Save rule',
          async () => {
            await client.saveAutomation(conversation, instruction, destination)
            return 'Rule saved · /automation to run'
          },
        )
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
        (rule.schedule ? timerState(rule.schedule) + ' · ' : '') +
        (rule.destination === 'new' ? 'New chat · ' : 'This chat · ') +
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
        detail: timer ? timerDetails(timer) : 'Use /schedule MINUTES to set a timer.',
        title: 'Automation',
        hint: 'Enter review · Esc cancel',
        requireEnter: true,
        items: [
          {
            value: 'run',
            label: 'Run once',
            description: rule.destination === 'new' ? 'Start a new chat' : 'Queue a reply in this chat',
          },
          { value: 'revoke', label: 'Revoke rule', description: 'Cancel waiting occurrences' },
          ...(timer && !timer.paused
            ? [{ value: 'pause', label: 'Pause timer', description: 'Stop scheduling across Runtimes' }]
            : []),
          ...(timer && !timer.online
            ? [{ value: 'resume', label: 'Resume timer', description: 'Run this timer here' }]
            : []),
        ],
        pick: (action) => {
          check()
          if (action === 'resume' && timer) return reviewSchedule(rule, timer)
          if (action === 'pause' && timer) {
            confirm(
              'Pause timer?',
              rule.instruction + '\nAlready queued turns can finish.',
              'Pause timer',
              async () => {
                await client.pauseSchedule(conversation, id, timer.generation)
                return 'Timer paused'
              },
            )
          } else if (action === 'revoke') {
            confirm(
              'Revoke automation?',
              scope(rule.destination) +
                '\n\n' +
                rule.instruction +
                '\n\nWaiting turns are cancelled. A submitted turn can finish.\n' +
                (rule.destination === 'new'
                  ? 'To interrupt it, use /resume to open the target chat and press Esc there.'
                  : 'Esc stops the active reply in this chat.'),
              'Revoke rule',
              async () => {
                await client.revokeAutomation(conversation, id)
                return 'Automation revoked'
              },
            )
          } else {
            confirm(
              'Run automation once?',
              scope(rule.destination) + '\n\n' + rule.instruction,
              'Run once',
              async () => {
                const result = await client.runAutomation(conversation, id)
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
