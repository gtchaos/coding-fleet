const content = document.querySelector('#content')
const form = document.querySelector('form')
const nav = document.querySelector('nav')
const statusLabel = document.querySelector('#status')
const code = document.querySelector('#code')
const error = document.querySelector('#error')
if (location.protocol === 'https:')
  document.querySelector('#pair-command').textContent += ' --origin ' + location.origin
// Keep stream and mutations on one credential for this page lifetime.
let credential = localStorage.getItem('fleet.device')
window.addEventListener('storage', (event) => {
  if (event.key === 'fleet.device' || event.key === null) location.reload()
})
let source,
  data,
  selected = '',
  tab = 0,
  retry
function status(text) {
  statusLabel.textContent = text
  statusLabel.classList.toggle('live', text === 'Live')
}
function disconnect() {
  clearTimeout(retry)
  source?.abort()
  source = undefined
}
function pair() {
  sheet.close()
  drafts.clear()
  notice.hidden = true
  if (credential === localStorage.getItem('fleet.device')) localStorage.removeItem('fleet.device')
  credential = null
  history.replaceState(null, '')
  returnTab = undefined
  hiddenOffset = undefined
  disconnect()
  data = undefined
  selected = ''
  tab = 0
  content.replaceChildren()
  back.hidden = true
  nav.hidden = true
  search.hidden = true
  filter.value = ''
  filter.hidden = true

  form.hidden = false
  status('Not paired')
}
form.onsubmit = async (event) => {
  event.preventDefault()
  error.textContent = ''
  try {
    const res = await fetch('/pair', {
      redirect: 'error',
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: code.value.trim(),
    })
    if (res.status === 401) {
      error.textContent = 'Invalid or expired code. Request a new code for this address.'
      return
    }
    if (!res.ok) throw Error()
    const token = await res.text()
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw Error()
    credential = token
    localStorage.setItem('fleet.device', credential)
    code.value = ''
    form.hidden = true
    connect()
  } catch {
    error.textContent = 'Pairing unavailable. Check your connection and reload to sign in again.'
  }
}
// A callback from an old stream must never replace the newly selected Run.
async function connect() {
  disconnect()
  const token = credential
  if (!token) return pair()
  status('Connecting')
  const active = new AbortController()
  source = active
  let timeout
  const refresh = () => {
    clearTimeout(timeout)
    timeout = setTimeout(() => active.abort(), 15000)
  }
  try {
    refresh()
    const response = await fetch('/events' + (selected ? '/' + selected : ''), {
      headers: { Authorization: 'Bearer ' + token },
      signal: active.signal,
      redirect: 'error',
    })
    if (source !== active) return
    if (response.status === 401) return pair()
    if (!response.ok) throw Error()
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
    let buffer = ''
    while (source === active) {
      const { done, value } = await reader.read()
      if (source !== active || done) break
      refresh()
      buffer += value
      const records = buffer.split('\n\n')
      buffer = records.pop()
      for (const record of records) {
        if (record.startsWith('event: expired')) return pair()
        if (!record.startsWith('data: ')) continue
        data = JSON.parse(record.slice(6))
        status('Live')
        render()
        if (hiddenOffset !== undefined) {
          window.scrollTo(0, hiddenOffset)
          hiddenOffset = undefined
        }
      }
    }
  } catch {
  } finally {
    clearTimeout(timeout)
    active.abort()
    if (source === active) {
      status('Reconnecting')
      retry = setTimeout(connect, 3000)
    }
  }
}
function add(parent, tag, text, cls = '') {
  const el = document.createElement(tag)
  el.textContent = text
  el.className = cls
  parent.append(el)
  return el
}
const icons = {
  runs: 'M4 5a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-5 4z M8 8h8M8 12h5',
  bell: 'M4 17h16l-2-4V9a6 6 0 1 0-12 0v4zM10 20a2.5 2.5 0 0 0 4 0',
  device: 'M6 4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2z M11 18h2',
  arrow: 'm14 6-6 6 6 6',
  search: 'M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0M16 16l5 5',
  agent: 'M10 4c1 6 2 7 8 8-6 1-7 2-8 8-1-6-2-7-8-8 6-1 7-2 8-8ZM18 2v6m-3-3h6M19 16v5m-2.5-2.5h5',
  terminal: 'm4 6 6 6-6 6 M13 18h7',
  leader: 'm12 3 9 16-9-5-9 5z',
  review: 'm4 12 5 5L20 6',
  folder: 'M3 6a2 2 0 0 1 2-2h5l3 3h6a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
  eye: 'M2 12Q12-3 22 12 12 27 2 12 M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0',
}
function icon(parent, key) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  const path = document.createElementNS(svg.namespaceURI, 'path')
  path.setAttribute('d', icons[key])
  svg.append(path)
  parent.prepend(svg)
}
const search = document.querySelector('#search')
const filter = document.querySelector('#filter')
icon(search, 'search')
search.onclick = () => {
  filter.hidden = !filter.hidden
  filter.value = ''
  if (!filter.hidden) {
    window.scrollTo(0, 0)
    filter.focus()
  }
  render()
}
filter.oninput = render
filter.onkeydown = (event) => {
  if (event.key === 'Enter') filter.blur()
  if (event.key === 'Escape') search.click()
}
history.scrollRestoration = 'manual'
let listOffset = 0
let hiddenOffset
let returnTab
window.addEventListener('popstate', (event) => {
  if (form.hidden) go(returnTab ?? tab, event.state?.run ?? '')
  returnTab = undefined
})
const back = document.querySelector('#back')
icon(back, 'arrow')
back.onclick = () => (history.state?.run ? history.back() : go(tab))
Array.from(nav.children).forEach((button, index) => {
  icon(button, ['runs', 'bell', 'device'][index])
  button.onclick = () => {
    if (selected && history.state?.run) {
      returnTab = index
      history.back()
    } else go(index)
  }
})
const badge = add(nav.children[1], 'span', '', 'count')
function go(index, id = '') {
  sheet.close()
  notice.hidden = true
  const restoring = selected && !id && tab === index
  if (id && !selected) listOffset = scrollY
  hiddenOffset = undefined
  if (tab !== index) filter.value = ''
  tab = index
  selected = id
  filter.hidden = true
  search.hidden = !!id || index === 2
  back.hidden = !id
  window.scrollTo(0, 0)
  content.replaceChildren()
  if (data && (!id || data.snapshot.current?.id === id)) render()
  else add(content, 'p', 'Loading…')
  if (restoring) window.scrollTo(0, listOffset)
  connect()
}
const clock = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' })
function stamp(value) {
  const date = new Date(value)
  if (!Number.isFinite(+date)) return ''
  return date.toDateString() === new Date().toDateString()
    ? clock.format(date)
    : date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}
