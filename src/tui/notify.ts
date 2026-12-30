import type { notificationDetails } from '../runtime/orchestration/notification-settings.ts'
import { channels } from '../runtime/orchestration/channels.ts'
import { events } from '../runtime/orchestration/notify.ts'
import { confirmAction } from './agent-controls.ts'
import type { Choice } from './chat.ts'
import { clean } from './format.ts'

type Show = (menu: Choice) => void
type Run = (words: string[], revision?: string) => void
const hint = '↑↓ choose · Enter select · Esc cancel'

const eventLabels: Record<string, string> = {
  decision: 'A decision is needed',
  blocked: 'The leader is blocked',
  done: 'A worker finishes or fails',
  waiting: 'An agent is waiting for you',
  delivery: 'PR follow-up ends',
}

function chooseEvents(show: Show, run: Run, selected: string[]) {
  const enabled = new Set(selected)
  const names = Object.keys(events)
  function draw(current?: string) {
    const chosen = names.filter((name) => enabled.has(name))
    show({
      id: 'notify-events-' + chosen.join(','),
      title: 'Notify me when…',
      detail: chosen.length ? 'Changes apply when you save.' : 'Choose at least one event or turn off notifications.',
      hint: '↑↓ choose · Enter toggle or save · Esc discard',
      current,
      items: [
        ...names.map((name) => ({
          value: name,
          label: (enabled.has(name) ? '[x] ' : '[ ] ') + (eventLabels[name] ?? name),
        })),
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

export type NotificationView = ReturnType<typeof notificationDetails>
type Channel = NotificationView['destinations'][number]

function channelStatus(d: Channel) {
  if (d.locked) return 'Credential unavailable'
  if (d.enabled) return 'Enabled'
  return d.configured ? 'Disabled' : 'Not configured'
}

function channelHelp(d: Channel) {
  if (d.locked) return 'Restore notify.key or remove this channel.'
  if (!d.configured) return 'Save a destination first. Enable automatic alerts when ready.'
  return d.enabled ? 'Automatic alerts are on.' : 'Automatic alerts are off. You can test without enabling them.'
}

export function notificationPicker(show: Show, run: Run, active: NotificationView) {
  const saved =
    active.destinations
      .filter((d) => d.enabled)
      .map((d) => d.channel)
      .join(', ') || 'off'
  const override = active.override
  const detail = [active.events.length + ' of ' + Object.keys(events).length + ' events enabled · All repositories']
  if (override) detail.push('FLEET_NOTIFY overrides saved alerts (' + saved + ') for this session.')
  show({
    id: 'notify',
    title: 'Notifications · ' + (override ? override + ' (FLEET_NOTIFY)' : saved),
    detail: detail.join('\n'),
    hint,
    explain: true,
    requireEnter: true,
    items: [
      { value: 'channels', label: 'Channels', description: 'Set up, test or pause alerts' },
      { value: 'events', label: 'Events', description: 'Choose when to be notified' },
      { value: 'history', label: 'History', description: 'Check which messages were sent' },
    ],
    pick(action) {
      if (action === 'history') return showHistory(show, active.history)
      if (action === 'events') return chooseEvents(show, run, active.events)
      show({
        id: 'notify-channels',
        title: 'Channels',
        search: 'Search channels',
        hint,
        detail: override
          ? 'FLEET_NOTIFY overrides automatic alerts. Tests use saved settings.'
          : 'Enable alerts on any number of channels.',
        items: active.destinations.map((d) => ({
          value: d.channel,
          label: d.channel + ' · ' + channelStatus(d),
        })),
        pick(name) {
          channelMenu(show, run, active.destinations.find((d) => d.channel === name)!)
        },
      })
    },
  })
}

function channelMenu(show: Show, run: Run, d: Channel) {
  const { channel, configured, enabled, locked, revision } = d
  const definition = channels[channel]
  const url = definition.needs === 'URL'
  const field = url ? (channel === 'telegram' ? 'Bot URL' : 'Webhook URL') : 'Command'
  const action = (name: string, ...args: string[]) => run([name, channel, ...args], revision)
  const details = [channelHelp(d)]
  if (d.override) details.push('Environment settings override PR requests.')
  show({
    id: 'notify-channel-' + channel,
    title: 'Channels · ' + channel,
    detail: details.join('\n'),
    hint,
    explain: true,
    requireEnter: true,
    items: [
      ...(definition.needs
        ? [
            {
              value: 'save',
              label: field,
              description: url ? 'Set where messages go' : 'Set a trusted local script',
            },
          ]
        : []),
      ...(d.canMention ? [{ value: 'contacts', label: 'Contacts', description: 'Choose who you can @mention' }] : []),
      ...(configured && !locked
        ? [
            {
              value: 'test',
              label: 'Send test',
              description: url ? 'Test without mentioning anyone' : 'Send a test notification',
            },
          ]
        : []),
      ...(configured && (!locked || enabled)
        ? [
            {
              value: 'toggle',
              label: enabled ? 'Disable' : 'Enable',
              description: enabled ? 'Pause automatic alerts' : 'Receive automatic alerts',
            },
          ]
        : []),
      ...(definition.needs && configured
        ? [{ value: 'remove', label: 'Remove', description: 'Delete settings and contacts' }]
        : []),
    ],
    pick(value) {
      if (value === 'toggle') return action(enabled ? 'disable' : 'enable')
      if (value === 'test') return action('test')
      if (value === 'contacts') return chooseMember(show, run, d)
      if (value === 'remove')
        return confirmAction(
          show,
          'Remove ' + channel + '?',
          'Deletes saved destinations and contacts and stops automatic alerts.',
          'Remove',
          () => action('remove'),
        )
      show({
        id: 'notify-target',
        title: channel + ' · ' + field,
        detail: url ? definition.summary : 'Only use a trusted command. Fleet runs it with sh -c for each alert.',
        initial: '',
        masked: url,
        placeholder: url ? 'Paste URL · input hidden' : '/absolute/path/to/notify.sh',
        hint: 'Enter save · Esc cancel',
        items: [],
        pick(input) {
          const save = () => action('save', input.trim())
          if (configured)
            return confirmAction(
              show,
              'Replace the ' + channel + ' destination?',
              d.canMention
                ? 'PR requests and alerts will use the new URL.'
                : 'Future alerts will use the new destination.',
              'Replace',
              save,
            )
          save()
        },
      })
    },
  })
}

function chooseMember(show: Show, run: Run, g: Channel) {
  const { channel, revision, aliases } = g
  const examples: Record<string, string> = {
    feishu: 'Open ID · ou_…',
    slack: 'Member ID · U…',
    telegram: 'Username without @',
    dingtalk: 'User ID',
    wecom: 'User ID',
  }
  function edit(alias: string) {
    show({
      id: 'notify-member-id',
      title: channel + ' · ' + clean(alias),
      detail: examples[channel],
      initial: '',
      masked: true,
      placeholder: 'Paste member ID · input hidden',
      hint: 'Enter save · Esc cancel',
      items: [],
      pick(value) {
        run(['save-member', channel, alias, value.trim()], revision)
      },
    })
  }
  show({
    id: 'notify-members-' + channel,
    title: channel + ' · Contacts',
    detail: 'Choose a name to replace its ID or remove it.',
    hint,
    search: 'Search contacts',
    items: [{ value: '+', label: 'Add contact' }, ...aliases.map((name) => ({ value: name, label: clean(name) }))],
    pick(name) {
      if (name === '+')
        return show({
          id: 'notify-alias',
          title: 'New contact · ' + channel,
          detail: 'Use the name you will mention in chat.',
          initial: '',
          placeholder: 'Name without @',
          hint: 'Enter continue · Esc cancel',
          items: [],
          pick(input) {
            const alias = input.trim()
            if (aliases.includes(alias)) throw Error('Contact already exists · choose the name to edit it')
            edit(alias)
          },
        })
      show({
        id: 'notify-member',
        title: channel + ' · ' + clean(name),
        hint,
        items: [
          { value: 'edit', label: 'Replace ID' },
          { value: 'remove', label: 'Remove contact' },
        ],
        pick(action) {
          if (action === 'edit') return edit(name)
          confirmAction(show, 'Remove ' + clean(name) + '?', channel + ' · Contacts', 'Remove', () =>
            run(['remove-member', channel, name], revision),
          )
        },
      })
    },
  })
}

function showHistory(show: Show, history: NotificationView['history']) {
  show({
    id: 'notify-history',
    title: 'Notification history',
    detail: 'Last 100 notifications · local time',
    hint: '↑↓ browse · Esc close',
    items: history.length
      ? history.map((row, i) => ({
          value: String(i),
          label: row.outcome + ' · ' + row.channel + ' · ' + row.kind,
          description: new Date(row.time).toLocaleString(),
        }))
      : [{ value: 'empty', label: 'No notifications yet' }],
    pick() {},
  })
}
