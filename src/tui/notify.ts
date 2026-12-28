import type { notificationDetails } from '../orchestration/notification-groups.ts'
import { channels } from '../orchestration/channels.ts'
import { type choice, events } from '../orchestration/notify.ts'
import { confirmAction } from './agent-controls.ts'
import type { Choice } from './chat.ts'
import { clean } from './format.ts'

type Show = (menu: Choice) => void
type Run = (words: string[], expected?: string, group?: boolean) => void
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

export type NotificationView = Omit<ReturnType<typeof choice>, 'target'> & ReturnType<typeof notificationDetails>
type Group = NotificationView['groups'][number]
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
  const override = active.source === 'FLEET_NOTIFY'
  const detail = [active.events.length + ' of ' + Object.keys(events).length + ' events enabled · All repositories']
  if (override) detail.push('FLEET_NOTIFY overrides saved alerts (' + saved + ') for this session.')
  show({
    id: 'notify',
    title: 'Notifications · ' + (override ? active.channel : saved) + ' (' + active.source + ')',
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
          channelMenu(
            show,
            run,
            active.destinations.find((d) => d.channel === name)!,
            active.groups.find((g) => g.channel === name),
          )
        },
      })
    },
  })
}

function channelMenu(show: Show, run: Run, d: Channel, g?: Group) {
  const { channel, configured, enabled, locked, separate, key } = d
  const definition = channels[channel]
  const url = definition.needs === 'URL'
  const field = url ? (channel === 'telegram' ? 'Bot URL' : 'Webhook URL') : 'Command'
  const action = (name: string, ...args: string[]) => run([name, channel, ...args], key)
  const details = [channelHelp(d)]
  if (g?.override) details.push('Environment settings override PR requests.')
  if (separate) details.push('PR requests use a separate saved URL.')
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
              description: separate
                ? 'Change the alert URL'
                : url
                  ? 'Set where messages go'
                  : 'Set a trusted local script',
            },
          ]
        : []),
      ...(g && d.canMention
        ? [{ value: 'contacts', label: 'Contacts', description: 'Choose who you can @mention' }]
        : []),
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
      ...(separate ? [{ value: 'pr', label: 'PR requests', description: 'Manage the separate PR address' }] : []),
      ...(definition.needs && configured
        ? [{ value: 'remove', label: 'Remove', description: 'Delete settings and contacts' }]
        : []),
    ],
    pick(value) {
      if (value === 'toggle') return action(enabled ? 'disable' : 'enable')
      if (value === 'test') return action('test')
      if (value === 'pr' && g) return separateRequests(show, run, g)
      if (value === 'contacts' && g) {
        if (!g.revision)
          return confirmAction(
            show,
            'Use this URL for PR requests?',
            'You can add contacts after saving.',
            'Use URL',
            () => action('share'),
          )
        return chooseMember(show, run, g)
      }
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
              separate
                ? 'Only automatic alerts will change.'
                : g?.revision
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

function separateRequests(show: Show, run: Run, g: Group) {
  const { channel, revision } = g
  const action = (name: string, ...args: string[]) => run([name, channel, revision, ...args], undefined, true)
  show({
    id: 'notify-pr',
    title: channel + ' · PR requests',
    detail: 'These requests use a different URL from automatic alerts.',
    hint,
    requireEnter: true,
    items: [
      { value: 'save', label: 'Replace URL' },
      { value: 'test', label: 'Send test' },
      { value: 'remove', label: 'Remove PR address' },
    ],
    pick(value) {
      if (value === 'test')
        return confirmAction(
          show,
          'Send a test to the saved ' + channel + ' group?',
          'No contacts will be mentioned.',
          'Send',
          () => action('test-group'),
        )
      if (value === 'remove')
        return confirmAction(
          show,
          'Remove ' + channel + ' group?',
          'Deletes the saved webhook and its contacts.',
          'Remove',
          () => action('remove-group'),
        )
      show({
        id: 'notify-group-url',
        title: channel + ' · PR requests',
        detail: 'Only for explicit PR requests. Use the group bot URL.',
        initial: '',
        masked: true,
        placeholder: 'Paste URL · input hidden',
        hint: 'Enter save · Esc cancel',
        items: [],
        pick(url) {
          const save = () => action('save-group', url.trim())
          if (revision)
            return confirmAction(
              show,
              'Replace the ' + channel + ' webhook?',
              'All saved contacts will use the new destination.',
              'Replace',
              save,
            )
          save()
        },
      })
    },
  })
}

function chooseMember(show: Show, run: Run, g: Group) {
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
        run(['save-member', channel, revision, alias, value.trim()], undefined, true)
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
            run(['remove-member', channel, revision, name], undefined, true),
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
