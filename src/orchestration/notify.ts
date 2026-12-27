import { spawn } from 'node:child_process'
import type { Fleet, Message } from '../types.ts'
import { need } from '../governance/git.ts'
import { onChange } from '../store/store.ts'
import { quiet } from '../store/rules.ts'
import { watched } from '../store/presence.ts'
import { settings, update } from '../store/settings.ts'
import { cleanEnv } from '../agents/agents.ts'
import { address, channels, channelName, type Notice } from './channels.ts'

// Tells a person who is not looking at a Run what happened to it. Two tables, each open to new entries:
// events here say what is worth telling, channels.ts says how it is delivered. The user's settings pick from both.
type Event = (before: Fleet, after: Fleet) => Notice | undefined

const added = (before: Fleet, after: Fleet): Message[] => (after.mail ?? []).slice(before.mail?.length ?? 0)
const toUser = (before: Fleet, after: Fleet) => added(before, after).filter((m) => m.to === 'user')
/** Most urgent first. One change to a Run yields at most one notification: the first event that applies. */
export const events: Record<string, Event> = {
  decision(before, after) {
    const gate = toUser(before, after).find((m) => m.kind === 'decision_gate')
    // Permission previews may contain private PR links or commands. The alert destination can be another group.
    if (!gate) return
    const body = gate.permission ? 'Review the pending permission in Fleet.' : gate.body
    return { title: after.name + ' needs your decision', body: gate.from + ': ' + body }
  },
  blocked(before, after) {
    const reason = after.leader?.error
    if (after.leader?.state !== 'blocked' || before.leader?.state === 'blocked' || reason === 'user_stopped') return
    return { title: after.name + ' stopped', body: 'The leader is blocked' + (reason ? ': ' + reason : '') + '.' }
  },
  done(before, after) {
    const report = added(before, after).find((m) => m.kind === 'worker_done')
    return (
      report && {
        title: after.name + ': ' + report.from + (report.outcome === 'succeeded' ? ' finished' : ' failed'),
        body: report.body,
      }
    )
  },
  // A reply is news only when nothing else is in progress. Until then the Run is still working.
  waiting(before, after) {
    const last = toUser(before, after).at(-1)
    return last && !last.permission && quiet(after)
      ? { title: after.name + ' is waiting for you', body: last.from + ': ' + last.body }
      : undefined
  },
  delivery(before, after) {
    const f = after.follow
    if (!f || f.phase === before.follow?.phase || !['failed', 'exhausted', 'closed', 'merged'].includes(f.phase)) return
    return {
      title: after.name + ' · PR ' + f.phase,
      body: f.url + ' · ' + f.rounds.length + ' repair rounds. See fleet status.',
    }
  },
}
export function news(before: Fleet, after: Fleet, chosen = Object.keys(events)) {
  for (const [name, event] of Object.entries(events)) {
    const notice = chosen.includes(name) ? event(before, after) : undefined
    if (notice) return notice
  }
}

export interface Destination {
  channel: string
  target: string
}
interface Choice extends Destination {
  events: string[]
  source: string
  savedChannel: string
}
/** What is in force: the user's saved settings, unless FLEET_NOTIFY sets the channel for this shell.
 *  FLEET_NOTIFY is `channel`, `channel:target`, or a bare shell command. */
export function choice(): Choice {
  const saved = settings().notify,
    env = process.env.FLEET_NOTIFY
  const chosen = saved?.events?.filter((name) => Object.hasOwn(events, name)) ?? Object.keys(events)
  const savedChannel = saved?.channel ?? 'desktop'
  if (!env)
    return {
      channel: savedChannel,
      savedChannel,
      target: saved?.target ?? '',
      events: chosen,
      source: saved ? 'saved' : 'default',
    }
  const at = env.indexOf(':'),
    name = at < 0 ? env : env.slice(0, at)
  const override = Object.hasOwn(channels, name)
    ? { channel: name, target: at < 0 ? '' : env.slice(at + 1) }
    : { channel: 'command', target: env }
  return { ...override, events: chosen, source: 'FLEET_NOTIFY', savedChannel }
}

