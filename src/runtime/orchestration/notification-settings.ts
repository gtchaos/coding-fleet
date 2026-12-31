import { need } from '../../governance/git.ts'
import { groupOverride, validGroup, validAlias, validMember } from '../../integrations/pr-message.ts'
import {
  channelList,
  savedChannel,
  changeChannel,
  pauseAll,
  enabledChannels,
  deliveryHistory,
} from '../../store/notifications.ts'
import { update } from '../../store/settings.ts'
import { channels, channelName } from '../../integrations/channels.ts'
import { alertEvents, events, sessionOverride, testChannel } from './notify.ts'

export function notificationDetails() {
  return {
    override: sessionOverride()?.channel,
    events: alertEvents(),
    history: deliveryHistory(),
    destinations: channelList(Object.keys(channels).filter((name) => name !== 'off')).map(
      ({ target, members, ...state }) => ({
        ...state,
        aliases: Object.keys(members),
        canMention: validGroup(state.channel, target),
        override: groupOverride(state.channel),
      }),
    ),
  }
}

function describe() {
  const override = sessionOverride()
  const active = override ? override.channel + ' (FLEET_NOTIFY)' : enabledChannels().join(', ') || 'off'
  return 'Notifications: ' + active + ' · events: ' + alertEvents().join(', ')
}

export async function configure(
  words: string[],
  { chat, revision }: { chat?: boolean; revision?: string } = {},
): Promise<string> {
  const [first, ...rest] = words
  if (!first) return describe()
  need(!process.env.FLEET_ROLE, 'Only the user can change notifications')
  need(
    !rest.some((word) => word === '--channel' || word.startsWith('--channel=')),
    'Specify one channel before its destination',
  )
  if (first === 'off') {
    need(!rest.length, 'Use: notify off')
    pauseAll()
    return describe()
  }
  if (first === 'events') {
    const chosen = rest
      .join(',')
      .split(',')
      .map((name) => name.trim())
      .filter(Boolean)
    need(
      chosen.length && chosen.every((name) => Object.hasOwn(events, name)),
      'Events: ' + Object.keys(events).join(', '),
    )
    update((s) => {
      s.notify = { events: [...new Set(chosen)] }
    })
    return chat ? 'Saved events · ' + chosen.join(', ') : describe()
  }
  const explicit = ['enable', 'disable', 'test', 'save', 'remove', 'save-member', 'remove-member'].includes(first)
  const action = explicit ? first : 'save'
  const channel = channelName(explicit || first === '--channel' ? rest.shift() : first.replace(/^--channel=/, ''))
  need(channel !== 'off', 'Choose a channel')
  const state = savedChannel(channel)
  need(revision === undefined || revision === state.revision, 'Destination changed · reopen /notify')
  const expected = state.revision
  if (action === 'save') {
    const definition = channels[channel]
    need(definition.needs, 'Use: notify enable ' + channel)
    const target = rest.join(' ').trim()
    need(
      target && (definition.accepts?.(target) ?? true),
      'Use: notify --channel=' + channel + ' ' + definition.needs + ' · ' + definition.summary,
    )
    need(
      !Object.keys(state.members).length || validGroup(channel, target),
      'Use a supported bot URL for saved contacts',
    )
    changeChannel(channel, expected, { action, target })
    return 'Saved channel · ' + channel + (state.enabled ? '' : ' · Alerts off')
  }
  if (action === 'save-member' || action === 'remove-member') {
    const [alias, id] = rest
    need(validGroup(channel, state.target), 'Use a valid ' + channel + ' bot URL')
    need(!!alias && validAlias(alias) && alias === alias.trim(), 'Use a name without @ or commas')
    if (action === 'save-member') need(!!id && validMember(channel, id), 'Invalid ' + channel + ' member ID')
    changeChannel(channel, expected, { action: 'contact', alias, id: action === 'save-member' ? id : undefined })
    return (action === 'save-member' ? 'Saved contact · ' : 'Removed contact · ') + alias
  }
  need(!rest.length, 'Choose one channel')
  if (action === 'test') {
    need(state.configured && !state.locked, 'Configure this channel first')
    return testChannel(state, expected)
  }
  need(action === 'enable' || action === 'disable' || action === 'remove', 'Unknown channel action')
  changeChannel(channel, expected, { action })
  if (action === 'remove') return 'Removed channel · ' + channel
  return (action === 'enable' ? 'Enabled' : 'Disabled') + ' alerts · ' + channel
}
