import { entryPoint } from '../../paths.ts'
import { spawn } from 'node:child_process'
import type { Run, Message } from '../../types.ts'
import { need } from '../../governance/git.ts'
import { onChange } from '../../store/store.ts'
import { quiet } from '../../store/rules.ts'
import { watched } from '../../store/presence.ts'
import { beginDelivery, finishDelivery, savedChannel, enabledChannels } from '../../store/notifications.ts'
import { settings } from '../../store/settings.ts'
import { cleanEnv } from '../../agents/agents.ts'
import { channels, type Notice } from '../../integrations/channels.ts'

// Tells a person who is not looking at a Run what happened to it. Two tables, each open to new entries:
// events here say what is worth telling, channels.ts says how it is delivered. The user's settings pick from both.
type Event = (before: Run, after: Run) => Notice | undefined

const added = (before: Run, after: Run): Message[] => (after.mail ?? []).slice(before.mail?.length ?? 0)
const toUser = (before: Run, after: Run) => added(before, after).filter((m) => m.to === 'user')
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
    if (
      !f ||
      f.phase === before.follow?.phase ||
      !['failed', 'exhausted', 'conflict', 'closed', 'merged'].includes(f.phase)
    )
      return
    return {
      title: after.name + ' · PR ' + f.phase,
      body: f.url + ' · ' + f.rounds.length + ' repair rounds. See fleet status.',
    }
  },
}
export function news(before: Run, after: Run, chosen = Object.keys(events)) {
  for (const [name, event] of Object.entries(events)) {
    const notice = chosen.includes(name) ? event(before, after) : undefined
    if (notice) return { ...notice, event: name }
  }
}

export interface Destination {
  channel: string
  target: string
}
export function alertEvents() {
  return settings().notify?.events.filter((name) => Object.hasOwn(events, name)) ?? Object.keys(events)
}

export function sessionOverride(): Destination | undefined {
  const env = process.env.FLEET_NOTIFY
  if (!env) return
  const at = env.indexOf(':'),
    name = at < 0 ? env : env.slice(0, at)
  return Object.hasOwn(channels, name)
    ? { channel: name, target: at < 0 ? '' : env.slice(at + 1) }
    : { channel: 'command', target: env }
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
  const delivery = channels[channel]?.deliver(tidy, target, entryPoint('./runtime/orchestration/webhook'))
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
export function prepareLocalNotice(channel: string, notice: Notice, s: Run) {
  const saved = channel === 'command' ? savedChannel(channel) : undefined
  const target = saved?.enabled ? saved.target : ''
  need(
    channel === 'desktop' || (channel === 'command' && typeof target === 'string' && target.trim()),
    'Save a trusted script and enable it with fleet notify enable command first',
  )
  const destination = { channel, target: channel === 'command' ? target! : '' }
  return () =>
    new Promise<string>((resolve) => {
      if (channel === 'command') {
        const current = savedChannel(channel)
        if (!current.enabled || current.revision !== saved?.revision || current.target !== target)
          return resolve('failed: local command changed')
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
export function announce(dir: string, before: Run, after: Run) {
  const found = news(before, after, alertEvents())
  if (!found || watched(dir)) return
  deliverNotice(found, after.name, after.root)
}
export function deliverNotice(found: Notice & { event: string }, run: string, root: string) {
  try {
    const override = sessionOverride()
    if (override) return deliverOne(found, run, root, override)
    for (const name of enabledChannels()) {
      const state = savedChannel(name)
      if (state.enabled) deliverOne(found, run, root, state, state.revision)
    }
  } catch {
    // Reading the profile can fail after the Run has committed.
  }
}

function deliverOne(
  found: Notice & { event: string },
  run: string,
  root: string,
  destination: Destination,
  revision?: string,
) {
  try {
    if (destination.channel === 'off') return
    const receipt = beginDelivery(destination.channel, 'Run alert', () => {
      // The event can be disabled after mailbox admission or while waiting for the SQLite writer.
      need(alertEvents().includes(found.event), 'Notification event disabled')
      if (revision !== undefined) checkChannel(destination, revision, true)
    })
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

function checkChannel(destination: Destination, revision: string, automatic: boolean) {
  const current = savedChannel(destination.channel)
  need(
    current.revision === revision &&
      current.target === destination.target &&
      !current.locked &&
      (!automatic || current.enabled),
    'Destination changed · reopen /notify',
  )
}

export function testChannel(destination: Destination, revision: string): Promise<string> {
  const { channel } = destination
  const receipt = beginDelivery(channel, 'Test', () => checkChannel(destination, revision, false))
  const child = start(
    { title: 'Test notification', body: 'Notifications from Fleet reach you here.' },
    'test',
    '',
    true,
    destination,
  )
  if (!child) return Promise.resolve('Notifications are off. Nothing was sent.')
  return new Promise((resolve) => {
    const timer = setTimeout(() => child.kill(), 15000)
    child.stdout?.resume()
    child.stderr?.resume()
    child.on('error', () => {
      finishDelivery(receipt, 'failed')
      clearTimeout(timer)
      resolve('Could not send through ' + channel + '.')
    })
    child.on('close', (code) => {
      const uncertain = code === null || (code === 2 && !!channels[channel].payload)
      finishDelivery(receipt, code === 0 ? 'sent' : uncertain ? 'unconfirmed' : 'failed')
      clearTimeout(timer)
      if (uncertain) return resolve('Test unconfirmed through ' + channel + '. Check the destination before retrying.')
      resolve((code === 0 ? 'Test sent through ' : 'Test failed through ') + channel + '.')
    })
  })
}
