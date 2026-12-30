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
  const scope = [
    'This chat · ' + clean(title),
    'Claude can use the full session and read project files. The reply stays here. No edits or publication.',
  ].join('\n')
  if (instruction) {
    if (!current()) return
    confirm('Save manual automation?', scope + '\nSaving starts no turn.\n\n' + instruction, 'Save rule', async () => {
      await client.saveAutomation(conversation, instruction)
      return 'Rule saved · /automation to run'
    })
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
      label: clean(rule.instruction),
      description: rule.latest ? 'Last · ' + rule.latest.phase : 'Never run',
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
          { value: 'run', label: 'Run once', description: 'Queue a reply in this chat' },
          { value: 'revoke', label: 'Revoke rule', description: 'Cancel waiting occurrences' },
        ],
        pick: (action) => {
          check()
          if (action === 'revoke') {
            confirm(
              'Revoke automation?',
              rule.instruction + '\n\nWaiting turns are cancelled. A submitted turn can finish. Use Esc to stop it.',
              'Revoke rule',
              async () => {
                await client.revokeAutomation(conversation, id)
                return 'Automation revoked'
              },
            )
          } else {
            confirm('Run automation once?', scope + '\n\n' + rule.instruction, 'Run once', async () => {
              await client.runAutomation(conversation, id)
              return 'Automation queued'
            })
          }
        },
      })
      draw()
    },
  })
  draw()
}
