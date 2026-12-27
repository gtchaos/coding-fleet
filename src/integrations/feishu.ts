// Keep webhook credentials, member IDs and untrusted service responses out of Run state and output.
function mentions(request: string, env: NodeJS.ProcessEnv) {
  const target = request === 'default' ? (env.FLEET_FEISHU_DEFAULT_MENTION ?? 'none') : request
  if (target === 'none') return ''
  if (target === 'all') return '<at user_id="all">All</at>'
  if (request === 'default') return
  const members = JSON.parse(env.FLEET_FEISHU_MEMBERS ?? '{}')
  if (!members || typeof members !== 'object' || Array.isArray(members)) return
  const ids = new Set<string>()
  for (const name of target.split(',').map((s) => s.trim())) {
    if (!name || ['all', 'none', 'default'].includes(name) || !Object.hasOwn(members, name)) return
    const id = members[name]
    if (typeof id !== 'string' || !/^ou_[A-Za-z0-9_-]+$/.test(id)) return
    ids.add(id)
  }
  return [...ids].map((id) => '<at user_id="' + id + '">Reviewer</at>').join(' ')
}

export async function notifyFeishu(request: string, title: unknown, url: string, env = process.env, post = fetch) {
  const hook = env.FLEET_FEISHU_WEBHOOK
  if (!hook || !/^https:\/\/open\.feishu\.cn\/open-apis\/bot\/v2\/hook\/[A-Za-z0-9_-]+$/.test(hook))
    return 'failed: check FLEET_FEISHU_WEBHOOK'
  if (typeof title !== 'string' || !title.trim()) return 'failed: missing GitHub title'
  let prefix
  try {
    prefix = mentions(request, env)
  } catch {
    /* Invalid local JSON. */
  }
  if (prefix === undefined) return 'failed: check aliases and mention settings'
  // Feishu interprets inline at tags even in text messages. Only emit markup from validated IDs.
  const safe = title
    .replaceAll('&', '＆')
    .replaceAll('<', '＜')
    .replaceAll('>', '＞')
    .replace(/[\r\n]+/g, ' ')
  const text = [prefix, 'PR review requested: ' + safe, url].filter(Boolean).join('\n')
  try {
    const response = await post(hook, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ msg_type: 'text', content: { text } }),
    })
    if (!response.ok) return response.status >= 500 ? 'unconfirmed' : 'failed: HTTP rejection'
    const result = await response.json()
    const code = result?.code ?? result?.StatusCode
    if (typeof code === 'number') return code === 0 ? 'sent' : 'failed: bot rejected message'
  } catch {
    /* Delivery may have succeeded. Never retry or print transport errors. */
  }
  return 'unconfirmed'
}
