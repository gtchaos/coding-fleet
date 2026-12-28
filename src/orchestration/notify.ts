import { spawn } from 'node:child_process'
import type { Fleet, Message } from '../types.ts'
import { need } from '../governance/git.ts'
import { onChange } from '../store/store.ts'
import { quiet } from '../store/rules.ts'
import { watched } from '../store/presence.ts'
import { beginDelivery, finishDelivery } from '../store/notifications.ts'
import { settings, update, saveAlert, savedChannel, enabledChannels } from '../store/settings.ts'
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
  locked?: boolean
}
function enabledEvents(selected?: string[]) {
  return selected?.filter((name) => Object.hasOwn(events, name)) ?? Object.keys(events)
}

export function alertEvents() {
  return enabledEvents(settings().notify?.events)
}

/** What is in force: the user's saved settings, unless FLEET_NOTIFY sets the channel for this shell.
 *  FLEET_NOTIFY is `channel`, `channel:target`, or a bare shell command. */
export function choice(requested?: string): Choice {
  const env = process.env.FLEET_NOTIFY
  const saved = settings().notify
  const chosen = enabledEvents(saved?.events)
  const savedName = saved?.channel ?? 'desktop'
  if (!env || requested) {
    const channel = requested ?? savedName
    const state = savedChannel(channel)
    return {
      channel,
      savedChannel: savedName,
      target: state.target,
      ...(state.locked || (!state.configured && channel !== 'off') ? { locked: true } : {}),
      events: chosen,
      source: saved ? 'saved' : 'default',
    }
  }
  const at = env.indexOf(':'),
    name = at < 0 ? env : env.slice(0, at)
  const override = Object.hasOwn(channels, name)
    ? { channel: name, target: at < 0 ? '' : env.slice(at + 1) }
    : { channel: 'command', target: env }
  return { ...override, events: chosen, source: 'FLEET_NOTIFY', savedChannel: savedName }
}

