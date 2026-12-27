import { channels } from '../orchestration/channels.ts'
import { type choice, events } from '../orchestration/notify.ts'
import { confirmAction } from './agent-controls.ts'
import type { Choice } from './chat.ts'
import { clean } from './format.ts'

type Show = (menu: Choice) => void
type Run = (words: string[], expected?: string) => void
const hint = '↑↓ choose · Enter select · Esc cancel'

function chooseEvents(show: Show, run: Run, selected: string[]) {
  const enabled = new Set(selected)
  const names = Object.keys(events)
  function draw(current?: string) {
    const chosen = names.filter((name) => enabled.has(name))
    show({
      id: 'notify-events-' + chosen.join(','),
      title: 'Notification events',
      detail: chosen.length ? 'Changes apply when you save.' : 'Choose at least one event or turn off notifications.',
      hint: '↑↓ choose · Enter toggle or save · Esc discard',
      current,
      items: [
        ...names.map((name) => ({ value: name, label: (enabled.has(name) ? '[x] ' : '[ ] ') + name })),
        ...(chosen.length ? [{ value: 'save', label: 'Save events' }] : []),
      ],
      pick(name) {
        if (name === 'save') return run(['events', ...chosen])
        if (!enabled.delete(name)) enabled.add(name)
        draw(name)
      },
    })
  }
  draw()
}

function chooseChannel(show: Show, run: Run, saved: string, override: boolean) {
  show({
    id: 'notify-channel',
    title: 'Notification channel',
    detail: 'Saving replaces the destination for all repositories. Send a test separately.',
    current: saved,
    search: 'Search channels',
    hint,
    items: Object.entries(channels)
      .filter(([name]) => name !== 'off')
      .map(([name, channel]) => ({
        value: name,
        label: name + (name === saved ? (override ? ' · saved' : ' · current') : ''),
        description: channel.summary,
      })),
    pick(name) {
      const channel = channels[name]
      if (!channel.needs) return run([name])
      const url = channel.needs === 'URL'
      show({
        id: 'notify-target',
        title: name + ' · ' + channel.needs,
        detail: url ? channel.summary : 'Only use a trusted command. Fleet runs it with sh -c for each alert.',
        initial: '',
        masked: url,
        placeholder: url ? 'Paste URL · input hidden' : '/absolute/path/to/notify.sh',
        items: [],
        hint: 'Enter save · Esc cancel',
        pick: (target) => run([name, target.trim()]),
      })
    },
  })
}

export type NotificationView = Omit<ReturnType<typeof choice>, 'target'> & { key: string }
export function notificationPicker(show: Show, run: Run, active: NotificationView) {
  const override = active.source === 'FLEET_NOTIFY'
  const saved = active.savedChannel
  const detail = ['Events · ' + (active.events.join(', ') || 'none')]
  if (override) detail.push('FLEET_NOTIFY overrides the saved channel (' + clean(saved) + ') for this session.')
  show({
    id: 'notify',
    title: 'Notifications · ' + clean(active.channel) + ' (' + active.source + ')',
    detail: detail.join('\n'),
    hint,
    requireEnter: true,
    items: [
      { value: 'channel', label: 'Change channel', description: 'All repositories' },
      { value: 'events', label: 'Choose events' },
      ...(active.channel === 'off' ? [] : [{ value: 'test', label: 'Send test', description: active.channel }]),
      ...(saved === 'off'
        ? []
        : [{ value: 'off', label: override ? 'Turn off saved alerts' : 'Turn off notifications' }]),
    ],
    pick(action) {
      if (action === 'channel') return chooseChannel(show, run, saved, override)
      if (action === 'events') return chooseEvents(show, run, active.events)
      if (action === 'off')
        return confirmAction(
          show,
          'Turn off saved notifications?',
          'Removes the saved destination for all repositories.',
          'Turn off',
          () => run(['off']),
        )
      if (action === 'test') run(['test'], active.key)
    },
  })
}