function avatar(parent, name) {
  const el = add(parent, 'span', '', 'avatar')
  icon(el, name === 'leader' ? 'leader' : name === 'review' ? 'review' : 'terminal')
}
function conversation(run, current) {
  if (!current) {
    add(content, 'p', 'Run unavailable. Return to Runs to refresh.')
    return
  }
  add(content, 'h1', run.title)
  for (const [index, question] of current.decisions.entries()) {
    const gate = data.allow.includes('decision') && current.questions.find((q) => q.index === index)
    const card = add(content, 'aside', '')
    icon(add(card, 'strong', gate ? 'Needs you' : 'Needs you · Answer on host'), 'bell')
    add(card, 'p', question)
    if (gate) button(card, 'Answer', () => compose('decision', { gate: gate.id }, gate))
  }
  const group = add(content, 'section', '', 'agents')
  for (const p of current.participants) {
    const row = add(group, 'div', '', 'agent')
    avatar(row, p.name)
    const label = add(row, 'div', '')
    add(label, 'strong', p.name)
    add(label, 'small', p.tool)
    add(row, 'span', p.state.replaceAll('_', ' '), 'state ' + p.state)
    if (p.actions) add(row, 'small', p.actions + ' tool calls · ' + p.recent.join(' / '), 'steps')
    const chat = p.expected && data.allow.includes('chat')
    const stop = p.attempt && data.allow.includes('stop')
    if (chat || stop) {
      const actions = add(row, 'div', '', 'actions')
      if (chat) button(actions, 'Message', () => compose('chat', { name: p.name, expected: p.expected }))
      if (stop) button(actions, 'Stop', () => compose('stop', { name: p.name, attempt: p.attempt }), 'stop')
    }
  }
  const heading = add(content, 'h2', 'Conversation')
  if (!data.allow.length) icon(add(heading, 'small', 'Read only'), 'eye')
  const pending = sessionStorage.getItem(pendingKey(data.device, run.id))
  if (pending) button(heading, 'Check delivery', () => checkDelivery(run.id, pending))
  if (!current.messages.length) add(content, 'p', 'No recent messages.')
  for (const m of current.messages) {
    const mine = m.from === 'user'
    const row = add(content, 'article', '', mine ? 'mine' : 'reply')
    if (!mine) icon(add(row, 'span', '', 'avatar'), 'agent')
    const block = add(row, 'div', '')
    const meta = add(block, 'small', mine ? 'You → ' + m.to : m.from)
    add(meta, 'time', stamp(m.at))
    add(block, 'p', m.body)
  }
}
function render() {
  if (!data) return
  const pinned =
    selected && content.querySelector('article') && document.documentElement.scrollHeight - innerHeight - scrollY < 32
  const { workspace, device, snapshot } = data
  const { runs, current, unavailable } = snapshot
  const needs = runs.reduce((n, r) => n + r.needs, 0)
  form.hidden = true
  content.replaceChildren()
  badge.hidden = !needs
  badge.textContent = String(needs)
  Array.from(nav.children).forEach((button, i) => {
    button.setAttribute('aria-current', String(i === tab))
  })
  nav.hidden = false
  search.hidden = !!selected || tab === 2
  if (!search.hidden && filter.value) filter.hidden = false
  back.hidden = !selected
  icon(add(content, 'div', workspace, 'workspace'), 'folder')
  if (selected) {
    conversation(
      runs.find((r) => r.id === selected),
      current,
    )
    if (pinned) window.scrollTo(0, document.documentElement.scrollHeight)
    return
  }
  add(content, 'h1', ['Runs', 'Needs you', 'This device'][tab])
  if (tab === 2) {
    const card = add(content, 'section', '', 'device')
    icon(add(card, 'strong', data.allow.length ? 'Observe · ' + data.allow.join(' · ') : 'Read-only access'), 'eye')
    add(card, 'p', 'To disconnect this browser, run this command on the host.')
    add(card, 'code', 'fleet remote revoke ' + device)
    return
  }
  const query = filter.value.trim().toLowerCase()
  const visible = runs.filter((r) => (!tab || r.needs) && r.title.toLowerCase().includes(query))
  if (unavailable) add(content, 'p', unavailable + ' unavailable. Check Fleet on the host.')
  if (!visible.length) {
    const empty = add(content, 'div', '', 'empty')
    icon(empty, tab ? 'review' : 'runs')
    add(empty, 'strong', query ? 'No matching runs' : tab ? 'All caught up' : 'No saved runs')
    add(
      empty,
      'p',
      query
        ? 'Try a different title.'
        : tab
          ? 'No decisions waiting for you.'
          : 'Start a run on your host to see it here.',
    )
    return
  }
  const list = add(content, 'section', '', 'list')
  for (const r of visible) {
    const row = add(list, 'button', '', 'run')
    icon(add(row, 'span', '', r.needs ? 'avatar pending-icon' : 'avatar'), r.needs ? 'bell' : 'runs')
    const body = add(row, 'div', '')
    add(body, 'strong', r.title)
    const meta = add(body, 'div', '', 'meta')
    add(
      meta,
      'span',
      r.needs ? r.needs + ' pending' : r.state.replaceAll('_', ' '),
      'state ' + (r.needs ? 'attention' : r.state),
    )
    add(meta, 'span', r.agents + (r.agents === 1 ? ' agent' : ' agents'))
    add(row, 'time', stamp(r.updated))
    row.onclick = () => {
      history.pushState({ run: r.id }, '')
      go(tab, r.id)
    }
  }
}
const sheet = document.querySelector('dialog')
const notice = document.querySelector('#notice')
const drafts = new Map()
const pendingKey = (device, run) => 'fleet.pending.' + device + '.' + run
let noticeTimer
function notify(text) {
  clearTimeout(noticeTimer)
  notice.textContent = text
  notice.hidden = false
  noticeTimer = setTimeout(() => {
    notice.hidden = true
  }, 5000)
}
function button(parent, label, click, cls = '') {
  const control = add(parent, 'button', label, 'action ' + cls)
  control.type = 'button'
  control.onclick = click
  return control
}
async function request(action, input) {
  try {
    const result = await fetch('/actions/' + action, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + credential },
      body: JSON.stringify(input),
    })
    if (result.ok) return await result.json()
    if (result.status < 500) return { status: 'refused', code: result.status }
  } catch {}
  return { status: 'unknown' }
}
async function checkDelivery(runId, requestId) {
  const device = data.device
  const key = pendingKey(device, runId)
  const result = await request('receipt', { runId, requestId })
  if (data?.device !== device || selected !== runId || sessionStorage.getItem(key) !== requestId) return
  if (result.status === 'queued') {
    sessionStorage.removeItem(key)
    for (const [id, draft] of drafts) if (draft.requestId === requestId) drafts.delete(id)
    notify('Message queued')
    render()
  } else if (!sheet.open) {
    sheet.replaceChildren()
    add(sheet, 'h2', 'Delivery unknown').id = 'action-title'
    add(
      sheet,
      'p',
      'Check the conversation on the host first. Clearing this warning cannot cancel a message already in transit. Sending it again may duplicate work.',
    )
    const actions = add(sheet, 'div', '', 'actions')
    button(actions, 'Keep checking', () => sheet.close())
    button(
      actions,
      'Clear warning',
      () => {
        if (sessionStorage.getItem(key) === requestId) sessionStorage.removeItem(key)
        for (const [id, draft] of drafts) if (draft.requestId === requestId) drafts.delete(id)
        sheet.close()
        render()
      },
      'stop',
    )
    sheet.showModal()
  }
}
function compose(action, target, gate) {
  const runId = selected
  const device = data.device
  const key = pendingKey(device, runId)
  const chat = action === 'chat'
  const stop = action === 'stop'
  const id = JSON.stringify([device, runId, action, target])
  const draft = drafts.get(id) ?? { message: '' }
  drafts.set(id, draft)
  const title = stop ? 'Stop ' + target.name + '?' : chat ? 'Message ' + target.name : 'Answer decision'
  sheet.replaceChildren()
  const heading = add(sheet, 'h2', title)
  heading.id = 'action-title'
  const explanation = stop
    ? 'Only this attempt will be stopped. Other agents can keep working.'
    : chat
      ? 'Instructions may run commands or change files.'
      : gate.body
  add(sheet, 'p', explanation)
  const feedback = add(sheet, 'p', '', 'feedback')
  feedback.setAttribute('role', 'status')
  let field
  if (!stop) {
    if (gate?.options.length) {
      field = add(sheet, 'select', '')
      for (const option of gate.options) add(field, 'option', option).value = option
      if (draft.message) field.value = draft.message
    } else {
      field = add(sheet, chat ? 'textarea' : 'input', '')
      field.maxLength = 4000
      field.value = draft.message
      field.placeholder = chat ? 'Write a message…' : 'Your answer'
    }
    field.setAttribute('aria-label', title)
    field.oninput = () => {
      draft.message = field.value
    }
    if (draft.requestId) field.disabled = true
  }
  const actions = add(sheet, 'div', '', 'actions')
  const cancel = button(actions, 'Cancel', () => sheet.close())
  const submit = button(
    actions,
    stop ? 'Stop attempt' : draft.requestId ? 'Retry same message' : chat ? 'Send' : 'Answer',
    submitAction,
    stop ? 'stop' : 'primary',
  )
  sheet.showModal()
  if (field && !field.disabled) field.focus()
  async function submitAction() {
    if (!stop && !field.value.trim()) {
      feedback.textContent = 'Enter a message first.'
      return
    }
    const body = { runId, ...target }
    if (!stop) body.message = field.value
    if (chat) {
      const pending = sessionStorage.getItem(key)
      if (pending && pending !== draft.requestId) {
        feedback.textContent = 'Check delivery of the last message before sending another.'
        return
      }
      draft.requestId ??= crypto.randomUUID()
      body.requestId = draft.requestId
      sessionStorage.setItem(key, draft.requestId)
    }
    cancel.disabled = submit.disabled = true
    if (field) field.disabled = true
    feedback.textContent = 'Submitting…'
    let result = await request(action, body)
    if (chat && result.status === 'unknown') {
      const receipt = await request('receipt', { runId, requestId: body.requestId })
      if (receipt.status === 'queued') result = receipt
    }
    const success = ['queued', 'recorded', 'requested'].includes(result.status)
    if (success && drafts.get(id) === draft) drafts.delete(id)
    if (chat && sessionStorage.getItem(key) === body.requestId && (success || result.status === 'refused'))
      sessionStorage.removeItem(key)
    if (!sheet.open || !submit.isConnected || selected !== runId || data?.device !== device) {
      if (data?.device === device && selected === runId) render()
      return
    }
    if (success) {
      sheet.close()
      notify({ queued: 'Message queued', recorded: 'Decision recorded', requested: 'Stop requested' }[result.status])
      connect()
      return
    }
    cancel.disabled = false
    if (result.status === 'refused') {
      delete draft.requestId
      feedback.textContent = 'Request refused. Refresh the run and check access.'
    } else {
      feedback.textContent = 'Delivery unknown. Check the latest run state before retrying.'
      if (chat) {
        submit.textContent = 'Retry same message'
        submit.disabled = false
      }
    }
    render()
  }
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    sheet.close()
    disconnect()
    if (data) hiddenOffset = scrollY
    content.replaceChildren()
    data = undefined
    status('Paused')
  } else if (form.hidden) connect()
})
window.addEventListener('pageshow', (event) => {
  if (event.persisted && form.hidden) connect()
})
connect()
