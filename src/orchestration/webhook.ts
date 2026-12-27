/** Posts one JSON body to a webhook and prints what the service answered. It runs as its own process,
 *  so a slow service never holds up whoever had news. The address and body arrive in the environment,
 *  where other users of the machine cannot read them from the process list. */
const { FLEET_WEBHOOK_URL: url, FLEET_WEBHOOK_BODY: body } = process.env
if (!url || !body) process.exit(2)
try {
  const reply = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
    signal: AbortSignal.timeout(10000),
  })
  console.log((await reply.text()).slice(0, 300))
  process.exit(reply.ok ? 0 : 1)
} catch (e) {
  console.log(e instanceof Error ? e.message : String(e))
  process.exit(1)
}
