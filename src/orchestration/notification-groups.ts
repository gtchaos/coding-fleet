import { postWebhook } from '../integrations/webhook.ts'
import { need } from '../governance/git.ts'
import { groupChannels, groupOverride, validGroup, validAlias, validMember } from '../integrations/pr-message.ts'
import {
  beginDelivery,
  finishDelivery,
  saveGroup,
  writeGroup,
  saveMember,
  savedGroup,
  groupDirectory,
  deliveryHistory,
} from '../store/notifications.ts'
import { saveCredential } from '../store/notification-credentials.ts'
import { savedChannel, channelState, setEnabled, enabledChannels, update } from '../store/settings.ts'
import { testChannel } from './notify.ts'
import { channels, channelName } from './channels.ts'

export function notificationDetails() {
  const groups = groupDirectory()
  return {
    history: deliveryHistory(),
    destinations: Object.keys(channels)
      .filter((name) => name !== 'off')
      .map((channel) => {
        const { target, ...state } = savedChannel(channel)
        return { ...state, canMention: !!state.revision || validGroup(channel, target) }
      }),
    groups: groupChannels.map((channel) => {
      const group = groups.find((g) => g.channel === channel)
      return {
        channel,
        override: groupOverride(channel),
        revision: group?.revision ?? '',
        aliases: group?.aliases ?? [],
      }
    }),
  }
}

export async function configureGroup(words: string[]) {
  need(!process.env.FLEET_ROLE, 'Only the user can change notifications')
  const [action, channel, revision, value, id] = words
  need(groupChannels.includes(channel), 'Unknown PR group')
  if (action === 'save-group') {
    need(!!value && validGroup(channel, value), 'Use a valid ' + channel + ' group webhook')
    saveGroup(channel, value, revision)
    return 'Saved chat group · ' + channel
  }
  if (action === 'remove-group') {
    need(!!revision, 'Select a saved group')
    saveGroup(channel, '', revision)
    return 'Removed chat group · ' + channel
  }
  if (action === 'test-group') {
    const group = savedGroup(channel)
    need(group && group.revision === revision, 'PR group changed · reopen /notify')
    need(validGroup(channel, group.hook), 'Invalid PR group')
    const payload = channels[channel].payload!('Fleet · PR group test', new URL(group.hook))
    const receipt = beginDelivery(channel, 'PR test', () =>
      need(savedGroup(channel)?.revision === revision, 'PR group changed · reopen /notify'),
    )
    const outcome = await postWebhook(channel, group.hook, JSON.stringify(payload))
    finishDelivery(receipt, outcome)
    return 'Group test · ' + channel + ' · ' + outcome
  }
  need(action === 'save-member' || action === 'remove-member', 'Unknown group action')
  need(!!value && validAlias(value) && value.trim() === value, 'Use a name without @ or commas')
  if (action === 'save-member') need(!!id && validMember(channel, id), 'Invalid ' + channel + ' member ID')
  saveMember(channel, revision, value, action === 'save-member' ? id : undefined)
  return (action === 'save-member' ? 'Saved contact · ' : 'Removed contact · ') + value
}

export async function configureChannel(words: string[], key: string) {
  need(!process.env.FLEET_ROLE, 'Only the user can change notifications')
  const [action, name, value] = words
  const channel = channelName(name)
  need(channel !== 'off', 'Choose a channel')
  if (action === 'test') return testChannel(channel, key)
  const definition = channels[channel]
  return update((s, db) => {
    const state = channelState(db, channel)
    need(key === state.key, 'Destination changed · reopen /notify')
    const enabled = enabledChannels(s.notify)
    const disable = () =>
      setEnabled(
        s,
        enabled.filter((n) => n !== channel),
      )
    if (action === 'enable') {
      need(state.configured && !state.locked, 'Configure this channel first')
      if (!state.enabled) setEnabled(s, [...enabled, channel])
      return 'Enabled alerts · ' + channel
    }
    if (action === 'disable') {
      disable()
      return 'Disabled alerts · ' + channel
    }
    need(!!definition.needs, 'This channel needs no setup')
    if (action === 'share') {
      need(!state.revision && validGroup(channel, state.target), 'Check the bot URL')
      writeGroup(db, channel, state.target, '')
      saveCredential(db, 'alert:' + channel, '')
      return 'PR requests enabled · ' + channel + ' · Add contacts in Channels'
    }
    if (action === 'remove') {
      disable()
      saveCredential(db, 'alert:' + channel, '')
      if (state.revision) writeGroup(db, channel, '', state.revision)
      return 'Removed channel · ' + channel
    }
    need(
      action === 'save' && !!value?.trim() && (definition.accepts?.(value) ?? true),
      'Check the ' + channel + ' destination',
    )
    if (state.separate || !validGroup(channel, value)) {
      need(state.separate || !state.revision, 'Use a valid ' + channel + ' bot URL to keep contacts')
      saveCredential(db, 'alert:' + channel, value)
    } else {
      writeGroup(db, channel, value, state.revision)
      saveCredential(db, 'alert:' + channel, '')
    }
    return 'Saved channel · ' + channel + (state.enabled ? '' : ' · Alerts off')
  })
}
