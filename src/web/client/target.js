// Keep bearer credentials within the verified target and grant. Old drafts
// remain available for manual copy under their old keys, outside the outbox.
globalThis.fleetTarget = (() => {
  const active = 'fleet.active.v1'
  const legacy = []
  for (let n = 0; n < localStorage.length; n++) {
    const key = localStorage.key(n)
    if (key?.startsWith('fleet.draft.')) legacy.push(key)
  }
  localStorage.removeItem('fleet.device')
  if (navigator.serviceWorker && !localStorage.getItem('fleet.push.v1')) {
    void navigator.serviceWorker
      .getRegistration()
      .then(async (registration) => {
        const sub = await registration?.pushManager?.getSubscription()
        if (!sub || (await sub.unsubscribe())) localStorage.setItem('fleet.push.v1', 'done')
      })
      .catch(() => {})
  }
  function key(info) {
    return 'fleet.grant.v1.' + JSON.stringify([info.host, info.origin, info.workspace, info.id])
  }
  function load() {
    try {
      const selected = localStorage.getItem(active)
      if (!selected?.startsWith('fleet.grant.v1.')) return
      const saved = JSON.parse(localStorage.getItem(selected))
      if (saved?.info.origin === location.origin && key(saved.info) === selected) return saved
    } catch {}
  }
  function scoped(kind) {
    const saved = load()
    if (!saved || saved.token !== credential) throw Error('Pairing changed')
    return key(saved.info).replace('fleet.grant.v1.', 'fleet.view.v1.') + '.' + kind
  }
  function recall(kind) {
    try {
      return JSON.parse(localStorage.getItem(scoped(kind)))
    } catch {
      return null
    }
  }
  function remember(kind, value) {
    const storage = scoped(kind)
    if (value === undefined) localStorage.removeItem(storage)
    else localStorage.setItem(storage, JSON.stringify(value))
  }
  function matches(expected, actual) {
    return (
      expected.origin === location.origin &&
      actual.page === location.origin &&
      key(expected) === key(actual) &&
      expected.revision === actual.revision
    )
  }
  function forget() {
    const old = load()
    if (old) localStorage.removeItem(key(old.info))
    localStorage.removeItem(active)
  }
  async function save(token) {
    const res = await fetch('/descriptor', {
      headers: { Authorization: 'Bearer ' + token },
      credentials: 'omit',
      redirect: 'error',
    })
    if (!res.ok) throw Error()
    const info = await res.json()
    if (info.origin !== location.origin || info.page !== location.origin || !info.host || !info.workspace || !info.id)
      throw Error()
    const old = load()
    localStorage.setItem(key(info), JSON.stringify({ token, info }))
    localStorage.setItem(active, key(info))
    if (old && key(old.info) !== key(info)) localStorage.removeItem(key(old.info))
  }
  function recover(parent) {
    if (!legacy.length) return
    const section = add(parent, 'details', '')
    add(section, 'summary', 'Earlier drafts · copy manually')
    for (const id of legacy) {
      const row = localStorage.getItem(id)
      if (row) add(section, 'pre', row)
    }
  }
  return { active, load, forget, save, recover, remember, recall, matches }
})()
globalThis.fleetResource = async (url, body, signal, token = credential) => {
  if (!token || token !== credential) throw Error('Pairing changed')
  const res = await fetch(url, {
    method: body === undefined ? 'GET' : 'POST',
    credentials: 'omit',
    redirect: 'error',
    headers: {
      Authorization: 'Bearer ' + token,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(12000)]) : AbortSignal.timeout(12000),
  })
  if (!res.ok || token !== credential) throw Error(String(res.status))
  return res.json()
}
