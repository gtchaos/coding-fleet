// Each browser origin owns one pairing. Scope history and drafts to its verified identity.
globalThis.fleetTarget = (() => {
  const active = 'fleet.active.v1'
  function key(info) {
    return 'fleet.grant.v1.' + JSON.stringify([info.host, info.origin, info.workspace, info.id])
  }
  let selected = localStorage.getItem(active)
  let generation = 0
  let reads = new AbortController()
  function invalidate() {
    generation++
    reads.abort()
    reads = new AbortController()
  }
  function load() {
    try {
      const id = localStorage.getItem(active)
      if (id !== selected) return
      if (!id?.startsWith('fleet.grant.v1.')) return
      const saved = JSON.parse(localStorage.getItem(id))
      if (
        saved?.token &&
        key(saved.info) === id &&
        saved.info.origin === location.origin &&
        saved.info.page === location.origin
      )
        return saved
    } catch {}
  }
  function home(info) {
    return info.primary ? { ...info, ...info.primary } : info
  }
  function scoped(kind) {
    const saved = load()
    if (!saved || saved.token !== credential) throw Error('Pairing changed')
    const info = kind === 'display' || kind === 'tab-order' ? home(saved.info) : saved.info
    return key(info).replace('fleet.grant.v1.', 'fleet.view.v1.') + '.' + kind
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
  function forget(erase = false) {
    const saved = load()
    if (!saved) return
    const id = key(saved.info)
    localStorage.removeItem(id)
    if (erase)
      for (const item of [{ id: saved.info.id, workspace: saved.info.workspace }, ...(saved.views ?? [])]) {
        const id = key({ ...saved.info, ...item })
        const view = id.replace('fleet.grant.v1.', 'fleet.view.v1.') + '.'
        const chat = id.replace('fleet.grant.v1.', 'fleet.conversation.v1.').slice(0, -1) + ','
        const draft = 'fleet.v1.draft.[' + JSON.stringify(item.id) + ','
        for (let i = localStorage.length - 1; i >= 0; i--) {
          const k = localStorage.key(i)
          if (k.startsWith(view) || k.startsWith(chat) || k.startsWith(draft)) localStorage.removeItem(k)
        }
        for (let i = sessionStorage.length - 1; i >= 0; i--) {
          const k = sessionStorage.key(i)
          if (k.startsWith('fleet.pending.v1.' + item.id + '.')) sessionStorage.removeItem(k)
        }
      }
    localStorage.removeItem(active)
    selected = null
    invalidate()
  }
  function request(path, options) {
    if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\') || path.includes('..'))
      throw Error('Invalid path')
    // WebKit sends Origin: null on POST under the page's no-referrer policy.
    // Keep the origin for local requests without sharing a referrer across sites.
    return fetch(path, {
      ...options,
      mode: 'same-origin',
      referrerPolicy: 'same-origin',
      credentials: 'omit',
      redirect: 'error',
    })
  }
  function send(path, options, saved, primary = false) {
    if (load()?.token !== saved.token) throw Error('Pairing changed')
    const { info, token } = saved
    const headers = {
      ...options.headers,
      Authorization: 'Bearer ' + token,
      'X-Fleet-Host': info.host,
      'X-Fleet-Workspace':
        (primary && path === '/descriptor') || path === '/pair' || path === '/workspaces'
          ? home(info).workspace
          : info.workspace,
    }
    return request(path, { ...options, headers })
  }
  async function current(path, options = {}, primary = false) {
    const saved = load(),
      version = generation
    if (!saved || saved.token !== credential) throw Error('Pairing changed')
    if (!options.method || options.method === 'GET') {
      const signal = options.signal ? AbortSignal.any([reads.signal, options.signal]) : reads.signal
      options = { ...options, signal }
    }
    const response = await send(path, options, saved, primary)
    if (version !== generation || saved.token !== credential) throw Error('Pairing changed')
    return response
  }
  function exchange(invitation, old) {
    const options = {
      method: 'POST',
      body: invitation,
      signal: AbortSignal.timeout(12000),
      headers: { 'Content-Type': 'text/plain' },
    }
    return old ? send('/pair', options, old) : request('/pair', options)
  }
  async function save(token, old) {
    const res = await request('/descriptor', {
      headers: { Authorization: 'Bearer ' + token },
      signal: AbortSignal.timeout(12000),
    })
    if (!res.ok) throw Error()
    const info = await res.json()
    if (
      info.origin !== location.origin ||
      info.page !== location.origin ||
      !info.host ||
      !info.workspace ||
      !info.id ||
      !Array.isArray(info.allow)
    )
      throw Error('Invalid descriptor')
    if (localStorage.getItem(active) !== selected || load()?.token !== old?.token) throw Error('Pairing changed')
    const id = key(info)
    const views = old && key(home(old.info)) === id ? otherViews(old, info) : undefined
    localStorage.setItem(id, JSON.stringify({ token, info, views }))
    localStorage.setItem(active, id)
    if (old && key(old.info) !== id) localStorage.removeItem(key(old.info))
    selected = id
    invalidate()
  }
  function otherViews(saved, info) {
    return [...(saved.views ?? []), { id: saved.info.id, workspace: saved.info.workspace }].filter(
      (view) => view.id !== info.id,
    )
  }
  // Change the active key before reloading. Old tabs can no longer submit
  // drafts or process replies using the new workspace, even with the same token.
  function switchTo(info) {
    const saved = load()
    if (
      !saved ||
      saved.token !== credential ||
      !info ||
      !info.workspace ||
      !info.id ||
      key(home(info)) !== key(home(saved.info)) ||
      info.page !== location.origin ||
      info.revision !== saved.info.revision ||
      !Array.isArray(info.allow)
    )
      throw Error('Workspace changed')
    const id = key(info)
    const views = otherViews(saved, info)
    localStorage.setItem(id, JSON.stringify({ token: saved.token, info, views }))
    localStorage.setItem(active, id)
    if (id !== selected) localStorage.removeItem(selected)
    invalidate()
    history.replaceState({ page: 0, target: id }, '', '/')
    location.reload()
  }
  function state(value) {
    return selected && value ? { ...value, target: selected } : value
  }
  function owns(value) {
    return !value?.target || value.target === selected
  }
  function changed(id) {
    return id === null || id === selected || id === active
  }
  return {
    load,
    forget,
    save,
    remember,
    recall,
    matches,
    current,
    exchange,
    switchTo,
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
  const timeout = AbortSignal.timeout(body?.attachments ? 90000 : 12000)
  const res = await fleetTarget.current(url, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  })
  if (!res.ok || token !== credential) throw Error(String(res.status))
  return res.json()
}
