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
  const suffix =
    location.protocol === 'https:' && /^[a-z0-9-]+\.[a-z0-9-]+(?:\.[a-z0-9-]+)*\.ts\.net$/.test(location.hostname)
      ? location.hostname.slice(location.hostname.indexOf('.') + 1)
      : null
  function accepts(origin) {
    return (
      origin === location.origin ||
      !!(
        suffix &&
        typeof origin === 'string' &&
        /^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(origin) &&
        origin.endsWith('.' + suffix) &&
        new URL(origin).origin === origin
      )
    )
  }
  let selected = sessionStorage.getItem(active) ?? localStorage.getItem(active)
  if (read(selected)) sessionStorage.setItem(active, selected)
  let generation = 0
  let reads = new AbortController()
  function invalidate() {
    generation++
    reads.abort()
    reads = new AbortController()
  }
  function read(id) {
    try {
      if (!id?.startsWith('fleet.grant.v1.')) return
      const saved = JSON.parse(localStorage.getItem(id))
      if (
        saved?.token &&
        key(saved.info) === id &&
        accepts(saved.info.origin) &&
        (saved.info.origin === location.origin || saved.info.page === location.origin)
      )
        return saved
    } catch {}
  }
  function load() {
    return read(selected)
  }
  function entries() {
    const hosts = []
    for (let i = 0; i < localStorage.length; i++) {
      const saved = read(localStorage.key(i))
      if (saved) hosts.push(saved)
    }
    return hosts
  }
  function select(saved) {
    const id = key(saved.info)
    if (read(id)?.token !== saved.token) throw Error('Pairing changed')
    invalidate()
    selected = id
    sessionStorage.setItem(active, id)
    localStorage.setItem(active, id)
  }
  function local() {
    return load()?.info.origin === location.origin
  }
  function device(info) {
    // Preserve same-origin draft keys. Cross-origin IDs may collide with them.
    return info.origin === location.origin ? info.id : key(info)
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
      accepts(expected.origin) &&
      actual.page === location.origin &&
      key(expected) === key(actual) &&
      expected.revision === actual.revision
    )
  }
  function forget(saved = load(), erase = false) {
    if (!saved) return
    const id = key(saved.info)
    if (read(id)?.token !== saved.token) return
    localStorage.removeItem(id)
    if (erase) {
      const view = id.replace('fleet.grant.v1.', 'fleet.view.v1.') + '.'
      const chat = id.replace('fleet.grant.v1.', 'fleet.conversation.v1.').slice(0, -1) + ','
      const draft = 'fleet.v1.draft.[' + JSON.stringify(device(saved.info)) + ','
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const k = localStorage.key(i)
        if (k.startsWith(view) || k.startsWith(chat) || k.startsWith(draft)) localStorage.removeItem(k)
      }
      for (let i = sessionStorage.length - 1; i >= 0; i--) {
        const k = sessionStorage.key(i)
        if (k.startsWith('fleet.pending.v1.' + device(saved.info) + '.')) sessionStorage.removeItem(k)
      }
    }
    if (localStorage.getItem(active) === id) localStorage.removeItem(active)
    if (selected === id) {
      sessionStorage.removeItem(active)
      selected = null
      invalidate()
    }
  }
  function endpoint(origin, path) {
    if (
      !accepts(origin) ||
      !path.startsWith('/') ||
      path.startsWith('//') ||
      path.includes('\\') ||
      path.includes('..')
    )
      throw Error('Invalid target')
    return origin === location.origin ? path : origin + path
  }
  // Bind every request before the first await. Neither a redirect nor a
  // foreground change may select another credential.
  async function send(path, options = {}, saved = load()) {
    if (!saved || read(key(saved.info))?.token !== saved.token) throw Error('Pairing changed')
    const { info, token } = saved
    if (info.origin !== location.origin && (path === '/actions/pushKey' || path === '/actions/push'))
      throw Error('Push is local to the page')
    const headers = {
      ...options.headers,
      Authorization: 'Bearer ' + token,
      'X-Fleet-Host': info.host,
      'X-Fleet-Workspace': info.workspace,
    }
    return fetch(endpoint(info.origin, path), { ...options, headers, credentials: 'omit', redirect: 'error' })
  }
  async function current(path, options = {}) {
    const saved = load(),
      version = generation
    if (!saved || saved.token !== credential) throw Error('Pairing changed')
    if (!options.method || options.method === 'GET') {
      const signal = options.signal ? AbortSignal.any([reads.signal, options.signal]) : reads.signal
      options = { ...options, signal }
    }
    const response = await send(path, options, saved)
    if (version !== generation || saved.token !== credential) throw Error('Pairing changed')
    return response
  }
  async function verify(saved, signal = AbortSignal.timeout(8000)) {
    const res = await send('/descriptor', { signal }, saved)
    if (!res.ok) throw Error(String(res.status))
    const info = await res.json()
    if (!matches(saved.info, info)) throw Error('Target changed')
    return info
  }
  async function exchange(origin, invitation, old, signal) {
    if (old && old.info.origin !== origin) throw Error('Pairing changed')
    const options = {
      method: 'POST',
      body: invitation,
      signal: signal ?? AbortSignal.timeout(12000),
      headers: { 'Content-Type': 'text/plain' },
    }
    if (old) return send('/pair', options, old)
    return fetch(endpoint(origin, '/pair'), { ...options, redirect: 'error', credentials: 'omit' })
  }
  async function save(token, origin = location.origin, old = load()) {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token) || (old && old.info.origin !== origin)) throw Error('Invalid pairing')
    const res = await fetch(endpoint(origin, '/descriptor'), {
      headers: { Authorization: 'Bearer ' + token },
      credentials: 'omit',
      redirect: 'error',
      signal: AbortSignal.timeout(12000),
    })
    if (!res.ok) throw Error()
    const info = await res.json()
    if (
      info.origin !== origin ||
      info.page !== location.origin ||
      !info.host ||
      !info.workspace ||
      !info.id ||
      !Array.isArray(info.allow)
    )
      throw Error('Invalid descriptor')
    const saved = { token, info }
    localStorage.setItem(key(info), JSON.stringify(saved))
    if (old && key(old.info) !== key(info)) forget(old)
    return saved
  }
  function state(value) {
    return suffix && selected && value ? { ...value, target: selected } : value
  }
  function owns(value) {
    return !value || (value.target ? value.target === selected : local())
  }
  function changed(id) {
    return id === null || id === selected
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
  return {
    load,
    forget,
    save,
    recover,
    remember,
    recall,
    matches,
    select,
    accepts,
    entries,
    send,
    current,
    verify,
    exchange,
    local,
    suffix,
    key,
    device,
    changed,
    state,
    owns,
    get generation() {
      return generation
    },
  }
})()
globalThis.fleetResource = async (url, body, signal, token = credential) => {
  if (!token || token !== credential) throw Error('Pairing changed')
  const res = await fleetTarget.current(url, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(12000)]) : AbortSignal.timeout(12000),
  })
  if (!res.ok || token !== credential) throw Error(String(res.status))
  return res.json()
}
