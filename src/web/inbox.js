// Only chat has a durable outbox. One storage key per draft prevents an older
// tab from replacing the rest of the queue while editing another conversation.
let loadedDevice,
  draining = false
const prefix = 'fleet.v1.draft.'
const draftKey = (id) => prefix + id
const savedRows = new Map()
function saveDraft(id) {
  if (!loadedDevice || JSON.parse(id)[0] !== loadedDevice) return false
  const draft = drafts.get(id)
  const key = draftKey(id)
  try {
    const previous = localStorage.getItem(key)
    if (previous !== (savedRows.get(id) ?? null)) {
      notify('Draft changed in another tab. Reload before sending.')
      return false
    }
    if (draft && (draft.message || draft.members || draft.requestId || draft.hasFiles)) {
      const row = JSON.stringify(draft)
      localStorage.setItem(key, row)
      savedRows.set(id, row)
    } else {
      localStorage.removeItem(key)
      savedRows.delete(id)
    }
    return true
  } catch {
    notify('Could not save drafts on this device.')
    return false
  }
}
function forgetDrafts() {
  loadedDevice = undefined
  savedRows.clear()
  drafts.clear()
}
function clearSent(requestId) {
  for (const [id, draft] of drafts)
    if (draft.requestId === requestId) {
      drafts.delete(id)
      saveDraft(id)
      if (activeDraft === draft) hideDock()
    }
  if (data) {
    for (const [id, draft] of drafts) {
      if (draft.uncertain && draft.requestId) {
        const [device, run] = JSON.parse(id)
        sessionStorage.setItem(pendingKey(device, run), draft.requestId)
      }
    }
    void drain(data.device)
  }
}
function loadDrafts(device) {
  if (loadedDevice === device) return
  forgetDrafts()
  loadedDevice = device
  // Snapshot the keys before migrating legacy drafts. Preserve a newer
  // draft if both versions wrote while switching gateway builds.
  const keys = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i))
  for (const key of keys) {
    if (!key?.startsWith(prefix)) continue
    try {
      const parts = JSON.parse(key.slice(prefix.length))
      const [owner, run, action] = parts
      if (owner !== device || !['chat', 'create', 'create-v2', 'create-v3', 'chat-v3'].includes(action)) continue
      const row = localStorage.getItem(key)
      const draft = JSON.parse(row)
      if (!draft) continue
      // Earlier clients could retry a text-only copy of an attachment or team draft.
      parts[2] = action.startsWith('chat') ? 'chat-v3' : 'create-v3'
      const migrate = action !== parts[2]
      // A rollback may have queued a different first message. Preserve its
      // receipt and body independently of the current composer.
      if (migrate && localStorage.getItem(draftKey(JSON.stringify(parts))) !== null)
        parts[3] = { recovered: draft.requestId ?? crypto.randomUUID() }
      const id = JSON.stringify(parts)
      if (migrate) {
        localStorage.setItem(draftKey(id), row)
        localStorage.removeItem(key)
      }
      if (parts[3]?.recovered && !draft.requestId) draft.refused = true
      if (draft.requestId && !draft.outbox) {
        draft.uncertain = true
        sessionStorage.setItem(pendingKey(device, run), draft.requestId)
      }
      drafts.set(id, draft)
      savedRows.set(id, row)
    } catch {}
  }
}
function withDraftLock(id, fn) {
  return navigator.locks ? navigator.locks.request(draftKey(id), fn) : fn()
}
function claimDraft(id, draft, cancel) {
  if (!draft.outbox || drafts.get(id) !== draft) return false
  const updated = { ...draft, uncertain: !cancel }
  delete updated.outbox
  if (cancel) {
    delete updated.requestId
    if (JSON.parse(id)[3]?.recovered) updated.refused = true
  }
  drafts.set(id, updated)
  if (!saveDraft(id)) {
    drafts.set(id, draft)
    return false
  }
  Object.assign(draft, updated)
  delete draft.outbox
  if (cancel) delete draft.requestId
  drafts.set(id, draft)
  return true
}
function queued() {
  return [...drafts].filter(([, d]) => d.outbox).sort((a, b) => a[1].outbox.time - b[1].outbox.time)
}
async function drain(device) {
  if (draining || !navigator.onLine) return
  draining = true
  try {
    for (const [id, draft] of queued()) {
      if (data?.device !== device) return
      if (!draft.outbox || drafts.get(id) !== draft) continue
      const [, run, kind] = JSON.parse(id)
      const action = kind === 'create-v3' ? 'create' : 'chat'
      const key = pendingKey(device, run)
      // A lock may arrive after the phone sleeps or another tab withdraws
      // this message. Claim and start sending without yielding in between.
      let result = await withDraftLock(id, () => {
        if (data?.device !== device || !navigator.onLine || !data.allow.includes(action) || sessionStorage.getItem(key))
          return
        const body = draft.outbox?.body
        if (!body || !claimDraft(id, draft, false)) return
        sessionStorage.setItem(key, draft.requestId)
        return request(action, body)
      })
      if (!result) continue
      if (data?.device !== device || drafts.get(id) !== draft) return
      if (result.status === 'unknown') {
        const check = await receipt(run, draft.requestId)
        if (check.status === 'queued') result = check
      }
      if (data?.device !== device || drafts.get(id) !== draft) return
      if (result.status === 'queued') {
        sessionStorage.removeItem(key)
        drafts.delete(id)
        notify('Offline message queued on host')
      } else if (result.status === 'refused') {
        sessionStorage.removeItem(key)
        delete draft.requestId
        delete draft.uncertain
        draft.refused = true
        notify('Offline message refused. Check Activity.')
      } else notify('Delivery unknown. Check activity.')
      saveDraft(id)
      if (activeDraft === draft) hideDock()
      render()
    }
  } finally {
    draining = false
  }
}
function outboxView() {
  for (const [id, draft] of drafts) {
    if (draft.refused) {
      const [, run, , target] = JSON.parse(id)
      const item = add(content, 'section', '', 'device')
      add(
        item,
        'strong',
        'Not sent · ' +
          (target.name ?? draft.agent ?? 'New chat') +
          ' · ' +
          (data.snapshot.runs.find((r) => r.id === run)?.title ?? run),
      )
      add(item, 'p', draft.message)
      button(item, 'Copy', async () => {
        try {
          await navigator.clipboard.writeText(draft.message)
          notify('Copied')
        } catch {
          notify('Select the text to copy it.')
        }
      })
      button(item, 'Discard', () => {
        drafts.delete(id)
        saveDraft(id)
        render()
      })
      continue
    }
    if (!draft.requestId) continue
    const [, run] = JSON.parse(id)
    const item = add(content, 'section', '', 'device')
    add(item, 'strong', draft.outbox ? 'Queued on phone' : 'Check delivery')
    add(item, 'p', draft.message.slice(0, 100))
    if (draft.outbox)
      button(item, JSON.parse(id)[3]?.recovered ? 'Keep unsent' : 'Return to drafts', async () => {
        if (await withDraftLock(id, () => claimDraft(id, draft, true))) render()
      })
    else button(item, 'Check delivery', () => checkDelivery(run, draft.requestId))
  }
}
async function pushControl(parent, asSwitch = false) {
  if (!navigator.serviceWorker || !window.PushManager) return
  const version = fleetTarget.generation
  const currentView = () => version === fleetTarget.generation && parent.isConnected
  const info = await request('pushKey', {})
  if (!info.key || !currentView()) return
  const label = info.enabled
    ? fleetLabel('Disable notifications', '关闭通知')
    : fleetLabel('Enable notifications', '启用通知')
  const toggle = button(parent, label, async () => {
    toggle.disabled = true
    try {
      if (!info.enabled && (await Notification.requestPermission()) !== 'granted') throw Error()
      await navigator.serviceWorker.register('/push.js')
      const registration = await navigator.serviceWorker.ready
      let current = await registration.pushManager.getSubscription()
      if (current && !info.enabled) {
        const key = new Uint8Array(current.options.applicationServerKey)
        const encoded = btoa(String.fromCharCode(...key))
          .replaceAll('+', '-')
          .replaceAll('/', '_')
          .replace(/=+$/, '')
        if (encoded !== info.key) {
          await current.unsubscribe()
          current = null
        }
      }
      const subscription = info.enabled
        ? null
        : (current ??
          (await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: info.key })))
      if (!currentView()) return
      const result = await request('push', { subscription })
      if (!currentView()) return
      if (result.enabled !== !info.enabled) throw Error()
      if (info.enabled) await current?.unsubscribe()
      if (parent.isConnected) {
        toggle.remove()
        await pushControl(parent, asSwitch)
      }
    } catch {
      if (!currentView()) return
      notify(fleetLabel('Notifications unavailable. Check browser permissions.', '通知不可用，请检查浏览器权限。'))
      toggle.disabled = false
    }
  })
  if (asSwitch) {
    toggle.className = 'pref-row'
    toggle.textContent = fleetLabel('Enable notifications', '启用通知')
    toggle.setAttribute('role', 'switch')
    toggle.setAttribute('aria-checked', String(info.enabled))
  }
}

globalThis.fleetInbox = { saveDraft, forgetDrafts, clearSent, loadDrafts, drain, outboxView, pushControl }
