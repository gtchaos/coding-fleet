import { postWebhook } from '../integrations/webhook.ts'
import { need } from '../governance/git.ts'
import { groupChannels, groupOverride, validGroup, validAlias, validMember } from '../integrations/pr-message.ts'
import {
  beginDelivery,
  finishDelivery,
  saveGroup,
  saveMember,
  savedGroup,
  groupDirectory,
  deliveryHistory,
} from '../store/notifications.ts'
import { channels } from './channels.ts'

export function notificationDetails() {
  const groups = groupDirectory()
  return {
    history: deliveryHistory(),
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
