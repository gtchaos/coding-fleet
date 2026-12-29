// Persist only chat text and explicit send intents. Scope both to this pairing.
// Ordinary drafts never acquire a request ID or leave the device on reconnect.
let loadedDevice,
  draining = false
function saveDrafts() {
  if (!loadedDevice) return false
  try {
    const rows = [...drafts].filter(
      ([key, d]) => ['create', 'chat'].includes(JSON.parse(key)[2]) && (d.message || d.requestId),
    )
    localStorage.setItem('fleet.drafts.' + loadedDevice, JSON.stringify(rows))
    return true
  } catch {
    notify('Could not save drafts on this device.')
    return false
  }
}
function loadDrafts(device) {
  if (loadedDevice === device) return
  drafts.clear()
  loadedDevice = device
  try {
    const rows = JSON.parse(localStorage.getItem('fleet.drafts.' + device) ?? '[]')
    for (const [key, draft] of rows) {
      const [owner, run, action] = JSON.parse(key)
      if (owner !== device || !['chat', 'create'].includes(action)) continue
      if (draft.requestId && !draft.outbox) {
        draft.uncertain = true
        sessionStorage.setItem(pendingKey(device, run), draft.requestId)
      }
      drafts.set(key, draft)
    }
  } catch {}
}
function queued() {
  return [...drafts].filter(([, d]) => d.outbox).sort((a, b) => a[1].outbox.time - b[1].outbox.time)
}
async function drain(device) {
  if (draining || !navigator.onLine) return
  draining = true
  try {
    for (const [id, draft] of queued()) {
      if (data?.device !== device || !draft.outbox || drafts.get(id) !== draft) return
      const [, run, action] = JSON.parse(id)
      const key = pendingKey(device, run)
      const { body } = draft.outbox
      if (!data.allow.includes(action) || sessionStorage.getItem(key)) return
      // Once the request may have reached the host, resolve via the receipt.
      delete draft.outbox
      draft.uncertain = true
      sessionStorage.setItem(key, draft.requestId)
      saveDrafts()
      let result = await request(action, body)
      if (data?.device !== device || drafts.get(id) !== draft) return
      if (result.status === 'unknown') result = await receipt(run, draft.requestId)
      if (data?.device !== device || drafts.get(id) !== draft) return
      if (result.status === 'queued') {
        sessionStorage.removeItem(key)
        drafts.delete(id)
        notify('Offline message delivered')
      } else if (result.status === 'refused') {
        sessionStorage.removeItem(key)
        delete draft.requestId
        delete draft.uncertain
        notify('Offline message refused. Check the draft.')
      } else notify('Delivery unknown. Check activity.')
      saveDrafts()
      if (activeDraft === draft) hideDock()
      render()
      if (result.status !== 'queued') break
    }
  } finally {
    draining = false
  }
}
function outboxView() {
  for (const [id, draft] of drafts) {
    if (!draft.requestId) continue
    const [, run] = JSON.parse(id)
    const item = add(content, 'section', '', 'device')
    add(item, 'strong', draft.outbox ? 'Queued on phone' : 'Check delivery')
    add(item, 'p', draft.message.slice(0, 100))
    if (draft.outbox)
      button(item, 'Return to drafts', () => {
        if (!draft.outbox) return
        delete draft.outbox
        delete draft.requestId
        saveDrafts()
        render()
      })
    else button(item, 'Check delivery', () => checkDelivery(run, draft.requestId))
  }
}
async function pushControl(parent) {
  if (!navigator.serviceWorker || !window.PushManager) return
  const info = await request('pushKey', {})
  if (!info.key || !parent.isConnected) return
  const toggle = button(parent, info.enabled ? 'Disable notifications' : 'Enable notifications', async () => {
    toggle.disabled = true
    try {
      if (!info.enabled && (await Notification.requestPermission()) !== 'granted') throw Error()
      await navigator.serviceWorker.register('/push.js')
      const registration = await navigator.serviceWorker.ready
      const current = await registration.pushManager.getSubscription()
      const subscription = info.enabled
        ? null
        : (current ??
          (await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: info.key })))
      const result = await request('push', { subscription })
      if (result.enabled !== !info.enabled) throw Error()
      if (info.enabled) await current?.unsubscribe()
      render()
    } catch {
      notify('Notifications unavailable. Check browser permissions.')
      toggle.disabled = false
    }
  })
}
