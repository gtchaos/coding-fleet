import { channels } from '../orchestration/channels.ts'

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

export function prepareGroup(channel: string, aliases: string[], text: string, env = process.env) {
  const bot = bots[channel],
    payload = channels[channel]?.payload
  if (!bot || !payload) throw Error('Unsupported PR channel')
  const key = 'FLEET_' + channel.toUpperCase()
  const hook = env[key + '_WEBHOOK']
  if (!hook || !bot.hook.test(hook)) throw Error('Check ' + key + '_WEBHOOK')
  const ids = new Set<string>()
  try {
    const members = JSON.parse(env[key + '_MEMBERS'] ?? '{}')
    if (!members || typeof members !== 'object' || Array.isArray(members) || !aliases.length) throw Error()
    for (const name of aliases) {
      const id = members[name]
      if (!Object.hasOwn(members, name) || typeof id !== 'string' || !bot.id.test(id)) throw Error()
      ids.add(id)
    }
  } catch {
    throw Error('Check aliases and ' + key + '_MEMBERS')
  }
  const recipients = [...ids]
  const prefix = bot.mention ? recipients.map(bot.mention).join(' ') + '\n' : ''
  const body = JSON.stringify(payload(prefix + text, new URL(hook), recipients))
  return async (post = fetch) => {
    try {
      const response = await post(hook, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
        headers: { 'content-type': 'application/json' },
        body,
      })
      if (!response.ok) return response.status >= 500 ? 'unconfirmed' : 'failed: HTTP rejection'
      if (channel === 'slack') return (await response.text()).trim() === 'ok' ? 'sent' : 'unconfirmed'
      const result = await response.json()
      if (channel === 'telegram')
        return result?.ok === true ? 'sent' : result?.ok === false ? 'failed: bot rejected message' : 'unconfirmed'
      const code = channel === 'feishu' ? (result?.code ?? result?.StatusCode) : result?.errcode
      if (typeof code === 'number') return code === 0 ? 'sent' : 'failed: bot rejected message'
    } catch {
      // Delivery may have succeeded. Never retry or print transport errors.
    }
    return 'unconfirmed'
  }
}
