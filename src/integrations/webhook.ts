export async function postWebhook(
  channel: string,
  hook: string,
  body: string,
  post = fetch,
  report?: (answer: string) => void,
) {
  try {
    const response = await post(hook, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
      headers: { 'content-type': 'application/json' },
      body,
    })
    if (!response.ok) return response.status >= 500 ? 'unconfirmed' : 'failed: HTTP rejection'
    const answer = await response.text()
    if (channel === 'slack') return answer.trim() === 'ok' ? 'sent' : 'unconfirmed'
    const result = JSON.parse(answer)
    // Preserve the shell's success acknowledgement without echoing arbitrary response fields.
    if (channel === 'feishu' && result?.code === 0 && result?.msg === 'success')
      report?.(JSON.stringify({ code: result.code, msg: result.msg }))
    if (channel === 'telegram')
      return result?.ok === true ? 'sent' : result?.ok === false ? 'failed: bot rejected message' : 'unconfirmed'
    const code = channel === 'feishu' ? (result?.code ?? result?.StatusCode) : result?.errcode
    if (typeof code === 'number') return code === 0 ? 'sent' : 'failed: bot rejected message'
  } catch {
    // Delivery may have succeeded. Never retry or print transport errors.
  }
  return 'unconfirmed'
}