const line = (text: string, max: number) => {
  const flat = text.replace(/[\x00-\x1f\x7f]+/g, ' ').trim()
  return flat.length > max ? flat.slice(0, max - 1) + '…' : flat
}
function start(notice: Notice, run: string, repo: string, wait: boolean, destination: Destination = choice()) {
  // Every notification names its sender. A chat bot that only accepts messages with a keyword can use `Fleet`.
  const { channel, target } = destination,
    tidy = { title: line('Fleet · ' + notice.title, 80), body: line(notice.body, 400) }
  const delivery = channels[channel]?.deliver(tidy, target)
  if (!delivery) return
  const env = {
    ...cleanEnv(),
    FLEET_NOTIFY_TITLE: tidy.title,
    FLEET_NOTIFY_BODY: tidy.body,
    FLEET_NOTIFY_RUN: run,
    FLEET_NOTIFY_REPO: repo,
    ...delivery.env,
  }
  return spawn(delivery.command, delivery.args, {
    detached: !wait,
    stdio: wait ? ['ignore', 'pipe', 'pipe'] : 'ignore',
    env,
  })
}
// For a local PR reminder only the user's saved command is eligible. No script comes from the leader.
export function prepareLocalNotice(channel: string, notice: Notice, s: Fleet) {
  const saved = settings().notify
  const target = saved?.channel === 'command' ? saved.target : ''
  need(
    channel === 'desktop' || (channel === 'command' && typeof target === 'string' && target.trim()),
    'Configure a trusted script with fleet notify --channel=command first',
  )
  const destination = { channel, target: channel === 'command' ? target! : '' }
  return () =>
    new Promise<string>((resolve) => {
      const child = start(notice, s.name, s.root, false, destination)
      if (!child) return resolve('failed: no local channel')
      const timer = setTimeout(() => {
        child.kill()
        resolve('unconfirmed')
      }, 10000)
      child.once('error', () => {
        clearTimeout(timer)
        resolve('failed: cannot start notification')
      })
      child.once('close', (code) => {
        clearTimeout(timer)
        resolve(code === 0 ? 'sent' : 'failed: local notification')
      })
    })
}

/** Deliver the news of one committed change. A failure to notify never reaches the writer. */
export function announce(dir: string, before: Fleet, after: Fleet) {
  const found = news(before, after, choice().events)
  if (!found || watched(dir)) return
  deliverNotice(found, after.name, after.root)
}
export function deliverNotice(found: Notice, run: string, root: string) {
  try {
    const child = start(found, run, root, false)
    child?.on('error', () => {})
    child?.unref()
  } catch {
    // Invalid notification settings cannot invalidate an already committed event.
  }
}
/** Start notifying for every change this process commits. Each program that writes Run state calls it once. */
export const listen = () => onChange(announce)

function hide(channel: string, target: string) {
  if (address(target)) return new URL(target).origin + '/…' + target.slice(-4)
  // Old settings and environment overrides can contain malformed webhooks with real tokens.
  return channels[channel]?.needs === 'URL' ? '(invalid URL)' : line(target, 48)
}
function describe(includeTarget = true) {
  const { channel, target, events: chosen, source } = choice()
  return (
    'Notifications: ' +
    channel +
    (includeTarget && target ? ' ' + hide(channel, target) : '') +
    ' (' +
    source +
    ') · events: ' +
    (chosen.join(', ') || 'none')
  )
}
/** Send a notification now and report what came back, so a wrong address or a refused message shows at once. */
function test(includeOutput: boolean, expected?: Destination): Promise<string> {
  const destination = choice()
  const { channel } = destination
  if (expected)
    need(channel === expected.channel && destination.target === expected.target, 'Destination changed · reopen /notify')
  const child = start(
    { title: 'Test notification', body: 'Notifications from Fleet reach you here.' },
    'test',
    '',
    true,
    destination,
  )
  if (!child) return Promise.resolve('Notifications are off. Nothing was sent.')
  return new Promise((resolve) => {
    let output = ''
    const timer = setTimeout(() => child.kill(), 15000)
    for (const stream of [child.stdout, child.stderr])
      stream?.on('data', (chunk) => {
        if (includeOutput) output += chunk
      })
    child.on('error', (e) => {
      clearTimeout(timer)
      resolve('Could not send through ' + channel + (includeOutput ? ': ' + e.message : '.'))
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      const answer = line(output, 200)
      resolve(
        (code === 0 ? 'Test sent through ' : 'Test failed through ') +
          channel +
          (answer ? '. Answer: ' + answer : code === 0 ? '.' : '. Exit ' + code),
      )
    })
  })
}
/** The shell tests a new destination immediately. In chat, sending a test is a separate action.
 *  Keep service replies, webhook addresses and shell commands out of the conversation. */
export async function configure(
  words: string[],
  { chat, expected }: { chat?: boolean; expected?: Destination } = {},
): Promise<string> {
  const [first, ...rest] = words
  if (!first) return describe(!chat)
  need(!process.env.FLEET_ROLE, 'Only the user can change notifications')
  need(
    !rest.some((word) => word === '--channel' || word.startsWith('--channel=')),
    'Specify one channel before its destination',
  )
  if (first === 'test') return test(!chat, expected)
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
      s.notify = { channel: 'desktop', ...s.notify, events: chosen }
    })
    return chat ? 'Saved events · ' + chosen.join(', ') : describe()
  }
  const name = channelName(first === '--channel' ? rest.shift() : first.replace(/^--channel=/, ''))
  const channel = channels[name],
    target = rest.join(' ')
  need(
    channel.needs ? target && (channel.accepts?.(target) ?? true) : !target,
    'Use: notify --channel=' + name + (channel.needs ? ' ' + channel.needs : '') + ' · ' + channel.summary,
  )
  update((s) => {
    s.notify = {
      channel: name,
      ...(target ? { target } : {}),
      ...(s.notify?.events ? { events: s.notify.events } : {}),
    }
  })
  if (chat) {
    const override = process.env.FLEET_NOTIFY ? ' · FLEET_NOTIFY still active' : ''
    return 'Saved channel · ' + name + override
  }
  return name === 'off' ? describe() : 'Saved. ' + (await test(true))
}
