// Run separately so a slow webhook never holds a Run open. Secrets stay out of argv.
import { postWebhook } from '../../integrations/webhook.ts'

const { FLEET_WEBHOOK_URL: url, FLEET_WEBHOOK_BODY: body, FLEET_ALERT_CHANNEL: channel } = process.env
if (!url || !body || !channel) process.exit(2)
const outcome = await postWebhook(channel, url, body, fetch, (answer) => console.log(answer))
const id = Number(process.env.FLEET_ALERT_RECEIPT)
if (Number.isSafeInteger(id) && id > 0) {
  const { finishDelivery } = await import('../../store/notifications.ts')
  finishDelivery(id, outcome)
}
process.exitCode = outcome === 'sent' ? 0 : outcome === 'unconfirmed' ? 2 : 1
