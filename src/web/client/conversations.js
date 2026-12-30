// Conversation navigation owns a separate history entry. A cold open
// validates the saved target before restoring text or issuing any action.
globalThis.fleetChats = (() => {
  const prefix = '/conversations'
  function key(info, kind, id = '') {
    return 'fleet.conversation.v1.' + JSON.stringify([info.host, info.origin, info.workspace, info.id, kind, id])
  }
  function select(id, replace = false) {
    const info = fleetTarget.load().info
    const state = { page: 6, child: true, conversation: id, scope: key(info, 'last') }
    if (replace) history.replaceState(state, '')
    else history.pushState(state, '')
    localStorage.setItem(state.scope, id)
    go(6)
  }
  function restore(info) {
    const id = localStorage.getItem(key(info, 'last'))
    if (id) select(id)
    else connect(true)
  }
  function leave() {
    const info = fleetTarget.load()?.info
    if (info) localStorage.removeItem(key(info, 'last'))
  }
  async function list(parent, query) {
    const target = fleetTarget.load().info
    const pending = localStorage.getItem(key(target, 'draft', 'new'))
    if (data.allow.includes('create'))
      button(parent, pending ? 'Open saved draft' : '＋ New chat', () => select('new'), 'primary')
    const rows = add(parent, 'section', 'Loading conversations…', 'list')
    try {
      const all = await fleetResource(prefix)
      if (!parent.isConnected) return
      rows.textContent = ''
      for (const item of all) {
        const label = item.title || 'Untitled chat'
        if (!label.toLowerCase().includes(query)) continue
        const row = button(rows, '', () => select(item.conversation), 'tool-row')
        const title = add(row, 'div', '')
        add(title, 'strong', (item.unread ? '● ' : '') + label)
        add(title, 'small', item.state + ' · ' + new Date(item.updatedAt).toLocaleString())
      }
      if (!all.length && !pending) add(rows, 'p', 'No conversations yet.')
    } catch {
      rows.textContent = 'Conversations unavailable.'
      button(rows, 'Refresh', connect)
    }
  }
  function composer(info, id, agents, active) {
    const draftKey = key(info, 'draft', id)
    const fresh = id === 'new'
    let previous = localStorage.getItem(draftKey)
    const draft = JSON.parse(previous || '{}')
    const wrapper = add(dock, 'div', '', 'composer')
    const input = add(wrapper, 'textarea', '')
    input.setAttribute('aria-label', 'Message')
    input.placeholder = 'Message'
    input.value = draft.body ?? ''
    const bar = add(wrapper, 'div', '', 'composer-bar')
    const picker = fresh ? add(bar, 'select', '') : null
    if (picker) {
      picker.setAttribute('aria-label', 'Agent')
      for (const agent of agents) add(picker, 'option', agent).value = agent
      picker.value = agents.includes(draft.agent) ? draft.agent : (agents[0] ?? '')
    }
    const note = add(bar, 'small', '')
    const submit = button(bar, 'Send', send, 'primary')
    dock.hidden = false
    function sync() {
      input.readOnly = !!draft.requestId
      if (picker) picker.disabled = input.readOnly
      submit.textContent = input.readOnly ? 'Check delivery' : 'Send'
      submit.disabled = !input.readOnly && (!input.value.trim() || (picker && !picker.value))
    }
    function save() {
      try {
        if (localStorage.getItem(draftKey) !== previous) {
          note.textContent = 'Draft changed in another tab. Copy your text before reopening.'
          return false
        }
        const value = input.value || draft.requestId ? JSON.stringify(draft) : null
        if (value === null) localStorage.removeItem(draftKey)
        else localStorage.setItem(draftKey, value)
        previous = value
        return true
      } catch {
        note.textContent = 'Cannot save draft on this phone.'
        return false
      }
    }
    input.oninput = () => {
      if (draft.requestId) return
      // Tabs opening the same draft must submit the same receipt key.
      if (input.value !== draft.body || picker?.value !== draft.agent) draft.deliveryId = crypto.randomUUID()
      draft.body = input.value
      if (picker) draft.agent = picker.value
      save()
      sync()
    }
    if (picker) picker.onchange = input.oninput
    sync()
    async function send() {
      if (submit.disabled || !active()) return
      const check = !!draft.requestId
      if (!check) {
        input.oninput()
        draft.requestId = draft.deliveryId ?? crypto.randomUUID()
        delete draft.deliveryId
        if (!save()) {
          delete draft.requestId
          return
        }
      }
      sync()
      submit.disabled = true
      note.textContent = check ? 'Checking…' : 'Sending…'
      const saved = localStorage.getItem(draftKey)
      let receipt
      try {
        receipt = await fleetConnection.confirm(
          check ? undefined : () => fleetResource(fresh ? prefix : prefix + '/' + id + '/messages', draft),
          () => fleetResource(prefix + '/receipts/' + draft.requestId),
          active,
        )
      } catch (error) {
        if (['400', '403', '404', '409'].includes(error.message)) {
          if (!active()) return
          delete draft.requestId
          if (localStorage.getItem(draftKey) === saved) save()
          note.textContent = 'Message declined. Check Host policy and agent availability.'
          sync()
          return
        }
      }
      if (!active()) return
      if (!receipt?.conversation || (!fresh && receipt.conversation !== id)) {
        note.textContent = 'Delivery unknown. Check again before sending another message.'
        sync()
        return
      }
      if (localStorage.getItem(draftKey) === saved) localStorage.removeItem(draftKey)
      select(receipt.conversation, true)
    }
    if (draft.requestId) void send()
  }
  async function open(controller, saved) {
    const { signal } = controller
    const active = () => controller === lifecycle.current && !signal.aborted
    const id = history.state?.conversation
    const scope = key(saved.info, 'last')
    if (!id || history.state.scope !== scope) return go(0)
    const info = await fleetResource('/descriptor', undefined, signal)
    if (!active()) return
    if (!fleetTarget.matches(saved.info, info)) return pair()
    const allow = info.allow
    const path = prefix + '/' + id
    nav.hidden = search.hidden = form.hidden = true
    back.hidden = false
    project.textContent = info.workspaceName
    hideDock()
    content.replaceChildren()
    failures = 0
    status('Live')
    if (id === 'new') {
      add(content, 'h1', 'New chat')
      const agents = allow.includes('create') ? await fleetResource(prefix + '/agents', undefined, signal) : []
      if (!active()) return
      if (!agents.length) {
        add(content, 'p', 'No compatible agent available. Check agent installation and pairing on the Host.')
        return
      }
      composer(info, id, agents, active)
      return
    }
    const identity = add(content, 'details', '')
    add(identity, 'summary', 'Identity')
    add(identity, 'p', 'Conversation ' + id)
    const attemptId = add(identity, 'p', '')
    const cursor = key(info, 'position', id)
    const timeline = add(content, 'section', '', 'timeline')
    const live = add(content, 'section', '')
    const controls = add(content, 'section', '', 'actions')
    let items = [],
      more = true,
      last,
      state,
      instance
    let offered = ''
    const command = async (method, body) => {
      controls.replaceChildren()
      try {
        const result = await fleetResource(path + '/' + method, body)
        if (!active()) return
        if (result === false) notify('Already handled or no longer available.')
        connect()
      } catch {
        if (active()) {
          notify('Check the current state before retrying.')
          connect()
        }
      }
    }
    function paint(stream) {
      const pinned = atBottom()
      live.replaceChildren()
      if (stream?.streaming) {
        add(live, 'small', [stream.phase, stream.progress, stream.tools?.at(-1)].filter(Boolean).join(' · '))
        if (stream.text) globalThis.renderMarkdown(add(live, 'div', '', 'markdown'), stream.text)
      }
      const attempt = stream?.turnId,
        prompt = stream?.permission
      if (attempt) attemptId.textContent = 'Attempt ' + attempt
      const next = JSON.stringify([attempt, stream?.streaming, prompt, stream?.needsApproval, last])
      if (next !== offered) {
        offered = next
        controls.replaceChildren()
        if (stream?.needsApproval) add(controls, 'p', 'Approval needed on Host')
        if (attempt && prompt && allow.includes('approval')) {
          add(controls, 'p', prompt.title)
          for (const choice of prompt.once ?? [])
            button(controls, prompt.labels[choice], () =>
              command('permissions', { attempt, request: prompt.id, choice }),
            )
        }
        if (attempt && stream.streaming && allow.includes('stop'))
          button(controls, 'Stop reply', () => command('stop', { attempt }))
        if (last && allow.includes('chat')) button(controls, 'Mark read', () => command('read', { item: last }))
      }
      if (pinned) main.scrollTop = main.scrollHeight
    }
    function draw() {
      timeline.replaceChildren()
      if (more && items.length)
        button(timeline, 'Earlier messages', async () => {
          const before = items[0].id
          const page = await fleetResource(path + '/history/' + before).catch(() => null)
          if (!active() || items[0]?.id !== before) return
          if (!page) return notify('Earlier messages unavailable.')
          const height = main.scrollHeight
          items.unshift(...page.items)
          more = page.items.length === 50
          draw()
          main.scrollTop += main.scrollHeight - height
        })
      for (const item of items) {
        const mine = item.from === 'user'
        const row = add(timeline, 'article', '', mine ? 'mine' : 'reply')
        const block = add(row, 'div', '')
        add(block, 'small', [mine ? 'You' : item.from, stamp(item.createdAt), item.phase].filter(Boolean).join(' · '))
        if (mine) add(block, 'p', item.body ?? '')
        else globalThis.renderMarkdown(add(block, 'div', '', 'markdown'), item.body ?? '')
        for (const marker of item.images ?? []) {
          const show = button(block, 'View image ' + marker, async () => {
            if (show.disabled || !active()) return
            show.disabled = true
            try {
              const result = await fleetResource(path + '/attachments/' + item.id + '/' + marker, undefined, signal)
              if (!active() || !block.isConnected) return
              if (!/^image\/(png|jpeg|gif|webp)$/.test(result.mimeType)) throw Error()
              const bytes = Uint8Array.from(atob(result.data), (ch) => ch.charCodeAt(0))
              const image = add(block, 'img', '', 'conversation-image')
              image.alt = 'Image ' + marker
              const url = URL.createObjectURL(new Blob([bytes], { type: result.mimeType }))
              const release = () => URL.revokeObjectURL(url)
              image.onload = release
              image.onerror = release
              image.src = url
              show.hidden = true
            } catch {
              if (active()) notify('Image unavailable.')
            } finally {
              show.disabled = false
            }
          })
        }
        if (item.run) {
          add(block, 'small', 'Run ' + item.run)
          button(block, 'Open Run', () => {
            history.pushState({ page: 0, run: item.run }, '')
            go(0, item.run)
          })
        }
      }
    }
    async function refresh(first = false) {
      const page = await fleetResource(path + '/history', undefined, signal)
      if (!active()) return
      const pinned = atBottom()
      const start = items.findIndex((item) => item.id === page.items[0]?.id)
      if (start < 0) more = page.items.length === 50
      items = [...items.slice(0, Math.max(start, 0)), ...page.items]
      last = items.at(-1)?.id
      if (first && page.send) composer(info, id, [], active)
      draw()
      paint(page.stream)
      const position = first ? localStorage.getItem(cursor) : null
      if (position !== null) main.scrollTop = Number(position)
      else if (first || pinned) main.scrollTop = main.scrollHeight
    }
    await refresh(true)
    if (!active()) return
    main.addEventListener(
      'scroll',
      () => {
        if (!active()) return
        if (atBottom()) localStorage.removeItem(cursor)
        else localStorage.setItem(cursor, String(main.scrollTop))
      },
      { signal },
    )
    const opening = setTimeout(() => controller.abort(), 15000)
    const res = await fetch(path + '/events', {
      headers: { Authorization: 'Bearer ' + saved.token },
      signal,
      redirect: 'error',
      credentials: 'omit',
    }).finally(() => clearTimeout(opening))
    if (!res.ok) throw Error(String(res.status))
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
    let buffer = ''
    while (active()) {
      const timeout = setTimeout(() => controller.abort(), 15000)
      const { value, done } = await reader.read().finally(() => clearTimeout(timeout))
      if (done) break
      buffer += value
      const records = buffer.split('\n\n')
      buffer = records.pop()
      for (const record of records) {
        if (!active()) return
        if (record.startsWith('event: expired')) return pair()
        if (record.startsWith('event: stale')) {
          status('Offline')
          continue
        }
        if (!record.startsWith('data: ')) continue
        const frame = JSON.parse(record.slice(6))
        const current = frame.snapshot
        if (last !== current.last || (instance && (instance !== frame.instance || state !== current.state)))
          await refresh()
        if (!active()) return
        status('Live')
        state = current.state
        instance = frame.instance
        paint(current.stream)
      }
    }
    throw Error('Disconnected')
  }
  return { list, open, restore, leave }
})()