const line = (text: string, max: number) => {
  const flat = text.replace(/[\x00-\x1f\x7f]+/g, ' ').trim()
  return flat.length > max ? flat.slice(0, max - 1) + '…' : flat
}
function start(notice: Notice, run: string, repo: string, wait: boolean, destination: Destination, receipt?: number) {
  // Every notification names its sender. A chat bot that only accepts messages with a keyword can use `Fleet`.
  const { channel, target } = destination,
    tidy = { title: line('Fleet · ' + notice.title, 80), body: line(notice.body, 400) }
  if (channels[channel]?.needs && !target) throw Error('Notification credential unavailable · reopen /notify')
  const delivery = channels[channel]?.deliver(tidy, target)
  if (!delivery) return
  const env = {
    ...cleanEnv(),
    FLEET_NOTIFY_TITLE: tidy.title,
    FLEET_NOTIFY_BODY: tidy.body,
    FLEET_NOTIFY_RUN: run,
    FLEET_NOTIFY_REPO: repo,
    ...delivery.env,
    ...(delivery.env?.FLEET_WEBHOOK_URL
      ? { FLEET_ALERT_RECEIPT: receipt ? String(receipt) : '', FLEET_ALERT_CHANNEL: channel }
      : {}),
  }
  return spawn(delivery.command, delivery.args, {
    detached: !wait,
    stdio: wait ? ['ignore', 'pipe', 'pipe'] : 'ignore',
    env,
  })
}
// For a local PR reminder only the user's saved command is eligible. No script comes from the leader.
export function prepareLocalNotice(channel: string, notice: Notice, s: Fleet) {
  const saved = channel === 'command' ? savedChannel(channel) : undefined
  const target = saved?.enabled ? saved.target : ''
  need(
    channel === 'desktop' || (channel === 'command' && typeof target === 'string' && target.trim()),
    'Configure a trusted script with fleet notify --channel=command first',
  )
  const destination = { channel, target: channel === 'command' ? target! : '' }
  return () =>
    new Promise<string>((resolve) => {
      if (channel === 'command') {
        const current = savedChannel(channel)
        if (!current.enabled || current.target !== target) return resolve('failed: local command changed')
      }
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
  const found = news(before, after, alertEvents())
  if (!found || watched(dir)) return
  deliverNotice(found, after.name, after.root)
}
function checkDestination(previous: Choice) {
  const current = choice(process.env.FLEET_NOTIFY ? undefined : previous.channel)
  if (!process.env.FLEET_NOTIFY) need(enabledChannels(settings().notify).includes(previous.channel), 'Channel disabled')
  need(
    !current.locked &&
      previous.channel === current.channel &&
      previous.target === current.target &&
      previous.events.join() === current.events.join(),
    'Destination changed · reopen /notify',
  )
}

export function deliverNotice(found: Notice, run: string, root: string) {
  const names = process.env.FLEET_NOTIFY ? [undefined] : enabledChannels(settings().notify)
  for (const name of names) deliverOne(found, run, root, name)
}

function deliverOne(found: Notice, run: string, root: string, name?: string) {
  try {
    const destination = choice(name)
    if (destination.channel === 'off') return
    const receipt = beginDelivery(destination.channel, 'Run alert', () => checkDestination(destination))
    try {
      const child = start(found, run, root, false, destination, receipt)
      if (!child) return finishDelivery(receipt, 'failed')
      child.once('error', () => finishDelivery(receipt, 'failed'))
      // Detached webhook workers persist their own result even if this process exits.
      if (!channels[destination.channel].payload) {
        finishDelivery(receipt, 'submitted')
        child.once('close', (code) =>
          finishDelivery(receipt, code === 0 ? 'sent' : code === null ? 'unconfirmed' : 'failed'),
        )
      }
      child.unref()
    } catch {
      finishDelivery(receipt, 'failed')
    }
  } catch {
    // Invalid notification settings cannot invalidate an already committed event.
  }
}
/** Start notifying for every change this process commits. Each program that writes Run state calls it once. */
export const listen = () => onChange(announce)

function hide(channel: string, target: string) {
  if (channel === 'command') return '(hidden)'
  if (address(target)) return new URL(target).origin + '/…' + target.slice(-4)
  // Old settings and environment overrides can contain malformed webhooks with real tokens.
  return channels[channel]?.needs === 'URL' ? '(invalid URL)' : line(target, 48)
}
function describe(includeTarget = true) {
  const { channel, target, events: chosen, source, locked } = choice()
  return (
    'Notifications: ' +
    (process.env.FLEET_NOTIFY ? channel : enabledChannels(settings().notify).join(', ') || 'off') +
    (includeTarget && !settings().notify?.additional?.length && target ? ' ' + hide(channel, target) : '') +
    ' (' +
    source +
    ') · events: ' +
    (chosen.join(', ') || 'none') +
    (locked ? ' · credential unavailable' : '')
  )
}
/** Send a notification now and report what came back, so a wrong address or a refused message shows at once. */
export function testChannel(name: string, key: string) {
  const state = savedChannel(name)
  need(state.configured && !state.locked && state.key === key, 'Destination changed · reopen /notify')
  return sendTest(state, false, () => need(savedChannel(name).key === key, 'Destination changed · reopen /notify'))
}

function test(includeOutput: boolean, expected?: Destination): Promise<string> {
  const destination = choice()
  const { channel } = destination
  if (expected)
    need(channel === expected.channel && destination.target === expected.target, 'Destination changed · reopen /notify')
  if (channel === 'off') return Promise.resolve('Notifications are off. Nothing was sent.')
  need(!destination.locked, 'Notification credential unavailable · reopen /notify')
  return sendTest(destination, includeOutput, () => checkDestination(destination))
}

function sendTest(destination: Destination, includeOutput: boolean, verify: () => void): Promise<string> {
  const { channel } = destination
  const receipt = beginDelivery(channel, 'Test', verify)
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
      finishDelivery(receipt, 'failed')
      clearTimeout(timer)
      resolve('Could not send through ' + channel + (includeOutput ? ': ' + e.message : '.'))
    })
    child.on('close', (code) => {
      const uncertain = code === null || (code === 2 && !!channels[channel].payload)
      finishDelivery(receipt, code === 0 ? 'sent' : uncertain ? 'unconfirmed' : 'failed')
      clearTimeout(timer)
      if (uncertain) return resolve('Test unconfirmed through ' + channel + '. Check the destination before retrying.')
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
  if (!first) return describe(!chat && !process.env.FLEET_ROLE)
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
  saveAlert(name, target)
  if (chat) {
    const override = process.env.FLEET_NOTIFY ? ' · FLEET_NOTIFY still active' : ''
    return 'Saved channel · ' + name + override
  }
  return name === 'off' ? describe() : 'Saved. ' + (await test(true))
}
