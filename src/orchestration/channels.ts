import { fileURLToPath } from 'node:url'

// The ways a notification can reach a person. This file depends on nothing else in Fleet, so help and the
// dashboard can list the channels without loading the rest. A new channel is one entry in the table.
export interface Notice {
  title: string
  body: string
}
interface Delivery {
  command: string
  args: string[]
  env?: Record<string, string>
}
interface Channel {
  summary: string
  /** What the channel needs to know, as shown in help. Absent when it needs nothing. */
  needs?: string
  accepts?: (target: string) => boolean
  payload?: (text: string, url: URL, ids?: string[]) => unknown
  /** The program to run. The text travels as arguments or variables and is never part of a command line. */
  deliver: (notice: Notice, target: string) => Delivery | undefined
}
export const address = (target: string) => /^https?:\/\/\S+$/.test(target) && URL.canParse(target)
/** A chat service's bot address: the notice becomes the JSON body that service expects. The body can use what
 *  the address carries, and `accepts` can ask more of the address than being one. */
const webhook = (summary: string, body: NonNullable<Channel['payload']>, accepts = address): Channel => ({
  summary,
  needs: 'URL',
  accepts,
  payload: body,
  deliver: (notice, target) => ({
    command: process.execPath,
    args: [fileURLToPath(new URL('./webhook.ts', import.meta.url))],
    // Node reaches a service through HTTPS_PROXY only when asked to. Some of these services need one.
    env: {
      FLEET_WEBHOOK_URL: target,
      FLEET_WEBHOOK_BODY: JSON.stringify(body(notice.title + '\n' + notice.body, new URL(target))),
      NODE_USE_ENV_PROXY: '1',
    },
  }),
})
const chat = (target: string) => address(target) && !!new URL(target).searchParams.get('chat_id')
export const channels: Record<string, Channel> = {
  desktop: {
    summary: 'Desktop notifications',
    deliver: ({ title, body }) =>
      process.platform === 'darwin'
        ? {
            command: 'osascript',
            args: [
              '-e',
              'on run argv',
              '-e',
              'display notification (item 2 of argv) with title (item 1 of argv)',
              '-e',
              'end run',
              title,
              body,
            ],
          }
        : { command: 'notify-send', args: ['--', title, body] },
  },
  feishu: webhook('A Feishu or Lark bot webhook', (text) => ({ msg_type: 'text', content: { text } })),
  dingtalk: webhook('A DingTalk robot webhook', (text, _, ids) => ({
    msgtype: 'text',
    text: { content: text },
    ...(ids && { at: { atUserIds: ids, isAtAll: false } }),
  })),
  wecom: webhook('A WeCom (WeChat Work) group robot webhook', (text, _, ids) => ({
    msgtype: 'text',
    text: { content: text, ...(ids && { mentioned_list: ids }) },
  })),
  slack: webhook('A Slack incoming webhook', (text) => ({ text })),
  // A Telegram bot has no webhook of its own. Its sendMessage method takes the chat to write to.
  telegram: webhook(
    'A Telegram bot: https://api.telegram.org/botTOKEN/sendMessage?chat_id=ID',
    (text, url) => ({ chat_id: url.searchParams.get('chat_id'), text }),
    chat,
  ),
  command: {
    summary: 'A shell command that reads FLEET_NOTIFY_TITLE and FLEET_NOTIFY_BODY',
    needs: 'COMMAND',
    deliver: (_, target) => ({ command: 'sh', args: ['-c', target] }),
  },
  off: { summary: 'Nothing is sent', deliver: () => undefined },
}

export function channelName(value?: string) {
  if (!value || !Object.hasOwn(channels, value)) throw Error('Channels: ' + Object.keys(channels).join(', '))
  return value
}
