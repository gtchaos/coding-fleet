import type { notificationDetails } from '../orchestration/notification-groups.ts'
import { channels } from '../orchestration/channels.ts'
import { type choice, events } from '../orchestration/notify.ts'
import { confirmAction } from './agent-controls.ts'
import type { Choice } from './chat.ts'
import { clean } from './format.ts'

type Show = (menu: Choice) => void
type Run = (words: string[], expected?: string, group?: boolean) => void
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

export type NotificationView = Omit<ReturnType<typeof choice>, 'target'> & { key: string } & ReturnType<
    typeof notificationDetails
  >
export function notificationPicker(show: Show, run: Run, active: NotificationView) {
  const override = active.source === 'FLEET_NOTIFY'
  const saved = active.savedChannel
  const detail = ['Events · ' + (active.events.join(', ') || 'none')]
  if (active.locked) detail.push('Credential unavailable · restore notify.key or turn off alerts and configure again.')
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
      ...(active.channel === 'off' || active.locked
        ? []
        : [{ value: 'test', label: 'Send test', description: active.channel }]),
      ...(saved === 'off'
        ? []
        : [{ value: 'off', label: override ? 'Turn off saved alerts' : 'Turn off notifications' }]),
      { value: 'groups', label: 'PR groups', description: active.groups.filter((g) => g.revision).length + ' saved' },
      {
        value: 'members',
        label: 'Members',
        description: active.groups.reduce((n, g) => n + g.aliases.length, 0) + ' aliases',
      },
      { value: 'history', label: 'Delivery history', description: active.history.length + ' recent' },
    ],
    pick(action) {
      if (action === 'groups' || action === 'members')
        return chooseGroup(show, run, active.groups, action === 'members')
      if (action === 'history') return showHistory(show, active.history)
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

type Group = NotificationView['groups'][number]
function chooseGroup(show: Show, run: Run, groups: Group[], members: boolean) {
  show({
    id: 'notify-groups',
    title: members ? 'Members by PR group' : 'PR groups',
    detail: 'Separate from Run alerts. Environment overrides apply to PR requests.',
    hint,
    items: groups.map((g) => ({
      value: g.channel,
      label: g.channel,
      description: (g.revision ? g.aliases.length + ' members' : 'Set up') + (g.override ? ' · env override' : ''),
    })),
    pick(channel) {
      const g = groups.find((item) => item.channel === channel)!
      if (members && g.revision) return chooseMember(show, run, g)
      groupMenu(show, run, g)
    },
  })
}

function groupMenu(show: Show, run: Run, g: Group) {
  const { channel, revision } = g
  const action = (name: string, ...args: string[]) => run([name, channel, revision, ...args], undefined, true)
  show({
    id: 'notify-group-' + channel,
    title: 'PR group · ' + channel,
    detail: g.override
      ? 'Environment overrides PR requests. Tests use the saved webhook.'
      : 'Saving does not send a message. Configure members after saving.',
    hint,
    requireEnter: true,
    items: [
      { value: 'save', label: revision ? 'Replace webhook' : 'Set webhook' },
      ...(revision
        ? [
            { value: 'members', label: 'Manage members' },
            { value: 'test', label: 'Send group test' },
            { value: 'remove', label: 'Remove group' },
          ]
        : []),
    ],
    pick(value) {
      if (value === 'members') return chooseMember(show, run, g)
      if (value === 'test')
        return confirmAction(
          show,
          'Send a test to the saved ' + channel + ' group?',
          'No members will be mentioned.',
          'Send',
          () => action('test-group'),
        )
      if (value === 'remove')
        return confirmAction(
          show,
          'Remove ' + channel + ' group?',
          'Deletes the saved webhook and its member aliases.',
          'Remove',
          () => action('remove-group'),
        )
      show({
        id: 'notify-group-url',
        title: channel + ' · PR webhook',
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
              'All saved aliases will use the new destination.',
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
    title: channel + ' · Members',
    detail: 'Choose a name to replace its ID or remove it.',
    hint,
    search: 'Search members',
    items: [{ value: '+', label: 'Add member' }, ...aliases.map((name) => ({ value: name, label: clean(name) }))],
    pick(name) {
      if (name === '+')
        return show({
          id: 'notify-alias',
          title: 'New member · ' + channel,
          detail: 'Use the name you will mention in chat.',
          initial: '',
          placeholder: 'Name without @',
          hint: 'Enter continue · Esc cancel',
          items: [],
          pick(input) {
            const alias = input.trim()
            if (aliases.includes(alias)) throw Error('Member already exists · choose the name to edit it')
            edit(alias)
          },
        })
      show({
        id: 'notify-member',
        title: channel + ' · ' + clean(name),
        hint,
        items: [
          { value: 'edit', label: 'Replace member ID' },
          { value: 'remove', label: 'Remove member' },
        ],
        pick(action) {
          if (action === 'edit') return edit(name)
          confirmAction(show, 'Remove ' + clean(name) + '?', channel + ' · PR group', 'Remove', () =>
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
    title: 'Delivery history',
    detail: 'Latest 100 attempts · local time',
    hint: '↑↓ browse · Esc close',
    items: history.length
      ? history.map((row, i) => ({
          value: String(i),
          label: row.outcome + ' · ' + row.channel + ' · ' + row.kind,
          description: new Date(row.time).toLocaleString(),
        }))
      : [{ value: 'empty', label: 'No deliveries yet' }],
    pick() {},
  })
}
