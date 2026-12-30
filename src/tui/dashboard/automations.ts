import type { AutomationDestination } from '../../store/db/conversations.ts'
import type { conversationClient } from '../../runtime/rpc/conversation.ts'
import { clean } from '../format.ts'
import type { Host } from './host.ts'

type Controls = Pick<Host, 'show' | 'draw'> & {
  confirm(title: string, detail: string, label: string, send: () => Promise<string>): void
  current(): boolean
  check(): void
}

export async function automationMenu(
  client: ReturnType<typeof conversationClient>,
  conversation: string,
  title: string,
  instruction: string,
  { show, draw, confirm, current, check }: Controls,
) {
  function scope(destination: AutomationDestination) {
    return destination === 'new'
      ? 'New chat each time · Fresh Claude session, no chat history. Claude can read project files. The reply stays in the new chat. No edits or publication.'
      : 'This chat · ' +
          clean(title) +
          '\nClaude can use the full session and read project files. The reply stays here. No edits or publication.'
  }
  if (instruction) {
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
  const rules = await client.automations(conversation)
  if (!current()) return
  check()
  if (!rules.length) throw Error('No rules here. Use /automation INSTRUCTION to save one.')
  show({
    id: 'automations-' + conversation,
    title: 'Manual automations',
    hint: 'Enter choose · Esc cancel',
    requireEnter: true,
    items: rules.map((rule) => ({
      value: rule.id,
      label: (rule.destination === 'new' ? 'New chat · ' : 'This chat · ') + clean(rule.instruction),
      description: rule.latest
        ? 'Last · ' + rule.latest.phase + (rule.destination === 'new' ? ' · ' + rule.latest.conversation.slice(-8) : '')
        : 'Never run',
    })),
    pick: (id) => {
      check()
      const rule = rules.find((item) => item.id === id)!
      show({
        id: 'automation-' + id,
        title: 'Manual automation',
        hint: 'Enter review · Esc cancel',
        requireEnter: true,
        items: [
          {
            value: 'run',
            label: 'Run once',
            description: rule.destination === 'new' ? 'Start a new chat' : 'Queue a reply in this chat',
          },
          { value: 'revoke', label: 'Revoke rule', description: 'Cancel waiting occurrences' },
        ],
        pick: (action) => {
          check()
          if (action === 'revoke') {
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
