// A page talks directly to each explicitly paired Host. Opening the picker
// reads summaries only and never subscribes to another Host's live output.
globalThis.fleetHosts = (() => {
  const picker = document.querySelector('#hosts')
  const heading = document.querySelector('#switch-host')
  let pending, switchHost
  function label() {
    const info = fleetTarget.load()?.info
    heading.hidden = !fleetTarget.suffix
    heading.textContent = (info ? new URL(info.origin).host + ' · ' + info.workspaceName : 'Hosts') + ' ▾'
    heading.title = info?.origin ?? location.origin
  }
  function close() {
    pending?.abort()
    pending = undefined
    picker.close()
    picker.replaceChildren()
  }
  function forget(entry, active) {
    if (
      !window.confirm(
        'Remove this pairing and its local drafts from this browser? This does not revoke access on the Host or stop any work.',
      )
    )
      return
    if (active) pair(true)
    fleetTarget.forget(entry, true)
    if (active) {
      credential = null
      pair()
    }
    if (pending) open()
  }
  function open(address = '', invitation = '') {
    if (!fleetTarget.suffix) return
    close()
    const controller = new AbortController()
    const current = () => pending === controller
    pending = controller
    picker.oncancel = close
    const top = add(picker, 'div', '', 'actions')
    add(top, 'h2', 'Hosts')
    button(top, 'Done', close)
    const list = add(picker, 'div', '', 'host-list')
    const saved = fleetTarget.entries()
    const rows = saved.map((entry) => {
      const { info } = entry
      const card = add(list, 'section', '', 'device')
      add(card, 'strong', new URL(info.origin).host)
      add(card, 'small', info.workspaceName + ' · ' + info.host.slice(0, 8))
      const details = add(card, 'p', 'Checking…')
      const actions = add(card, 'div', '', 'actions')
      const active = fleetTarget.key(info) === fleetTarget.state({}).target
      const pick = button(actions, active ? 'Current' : 'Open', () => activate(entry))
      pick.disabled = true
      button(actions, 'Pair again', () => open(info.origin))
      button(actions, 'Forget', () => forget(entry, active))
      return { entry, details, pick, active }
    })
    if (!saved.some((entry) => entry.info.origin === location.origin)) add(list, 'p', location.host + ' · Not paired')
    add(picker, 'h2', 'Pair a host')
    const origin = add(picker, 'input', '', 'picker')
    origin.type = 'url'
    origin.setAttribute('aria-label', 'Host origin')
    origin.autocapitalize = 'off'
    origin.autocomplete = 'off'
    origin.spellcheck = false
    origin.placeholder = 'https://host.' + fleetTarget.suffix
    origin.value = address
    const command = add(picker, 'code', '')
    const code = add(picker, 'input', '', 'picker')
    code.setAttribute('aria-label', 'Host pairing code')
    code.placeholder = 'Pairing code'
    code.autocomplete = 'off'
    code.autocapitalize = 'off'
    code.spellcheck = false
    code.maxLength = 16
    code.value = invitation
    function refresh() {
      command.textContent =
        origin.value === location.origin ? 'fleet pair' : 'fleet pair --page-origin ' + location.origin
    }
    origin.oninput = () => {
      code.value = ''
      refresh()
    }
    refresh()
    const notice = add(
      picker,
      'p',
      'Enter the code issued on this exact Host. Pairing again replaces this browser’s access there.',
    )
    async function activate(entry) {
      try {
        await fleetTarget.verify(entry, AbortSignal.any([controller.signal, AbortSignal.timeout(7000)]))
        if (!current()) return
        close()
        switchHost(entry)
      } catch {
        if (current()) notice.textContent = 'Host unavailable or identity changed. Verify the address and pair again.'
      }
    }
    const pairButton = button(
      picker,
      'Connect host',
      async () => {
        if (pairButton.disabled) return
        const target = origin.value.trim().replace(/\/$/, '')
        if (!fleetTarget.accepts(target) || !target.startsWith('https://')) {
          notice.textContent = 'Enter an exact HTTPS origin in this tailnet.'
          return
        }
        const value = code.value.trim()
        if (!/^[a-zA-Z0-9_-]{16}$/.test(value)) {
          notice.textContent = 'Enter the 16-character pairing code.'
          return
        }
        pairButton.disabled = origin.disabled = code.disabled = true
        const existing = saved.find((item) => item.info.origin === target)
        try {
          const res = await fleetTarget.exchange(
            target,
            value,
            existing ?? null,
            AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
          )
          if (!current()) return
          if (!res.ok) {
            if (existing && res.headers.get('X-Fleet-Device') === 'expired') {
              notice.textContent = 'Pairing expired. Forget this Host before pairing it again.'
            } else notice.textContent = 'Check the code and the allowed page origin on this Host.'
            return
          }
          const entry = await fleetTarget.save(await res.text(), target, existing ?? null)
          if (!current()) return
          close()
          switchHost(entry)
        } catch {
          if (current()) notice.textContent = 'Pairing unavailable. Check the address and network.'
        } finally {
          pairButton.disabled = origin.disabled = code.disabled = false
        }
      },
      'primary',
    )
    picker.showModal()
    const queue = rows.slice()
    async function inspect() {
      while (current() && queue.length) {
        const { entry, details, pick, active } = queue.shift()
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(7000)])
        try {
          const info = await fleetTarget.verify(entry, signal)
          if (!current()) return
          if (!Array.isArray(info.features)) throw Error('Unsupported')
          const parts = []
          const summaries = []
          function group(label, items, title) {
            parts.push(items.length + ' ' + (items.length === 1 ? label.slice(0, -1) : label))
            if (items.length) summaries.push({ label, items, title })
          }
          async function summary(path) {
            const res = await fleetTarget.send(path, { signal }, entry)
            if (!res.ok) throw Error(String(res.status))
            return res.json()
          }
          if (info.allow.includes('read') || info.allow.includes('chat')) {
            if (!info.features.includes('conversations')) throw Error('Unsupported')
            const chats = await summary('/conversations')
            group('chats', chats, (item) => item.title || 'Untitled chat')
            const runs = await summary('/runs')
            group('runs', runs, (item) => item.title || item.id)
          }
          if (info.allow.includes('terminal')) {
            if (!info.features.includes('terminals')) throw Error('Unsupported')
            group('shells', (await summary('/terminals')).items, (item) => item.terminalId.slice(0, 8))
          }
          if (!current()) return
          pick.disabled = active
          details.textContent = parts.join(' · ') || 'Status only'
          if (summaries.length) {
            const inventory = add(details, 'details', '')
            add(inventory, 'summary', 'Show items')
            for (const { label, items, title } of summaries) {
              add(inventory, 'strong', label)
              for (const item of items) add(inventory, 'div', title(item))
            }
          }
        } catch (error) {
          if (current())
            details.textContent =
              {
                401: 'Pairing expired',
                403: 'Page access denied',
                404: 'Unsupported Host',
                'Target changed': 'Identity changed',
                Unsupported: 'Unsupported Host',
              }[error.message] ?? 'Offline or unavailable'
        }
      }
    }
    for (let i = 0; i < Math.min(rows.length, 3); i++) void inspect()
  }
  function mount(select) {
    switchHost = select
    heading.onclick = () => open()
    label()
  }
  return { open, close, label, mount, forget }
})()
