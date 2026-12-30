import { postWebhook } from './webhook.ts'
import { savedChannel } from '../store/notifications.ts'
import { channels } from '../runtime/orchestration/channels.ts'

// Only validated member IDs can generate mentions. Keep credentials and bot replies out of Run state.
const bots: Record<string, { hook: RegExp; id: RegExp; mention?: (id: string) => string }> = {
  feishu: {
    hook: /^https:\/\/open\.(?:feishu\.cn|larksuite\.com)\/open-apis\/bot\/v2\/hook\/[\w-]+$/,
    id: /^ou_[\w-]+$/,
    mention: (id) => '<at user_id="' + id + '">Reviewer</at>',
  },
  slack: {
    hook: /^https:\/\/hooks\.slack\.com\/services\/[\w-]+\/[\w-]+\/[\w-]+$/,
    id: /^[UW][A-Z0-9]+$/,
    mention: (id) => '<@' + id + '>',
  },
  telegram: {
    hook: /^https:\/\/api\.telegram\.org\/bot\d+:[\w-]+\/sendMessage\?chat_id=(?:-?\d+|@[a-zA-Z][\w]{4,31})$/,
    id: /^[a-zA-Z]\w{4,31}$/,
    mention: (id) => '@' + id,
  },
  dingtalk: { hook: /^https:\/\/oapi\.dingtalk\.com\/robot\/send\?access_token=[\w-]+$/, id: /^[\w.-]+$/ },
  wecom: { hook: /^https:\/\/qyapi\.weixin\.qq\.com\/cgi-bin\/webhook\/send\?key=[\w-]+$/, id: /^[\w.-]+$/ },
}

export const validAlias = (name: string) =>
  /^[\p{L}\p{M}\p{N}_. -]{1,100}$/u.test(name) && !['all', 'none', 'default'].includes(name.toLowerCase())
export const validMember = (channel: string, id: string) =>
  Object.hasOwn(bots, channel) && id.length <= 200 && bots[channel].id.test(id)
export const validGroup = (channel: string, url: string) => Object.hasOwn(bots, channel) && bots[channel].hook.test(url)

export function groupOverride(channel: string, env = process.env) {
  const key = 'FLEET_' + channel.toUpperCase()
  return env[key + '_WEBHOOK'] !== undefined || env[key + '_MEMBERS'] !== undefined
}

export function prepareGroup(channel: string, aliases: string[], text: string, env = process.env) {
  const bot = bots[channel],
    payload = channels[channel]?.payload
  if (!bot || !payload) throw Error('Unsupported PR channel')
  const key = 'FLEET_' + channel.toUpperCase()
  const override = groupOverride(channel, env)
  const saved = override ? undefined : savedChannel(channel)
  if (saved?.locked) throw Error('Notification credential unavailable')
  if (!override && !saved?.configured) throw Error('Set up ' + channel + ' in /notify → Channels')
  const hook = saved?.target ?? env[key + '_WEBHOOK']
  if (!hook || !bot.hook.test(hook)) throw Error('Check ' + key + '_WEBHOOK')
  const ids = new Set<string>()
  try {
    const members = saved?.members ?? JSON.parse(env[key + '_MEMBERS'] ?? '{}')
    if (!members || typeof members !== 'object' || Array.isArray(members) || !aliases.length) throw Error()
    for (const name of aliases) {
      const id = members[name]
      if (!Object.hasOwn(members, name) || typeof id !== 'string' || !bot.id.test(id)) throw Error()
      ids.add(id)
    }
  } catch {
    throw Error(
      saved
        ? 'Check names in /notify → Channels → ' + channel + ' → Contacts'
        : 'Check aliases and ' + key + '_MEMBERS',
    )
  }
  const recipients = [...ids]
  const prefix = bot.mention ? recipients.map(bot.mention).join(' ') + '\n' : ''
  const body = JSON.stringify(payload(prefix + text, new URL(hook), recipients))
  return async (post = fetch) => {
    if (saved) {
      const current = savedChannel(channel)
      if (current?.revision !== saved.revision || current.target !== hook) return 'failed: channel changed'
    }
    return postWebhook(channel, hook, body, post)
  }
}
