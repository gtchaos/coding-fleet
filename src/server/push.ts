import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import push from 'web-push'
import { need } from '../governance/git.ts'
import { callRuntime } from '../runtime/rpc/client.ts'
import type { workspace } from '../store/workspace.ts'
import { deviceDirectory } from '../store/grants/devices.ts'
import type { observe } from '../runtime/rpc/methods/runs/observe.ts'

type List = Awaited<ReturnType<typeof observe>>['runs']
type Subscription = push.PushSubscription

export function subscription(value: Subscription) {
  const url = new URL(value.endpoint)
  need(
    url.protocol === 'https:' &&
      !url.port &&
      !url.username &&
      !url.password &&
      ['fcm.googleapis.com', 'updates.push.services.mozilla.com', 'web.push.apple.com'].includes(url.hostname) &&
      /^[-\w]{87}$/.test(value.keys.p256dh) &&
      /^[-\w]{22}$/.test(value.keys.auth),
    'Invalid push endpoint',
  )
  return { endpoint: url.href, keys: { auth: value.keys.auth, p256dh: value.keys.p256dh } }
}
export function changeNotice(before: List, after: List) {
  const prior = new Map(before.map((r) => [r.id, r]))
  if (after.some((r) => r.needs > (prior.get(r.id)?.needs ?? 0))) return 'A decision is waiting'
  if (after.some((r) => prior.get(r.id)?.state === 'running' && r.state !== 'running')) return 'A task stopped running'
}
export function notifications(
  ws: ReturnType<typeof workspace>,
  scope: string,
  active: (id: string) => boolean,
  switching = () => false,
) {
  const file = path.join(deviceDirectory(), scope + '.push.json')
  let keys: push.VapidKeys | undefined
  let subscriptions = new Map<string, Subscription>()
  if (fs.existsSync(file)) {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
    keys = saved.keys
    if (saved.version === 1) subscriptions = new Map(saved.subscriptions)
    else save()
  }
  function save() {
    const tmp = file + '.' + randomUUID()
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, keys, subscriptions: [...subscriptions] }), {
      flag: 'wx',
      mode: 0o600,
    })
    fs.renameSync(tmp, file)
  }
  let timer: NodeJS.Timeout | undefined
  let previous: List | undefined
  let stopped = false
  function schedule(delay = 10000) {
    if (stopped || timer || !subscriptions.size) return
    timer = setTimeout(async () => {
      try {
        for (const device of subscriptions.keys())
          if (!active(device)) {
            subscriptions.delete(device)
            save()
          }
        if (!subscriptions.size || switching()) return
        const { value } = await callRuntime({ method: 'inspect', workspace: ws, args: { op: 'observe' } })
        const current = (value as { runs: List }).runs
        const notice = changeNotice(previous ?? [], current)
        previous = current
        if (!notice || !keys || stopped) return
        const vapidDetails = { subject: 'https://github.com/gtchaos/coding-fleet', ...keys }
        await Promise.all(
          [...subscriptions].map(async ([device, item]) => {
            if (!active(device)) return
            try {
              await push.sendNotification(subscription(item), notice, { vapidDetails, TTL: 300, timeout: 10000 })
            } catch (error) {
              if (
                [401, 403, 404, 410].includes((error as push.WebPushError).statusCode) &&
                subscriptions.get(device) === item
              ) {
                subscriptions.delete(device)
                save()
              }
            }
          }),
        )
      } catch {
        // Sampling and delivery are best effort. Never log endpoint credentials.
      } finally {
        timer = undefined
        schedule()
      }
    }, delay)
    timer.unref()
  }
  schedule(0)
  return {
    key(device: string) {
      if (!keys) {
        keys = push.generateVAPIDKeys()
        save()
      }
      return { key: keys.publicKey, enabled: subscriptions.has(device) }
    },
    set(device: string, value: Subscription | null) {
      need(keys, 'Request a push key first')
      if (value === null) subscriptions.delete(device)
      else subscriptions.set(device, subscription(value))
      save()
      schedule(0)
      return { enabled: subscriptions.has(device) }
    },
    remove(device: string) {
      if (!subscriptions.delete(device)) return
      try {
        save()
      } catch {
        // Revocation already committed. On restart the registry check
        // still removes stale subscriptions before attempting delivery.
      }
    },
    close() {
      stopped = true
      clearTimeout(timer)
    },
  }
}
