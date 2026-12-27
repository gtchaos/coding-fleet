const content = document.querySelector('#content')
const form = document.querySelector('form')
const nav = document.querySelector('nav')
const statusLabel = document.querySelector('#status')
const code = document.querySelector('#code')
const error = document.querySelector('#error')
let source,
  data,
  selected = '',
  tab = 0,
  retry
function status(text) {
  statusLabel.textContent = text
  statusLabel.classList.toggle('live', text === '● Live')
}
function disconnect() {
  clearTimeout(retry)
  source?.abort()
  source = undefined
}
function pair() {
  localStorage.removeItem('fleet.device')
  disconnect()
  data = undefined
  selected = ''
  tab = 0
  content.replaceChildren()
  nav.hidden = true
  form.hidden = false
  status('Not paired')
}
form.onsubmit = async (event) => {
  event.preventDefault()
  error.textContent = ''
  try {
    const res = await fetch('/pair', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: code.value.trim(),
    })
    if (!res.ok) {
      error.textContent = 'Invalid or expired code. Run fleet remote pair again.'
      return
    }
    localStorage.setItem('fleet.device', await res.text())
    code.value = ''
    form.hidden = true
    connect()
  } catch {
    error.textContent = 'Host unavailable. Check your connection.'
  }
}
// A callback from an old stream must never replace the newly selected Run.
async function connect() {
  disconnect()
  const token = localStorage.getItem('fleet.device')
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
        status('● Live')
        render()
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
function go(index, id = '') {
  tab = index
  selected = id
  window.scrollTo(0, 0)
  content.replaceChildren()
  add(content, 'p', 'Loading…')
  connect()
}
Array.from(nav.children).forEach((button, i) => {
  button.onclick = () => go(i)
})
function render() {
  const { workspace, device, snapshot } = data
  const { runs, current, unavailable } = snapshot
  const needs = runs.reduce((n, r) => n + r.needs, 0)
  nav.hidden = true
  form.hidden = true
  content.replaceChildren()
  nav.children[1].textContent = 'Needs you' + (needs ? ' · ' + needs : '')
  Array.from(nav.children).forEach((button, i) => {
    button.setAttribute('aria-current', String(i === tab))
  })
  nav.hidden = false
  if (selected) {
    add(content, 'button', '‹  Back', 'back').onclick = () => go(tab)
    if (!current) {
      add(content, 'p', 'Run unavailable. Return to Runs to refresh.')
      return
    }
    add(content, 'h1', runs.find((r) => r.id === selected).title)
    if (current.decisions.length) {
      add(content, 'h2', 'Needs you · Answer on host')
      for (const q of current.decisions) add(content, 'article', q, 'attention')
    }
    add(content, 'h2', 'Agent activity')
    for (const p of current.participants) {
      const row = add(content, 'article', '')
      add(row, 'em', p.state, p.state)
      add(row, 'strong', p.name + ' · ' + p.tool)
      if (p.actions) add(row, 'small', p.actions + ' tool calls · Latest results: ' + p.recent.join(' / '))
    }
    add(content, 'h2', 'Recent messages · Newest first')
    if (!current.messages.length) add(content, 'p', 'No recent messages.')
    for (const m of [...current.messages].reverse()) {
      const row = add(content, 'article', '')
      add(row, 'strong', m.from + ' → ' + m.to)
      add(row, 'small', new Date(m.at).toLocaleString())
      add(row, 'p', m.body)
    }
    return
  }
  add(content, 'h2', workspace + ' / Observe')
  add(content, 'h1', ['Runs', 'Needs you', 'This device'][tab])
  if (tab === 2) {
    add(content, 'p', 'Read-only access to ' + workspace + '. To disconnect this device, run on the host:')
    add(content, 'code', 'fleet remote revoke ' + device)
    return
  }
  const visible = runs.filter((r) => !tab || r.needs)
  if (!visible.length) add(content, 'p', tab ? 'No decisions waiting.' : 'No saved runs in this workspace.')
  if (unavailable) add(content, 'p', unavailable + ' unavailable. Check Fleet on the host.')
  for (const r of visible) {
    const row = add(content, 'button', '')
    add(row, 'em', r.needs ? r.needs + ' pending' : r.state, r.needs ? 'attention' : r.state)
    add(row, 'strong', r.title)
    add(row, 'small', r.agents + ' agents · ' + new Date(r.updated).toLocaleString())
    row.onclick = () => go(tab, r.id)
  }
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    disconnect()
    content.replaceChildren()
    data = undefined
    status('Paused')
  } else if (form.hidden) connect()
})
window.addEventListener('pageshow', (event) => {
  if (event.persisted && form.hidden) connect()
})
connect()
