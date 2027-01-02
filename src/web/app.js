const header = document.querySelector('header')
const main = document.querySelector('main')
const content = document.querySelector('#content')
const form = document.querySelector('form')
const nav = document.querySelector('nav')
const project = document.querySelector('#project')
const statusLabel = document.querySelector('#status')
const code = document.querySelector('#code')
const error = document.querySelector('#error')
document.documentElement.lang = fleetLabel('en', 'zh-Hans')
form.querySelector('#pair-hint').textContent = fleetLabel(
  'Enter the code from your computer within five minutes.',
  '输入电脑上显示的配对码，五分钟内有效。',
)
form.querySelector('#pair-help').textContent = fleetLabel('Run on your computer to get a code', '如何获取配对码')
form.querySelector('label').textContent = fleetLabel('Pairing code', '配对码')
form.querySelector('button[type=submit]').textContent = fleetLabel('Connect to Fleet', '连接 Fleet')
form.querySelector('.cancel').textContent = fleetLabel('Cancel', '取消')
if (location.protocol === 'https:')
  document.querySelector('#pair-command').textContent += ' --origin ' + location.origin
// Keep stream and mutations on one credential for this page lifetime.
let credential = fleetTarget.load()?.token
window.addEventListener('storage', (event) => {
  if (fleetTarget.changed(event.key)) location.reload()
})
let data,
  selected = '',
  tab = location.hash === '#activity' ? 1 : 0,
  failures = 0,
  replyPreview,
  replyView,
  replyStatus
// Page-local diagnostics. Do not retain URLs, request bodies or raw errors.
let connection = {}
function showConnection() {
  if (tab !== 5 || selected) return
  const line = content.querySelector('.connection-info')
  if (!line) return
  const details = [statusLabel.textContent]
  if (connection.frame) details.push(fleetLabel('Last update ', '更新于 ') + connection.frame.toLocaleTimeString())
  if (connection.latency !== undefined)
    details.push(fleetLabel('First snapshot ', '首次加载 ') + connection.latency + ' ms')
  if (connection.issue) details.push(fleetLabel('Last interruption: ', '上次中断 · ') + connection.issue)
  line.textContent = details.join(' · ')
}
function connectingChat(name) {
  fleetChats.heading(name, true)
  back.hidden = false
  nav.hidden = true
  const loading = content.querySelector('.opening-chat') ?? add(content, 'div', '', 'opening-chat')
  loading.replaceChildren()
  add(loading, 'p', fleetLabel('Connecting to computer…', '正在连接电脑…'), 'connecting-bot').setAttribute(
    'role',
    'status',
  )
}
function status(text, networkFailed = false) {
  // A sheet owns its title while the host is being checked. Keep actual
  // connection failures visible, including when the sheet is still opening.
  const openingSheet = tab === 6 && fleetChats.isSheet(history.state?.conversation)
  header.hidden =
    text === 'Paused' ||
    (text === 'Connecting' &&
      !header.dataset.centered &&
      (!data || openingSheet || !!content.querySelector('.phone-title')))
  if (text !== 'Live' && extras.open && (extras.querySelector('.bot-panel') || extras.querySelector('.bot-picker'))) {
    fleetBotMenu.suspend()
    extras.close()
  }
  statusLabel.dataset.live = String(text === 'Live')
  statusLabel.textContent = fleetLabel(
    text,
    {
      Live: '已连接',
      Connecting: '连接中',
      Offline: '离线',
      Paused: '已暂停',
      Unavailable: '暂不可用',
      Reconnecting: '重新连接中',
      'Not paired': '未配对',
      'Rate limited': '请稍后再试',
    }[text] ?? text,
  )
  const disconnected = networkFailed || (text === 'Offline' && !navigator.onLine)
  if (disconnected && tab === 6 && !openingSheet && topic.hidden) {
    // A cold restore has no verified title yet. Keep Back and the network hint available.
    connectingChat()
  }
  if (header.dataset.centered && disconnected) {
    statusLabel.textContent = location.hostname.endsWith('.ts.net')
      ? fleetLabel('Can’t connect — check Tailscale', '无法连接 — 检查 Tailscale')
      : fleetLabel('Can’t connect — check network', '无法连接 — 检查网络')
  }
  statusLabel.classList.toggle('live', text === 'Live')
  if (['Offline', 'Rate limited', 'Unavailable', 'Reconnecting'].includes(text))
    connection.issue =
      (text === 'Reconnecting' ? fleetLabel('Stream interrupted', '连接中断') : statusLabel.textContent) +
      fleetLabel(' at ', ' ') +
      new Date().toLocaleTimeString()
  showConnection()
  const host = content.querySelector('.host-connection')
  if (host) {
    host.dataset.live = String(text === 'Live')
    host.textContent = statusLabel.textContent
  }
}
const lifecycle = fleetConnection.lifecycle(globalThis, connect)
const { disconnect } = lifecycle
function resume() {
  if (document.hidden || !form.hidden || !credential) return
  if (!navigator.onLine) return status('Offline')
  lifecycle.resume(!data)
}
function forgetPairing(card) {
  button(card, fleetLabel('Forget on this browser', '从此浏览器移除'), () => {
    if (
      !window.confirm(
        fleetLabel(
          'Remove this pairing and its drafts from this browser? Host access and running work will continue.',
          '移除本浏览器的配对和草稿？电脑端授权仍然有效，正在运行的任务会继续。',
        ),
      )
    )
      return
    fleetTarget.forget(true)
    pair()
  })
}
function forgetPreviews() {
  fleetIndex.forget()
  fleetChats.forget()
}
function expiredWorkspace(info) {
  fleetBotMenu.forget()
  forgetPreviews()
  if (!info?.primary) return pair()
  disconnect()
  fleetWorkspaces.unavailable(info.primary)
}
function pair(renew = false) {
  fleetBotMenu.forget()
  forgetPreviews()
  navigation.close()
  fleetWorkbench.detachTerminal()
  fleetWorkbench.closePreview()
  extras.close()
  extras.replaceChildren()
  sheet.replaceChildren()
  viewVersion++
  thread = undefined
  recipient = undefined
  hideDock()
  sheet.close()
  fleetInbox.forgetDrafts()
  pendingApprovals.clear()
  positions.clear()
  connection = {}
  reviewPending.hidden = latest.hidden = true
  failures = 0
  notice.hidden = true
  if (!renew) {
    if (credential === fleetTarget.load()?.token) fleetTarget.forget()
    credential = null
  }
  form.querySelector('h1').textContent = renew
    ? fleetLabel('Update pairing', '更新配对')
    : fleetLabel('Pair this device', '配对这台设备')
  form.querySelector('.cancel').hidden = !renew
  code.value = error.textContent = ''
  history.replaceState(null, '')
  returnTab = undefined
  hiddenOffset = undefined
  disconnect()
  data = undefined
  selected = ''
  tab = 0
  replyPreview = undefined
  content.replaceChildren()
  back.hidden = true
  quick.hidden = nav.hidden = true
  search.hidden = true
  fleetIndex.reset()
  filter.value = lookup.value = ''
  filter.hidden = true

  form.hidden = false
  fleetTeam.chatHeader()
  project.textContent = 'Fleet Server'
  status('Not paired')
}
form.querySelector('.cancel').onclick = () => location.reload()
form.onsubmit = async (event) => {
  event.preventDefault()
  error.textContent = ''
  try {
    const previous = fleetTarget.load()
    const version = fleetTarget.generation
    const res = await fleetTarget.exchange(code.value.trim(), previous)
    if (version !== fleetTarget.generation) return
    if (res.status === 401) {
      if (credential && res.headers.get('X-Fleet-Device') === 'expired') {
        const pending = code.value
        pair()
        code.value = pending
        error.textContent = fleetLabel(
          'Previous access expired. Tap Connect to Fleet to pair again.',
          '授权已过期，请点「连接 Fleet」重新配对。',
        )
        return
      }
      error.textContent = fleetLabel(
        'Invalid or expired code. Request a new code for this address.',
        '配对码无效或已过期，请在电脑上重新获取。',
      )
      return
    }
    if (!res.ok) throw Error()
    const token = await res.text()
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw Error()
    await fleetTarget.save(token, previous)
    credential = token
    fleetSettings.apply()
    code.value = ''
    form.hidden = true
    connect(true)
  } catch {
    error.textContent = fleetLabel(
      'Pairing unavailable. Check your connection and reload to sign in again.',
      '配对失败，请检查网络后重新加载。',
    )
  }
}
// A callback from an old stream must never replace the newly selected Run.
async function connect(navigation = false) {
  disconnect()
  const token = credential
  if (!token) return pair()
  if (document.hidden) return status('Paused')
  if (tab === 6 && fleetChats.isSheet(history.state?.conversation)) fleetChats.prepareSheet()
  if (!navigator.onLine) return status('Offline')
  if (tab !== 6 || topic.hidden || header.hidden || fleetChats.isSheet(history.state?.conversation))
    status('Connecting')
  const active = new AbortController()
  lifecycle.begin(active)
  const saved = fleetTarget.load()
  const dedicated = tab === 4 && saved?.info.features?.includes('terminals') && saved.info.allow.includes('terminal')
  if (saved && (dedicated || !saved.info.allow.some((c) => c === 'read' || c === 'chat'))) {
    try {
      const info = await fleetResource('/descriptor')
      if (lifecycle.current !== active) return
      if (!fleetTarget.matches(saved.info, info)) return pair()
      project.textContent = info.workspaceName
      status('Live')
      form.hidden = true
      nav.hidden = search.hidden = back.hidden = true
      content.replaceChildren()
      if (dedicated && info.allow.some((c) => c === 'read' || c === 'chat')) {
        back.hidden = false
        add(content, 'h1', 'Terminal')
        return fleetWorkbench.terminalView(add(content, 'div', '', 'workbench'))
      }
      const card = add(content, 'section', '', 'device')
      add(card, 'strong', info.workspaceName)
      add(card, 'small', info.origin)
      add(card, 'small', info.host + ' · ' + info.features.join(', '))
      add(card, 'p', info.allow.join(' · ') || 'Connected · status only')
      button(card, fleetLabel('Update pairing', '更新配对'), () => pair(true))
      forgetPairing(card)
      if (info.allow.includes('terminal')) fleetWorkbench.terminalView(add(content, 'div', '', 'workbench'))
    } catch (error) {
      if (lifecycle.current !== active) return
      if (error.message === '401') return pair()
      status('Unavailable')
      lifecycle.schedule(active, 4000)
    }
    return
  }
  if (tab === 6 && saved) {
    try {
      await fleetChats.open(active, saved)
    } catch (error) {
      if (lifecycle.current !== active) return
      const unreachable = active.signal.aborted || ['TypeError', 'TimeoutError'].includes(error.name)
      active.abort()
      if (error.message === '401') return pair()
      if (['403', '404'].includes(error.message)) {
        forgetPreviews()
        notify('Conversation unavailable.')
        return go(0)
      }
      if (error.message === '429') status('Rate limited')
      else if (Number(error.message) >= 500) status('Unavailable')
      else status('Reconnecting', unreachable)
      lifecycle.schedule(active, Math.min(15000, 500 * 2 ** failures++))
    }
    return
  }
  const started = Date.now()
  let timeout
  let live = false
  let code
  const refresh = () => {
    clearTimeout(timeout)
    timeout = setTimeout(() => active.abort(), 15000)
  }
  try {
    refresh()
    const stream = fleetTarget.current('/events' + (selected ? '/' + selected : ''), {
      signal: active.signal,
    })
    // Overlap two read-only requests on cold start. Only a matching stream
    // frame can install the inbox into a page.
    if (
      !data &&
      !selected &&
      [0, 1, 7, 8].includes(tab) &&
      !history.state?.workspaces &&
      saved?.info.features?.includes('conversations')
    )
      fleetIndex.prefetch(saved.info)
    const response = await stream
    if (lifecycle.current !== active) return
    if (response.status === 401) return pair()
    if (response.status === 403 && saved?.info.primary) {
      forgetPreviews()
      disconnect()
      return fleetWorkspaces.unavailable(saved.info.primary)
    }
    code = response.status
    if (!response.ok) throw Error()
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
    let buffer = ''
    while (lifecycle.current === active) {
      const { done, value } = await reader.read()
      if (lifecycle.current !== active || done) break
      // Heartbeats alone must not keep a connection without a snapshot alive.
      if (live) refresh()
      buffer += value
      const records = buffer.split('\n\n')
      buffer = records.pop()
      if (live && records.length) {
        connection.frame = new Date()
        showConnection()
      }
      for (const record of records) {
        if (record.startsWith('event: stale')) {
          status('Offline')
          if (navigation === true && !live) {
            navigation = false
            await fleetResource('/runs' + (selected ? '/' + selected : ''), undefined, active.signal)
            if (lifecycle.current !== active) return
          }
          continue
        }
        if (record.startsWith('event: expired')) return expiredWorkspace(saved?.info)
        if (record.startsWith('event: reply\ndata: ')) {
          if (!live) continue
          replyPreview = JSON.parse(record.slice('event: reply\ndata: '.length))
          showReplyPreview()
          continue
        }
        if (!record.startsWith('data: ')) continue
        const frame = JSON.parse(record.slice(6))
        if (
          !saved ||
          frame.device !== saved.info.id ||
          !frame.target ||
          !fleetTarget.matches(saved.info, frame.target)
        ) {
          active.abort()
          return pair(true)
        }
        data = frame
        fleetInbox.loadDrafts(data.device)
        syncHistory(data.snapshot.current)
        replyPreview = data.preview
        if (!live) {
          if ([5, 9, 10].includes(tab) && !selected) content.replaceChildren()
          refresh()
          connection.frame = new Date()
          connection.latency = Math.max(0, connection.frame.getTime() - started)
          connection.stream = active
        }
        const firstFrame = !live
        live = true
        failures = 0
        status('Live')
        render({ firstFrame })
        void fleetInbox.drain(data.device)
        if (hiddenOffset !== undefined) {
          main.scrollTop = hiddenOffset
          hiddenOffset = undefined
        }
      }
    }
  } catch {
  } finally {
    clearTimeout(timeout)
    active.abort()
    if (lifecycle.current === active) {
      status(code === 429 ? 'Rate limited' : code >= 500 ? 'Unavailable' : 'Reconnecting')
      lifecycle.schedule(active, fleetConnection.delay(failures++, code, Math.random()))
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
  menu: 'M4 8h16M4 16h10',
  history: 'M3 11a9 9 0 1 1 2 7M3 5v6h6m3-4v5l3 2',
  usage: 'M4 19a10 10 0 1 1 16 0M12 15l5-7M12 15h.1',
  automation: 'm14 2-11 12h8l-1 8 11-13h-8z',
  tasks: 'm3 6 1 1 3-3m4 2h10M3 12l1 1 3-3m4 2h10M3 18l1 1 3-3m4 2h10',
  computer: 'M4 5h16v12H4zM2 19h20',
  appearance: 'M20 15a9 9 0 0 1-11-11 9 9 0 1 0 11 11M17 3v6m-3-3h6',
  browser: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0M2 12h20M12 2q-9 10 0 20 9-10 0-20',
  info: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0M12 11v6m0-10h.1',
  external: 'M7 7h10v10M17 7 7 17',
  feed: 'M2 14 5 5q.3-1 1.5-1h11q1.2 0 1.5 1l3 9v4q0 2-2 2H4q-2 0-2-2zM2 14h6l2 3h4l2-3h6l-3-9q-.3-1-1.5-1h-11Q5.3 4 5 5z',
  chat: 'M6 4h12q4 0 4 4v7q0 4-4 4h-3l-3 3-3-3H6q-4 0-4-4V8q0-4 4-4z',
  settings:
    'M10 2h4l.7 2.6 2.2 1.3 2.7-.7 2 3.5-2 2v2.6l2 2-2 3.5-2.7-.7-2.2 1.3L14 22h-4l-.7-2.6-2.2-1.3-2.7.7-2-3.5 2-2v-2.6l-2-2 2-3.5 2.7.7 2.2-1.3zM15.5 12a3.5 3.5 0 1 0-7 0 3.5 3.5 0 1 0 7 0',
  grip: 'M9 6h.1M15 6h.1M9 12h.1M15 12h.1M9 18h.1M15 18h.1',
  lock: 'M5 10h14v11H5zM8 10V7a4 4 0 1 1 8 0v3',
  bots: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0M9 11v2m6-2v2',
  refine: 'M3 6h18M6 12h12M10 18h4',
  plus: 'M5 12h14M12 5v14',
  close: 'M6 6l12 12M18 6 6 18',
  photo:
    'M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM3 17l6-6 4 4 3-3 5 5M16 7a1.5 1.5 0 1 0 0 3 1.5 1.5 0 1 0 0-3',
  more: 'M4 11a1 1 0 1 0 0 2 1 1 0 1 0 0-2 M12 11a1 1 0 1 0 0 2 1 1 0 1 0 0-2 M20 11a1 1 0 1 0 0 2 1 1 0 1 0 0-2',
  next: 'm9 6 6 6-6 6',
  code: 'm7 7-5 5 5 5m10-10 5 5-5 5M14 4l-4 16',
  refresh: 'M21 4v6h-6M3 20v-6h6M4 9a8.5 8.5 0 0 1 14-3l3 4M20 15a8.5 8.5 0 0 1-14 3l-3-4',
  file: 'M14 2H5v20h14V7l-5-5v5h5M9 12h6m-6 4h4',
  progress: 'M12 3a9 9 0 1 1-9 9M3.5 8l.2-.5M6 5l.5-.4M12 7v5l3 2',
  complete: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M8 12l3 3 5-6',
  branch: 'M6 4v12m0 0a3 3 0 1 0 0 6 3 3 0 1 0 0-6Zm0 0c0-6 11-1 11-8m0 0a3 3 0 1 0 0-6 3 3 0 1 0 0 6Z',
  send: 'M12 20V4m-7 7 7-7 7 7',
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
    main.scrollTop = 0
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
let viewVersion = 0
let hiddenOffset
let returnTab
let submittingFirst, sendingChat
window.addEventListener('popstate', (event) => {
  if (form.hidden && !document.hidden) {
    if (!fleetTarget.owns(event.state)) return go(0)
    if (fleetWorkbench.closePreview()) return
    go(returnTab ?? event.state?.page ?? (tab >= 3 ? 2 : tab), event.state?.run ?? '')
  }
  returnTab = undefined
})
const back = document.querySelector('#back')
icon(back, 'arrow')
back.onclick = () => (history.state?.run || history.state?.child ? history.back() : go(tab >= 3 ? 2 : tab))
function openTool(page, runId = '', settings) {
  history.replaceState(fleetTarget.state({ ...history.state, page: tab }), '')
  history.pushState(fleetTarget.state({ page, child: true, settings, ...(page === 3 ? { codeRun: runId } : {}) }), '')
  go(page)
}
const quick = document.querySelector('#quick')
const lookup = document.querySelector('#lookup')
function searchField(box, input) {
  input.type = 'text'
  input.setAttribute('role', 'searchbox')
  input.enterKeyHint = 'search'
  input.autocomplete = 'off'
  input.autocapitalize = 'none'
  input.spellcheck = false
  icon(box, 'search')
  function reset() {
    input.value = ''
    input.oninput?.()
  }
  const clear = button(
    box,
    '',
    () => {
      reset()
      input.focus({ preventScroll: true })
    },
    'clear-search',
  )
  clear.setAttribute('aria-label', fleetLabel('Clear search', '清空搜索'))
  clear.onpointerdown = (event) => event.preventDefault()
  icon(clear, 'close')
  input.onkeydown = (event) => {
    if (event.isComposing) return
    if (event.key === 'Escape') {
      event.preventDefault()
      reset()
    }
    if (event.key === 'Enter' || event.key === 'Escape') input.blur()
  }
}
searchField(document.querySelector('#quick .search-field'), lookup)
const startChat = document.querySelector('#start')
const narrow = document.querySelector('#narrow')
icon(narrow, 'refine')
icon(startChat, 'plus')
const pages = [0, 1, 2, 7, 8, 9, 10, 11]
const headings = [
  fleetLabel('Chats', '对话'),
  fleetLabel('Activity', '活动'),
  fleetLabel('More', '更多'),
  fleetLabel('Code', '代码'),
  fleetLabel('Terminal', '终端'),
  fleetLabel('Host', '电脑'),
  '',
  fleetLabel('Updates', '动态'),
  'Bots',
  fleetLabel('Usage', '使用情况'),
  fleetLabel('Automations', '自动化'),
  fleetLabel('Tasks', '任务'),
]
const navigation = fleetNavigation(nav, headings, (index) => {
  if (selected && history.state?.run) {
    returnTab = index
    history.back()
  } else if (!pages.includes(index)) openTool(index)
  else go(index)
})
const badge = add(nav.children[1], 'span', '', 'count')
function go(index, id = '', botName) {
  fleetBotMenu.forget()
  navigation.close()
  fleetIndex.leave()
  if (tab === 6 && index !== 6) fleetChats.leave()
  const saved = fleetTarget.load()?.info
  if (index === 2 && saved?.features?.includes('conversations')) index = 7
  if (saved?.features?.length) fleetTarget.remember('selection', index === 6 ? undefined : { page: index, run: id })
  fleetWorkbench.detachTerminal()
  rememberPosition()
  reviewPending.hidden = latest.hidden = true
  fleetTeam.chatHeader()
  viewVersion++
  thread = undefined
  recipient = undefined
  hideDock()
  extras.close()
  sheet.close()
  notice.hidden = true
  // The mobile tabs and Host all read the same workspace stream. Opening
  // a fresh socket on every tap can exhaust the per-device stream limit.
  const shared = (page) => pages.includes(page) || page === 5
  const keepStream =
    saved?.features?.includes('conversations') &&
    !selected &&
    !id &&
    shared(tab) &&
    shared(index) &&
    connection.stream === lifecycle.current &&
    lifecycle.current &&
    !lifecycle.current.signal.aborted
  const restoring = selected && !id && tab === index
  if (id && !selected) {
    fleetIndex.capture()
    listOffset = main.scrollTop
  }
  hiddenOffset = undefined
  if (tab !== index) {
    if (index === 6) fleetIndex.capture()
    else if (tab !== 6) fleetIndex.reset()
    filter.value = lookup.value = ''
    narrow.dataset.unread = 'false'
    narrow.setAttribute('aria-pressed', 'false')
  }
  quick.hidden = true
  if (!id && pages.includes(index)) history.replaceState(fleetTarget.state({ page: index }), '')
  tab = index
  selected = id
  replyPreview = undefined
  filter.hidden = true
  search.hidden = !!id || index >= 2
  back.hidden = !id
  main.scrollTop = 0
  content.replaceChildren()
  if (
    index !== 6 &&
    !(index === 4 && saved?.features?.includes('terminals')) &&
    data &&
    (!id || data.snapshot.current?.id === id)
  ) {
    if (id) syncHistory(data.snapshot.current)
    render()
  } else if (index === 6 && !fleetChats.isSheet(history.state?.conversation)) {
    if (botName) {
      connectingChat(botName)
      status('Connecting')
    } else {
      const loading = add(content, 'div', '', 'opening-chat')
      loading.setAttribute('role', 'status')
      loading.setAttribute('aria-label', fleetLabel('Loading chat', '正在加载对话'))
      for (let i = 0; i < 3; i++) add(loading, 'span', '')
      button(content, fleetLabel('Back', '返回'), () => history.back(), 'plain loading-back')
    }
  } else add(content, 'p', 'Loading…')
  if (restoring && !content.querySelector('.conversation-list')) main.scrollTop = listOffset
  if (!keepStream) connect(true)
}
const clock = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' })
function stamp(value) {
  const date = new Date(value)
  if (!Number.isFinite(+date)) return ''
  return date.toDateString() === new Date().toDateString()
    ? clock.format(date)
    : date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}
function toolName(name) {
  return (
    {
      codex: 'Codex',
      claude: 'Claude Code',
      gemini: 'Gemini',
      agy: 'Antigravity',
      opencode: 'OpenCode',
      pi: 'Pi',
      kimi: 'Kimi',
      cursor: 'Cursor',
      qwen: 'Qwen',
    }[name] ?? name
  )
}
function brand(parent, tool) {
  if (!['codex', 'claude', 'agy', 'gemini', 'pi', 'opencode', 'kimi', 'qwen', 'cursor'].includes(tool)) return false
  const mark = document.createElement('img')
  mark.className = 'brand ' + tool
  mark.alt = ''
  mark.src = '/brands/' + tool + '.svg'
  parent.prepend(mark)
  return true
}
function avatar(parent, name) {
  const el = add(parent, 'span', '', 'avatar')
  if (brand(el, name)) return
  icon(el, name === 'leader' ? 'leader' : name === 'review' ? 'review' : 'terminal')
}
// The host owns the choices. A stale card cannot target a replacement request.
const pendingApprovals = new Map()
function approvalCard(card, runId, tool) {
  const device = data.device
  const { gate, attempt } = tool
  const key = JSON.stringify([device, runId, gate, attempt])
  icon(add(card, 'strong', 'Tool request · @' + tool.task), 'bell')
  add(card, 'pre', tool.body)
  if (tool.reason) add(card, 'p', 'Agent reason · ' + tool.reason)
  add(card, 'p', 'This command may run outside the sandbox.')
  const actions = add(card, 'div', '', 'actions')
  const feedback = add(card, 'p', '', 'feedback')
  feedback.setAttribute('role', 'status')
  const deny = button(actions, 'Deny', () => answer('reject_once'), 'stop')
  const allow = button(actions, 'Allow once', () => answer('allow_once'), 'primary')
  function update() {
    const status = pendingApprovals.get(key)
    deny.disabled = allow.disabled = !!status
    card.className = status ? '' : 'reviewable'
    feedback.textContent = status ?? ''
  }
  update()
  async function answer(choice) {
    if (pendingApprovals.has(key) || selected !== runId || data?.device !== device || !card.isConnected) return
    pendingApprovals.set(key, 'Submitting…')
    update()
    refreshApprovals()
    const result = await request('approval', { runId, gate, attempt, choice })
    if (result.status === 'recorded') pendingApprovals.set(key, choice === 'allow_once' ? 'Allowed once' : 'Denied')
    else
      pendingApprovals.set(
        key,
        result.status === 'refused'
          ? 'Request no longer available. Refresh to check.'
          : 'Response unconfirmed. Reload to check the latest request.',
      )
    if (selected !== runId || data?.device !== device) return
    update()
    if (result.status === 'recorded') notify(choice === 'allow_once' ? 'Allowed once' : 'Denied')
    else
      notify(
        result.status === 'refused'
          ? 'Request refused. Check the latest state.'
          : 'Response unconfirmed. Check before retrying.',
      )
    connect()
  }
}
// Only merge windows with a common message. A long disconnect may leave a gap.
let thread
function syncHistory(current) {
  if (!current) {
    thread = undefined
    return
  }
  const first = current.messages[0]?.id
  const overlap = first && thread?.id === current.id ? thread.messages.findIndex((m) => m.id === first) : -1
  if (overlap >= 0) {
    // A replacement stream must not wait for the old page request to settle.
    if (thread.search?.aborted) thread.control = thread.search = undefined
    thread.messages.splice(overlap, Infinity, ...current.messages)
    return
  }
  const showTeam = thread?.id === current.id && thread.showTeam
  thread = { id: current.id, messages: [...current.messages], more: current.hasMore, rows: new Map(), showTeam }
}
async function historyPage(mode, id, run = selected, stream) {
  const timeout = AbortSignal.timeout(15000)
  const response = await fleetTarget.current('/history/' + run + '/' + mode + '/' + id, {
    signal: stream ? AbortSignal.any([stream, timeout]) : timeout,
  })
  if (!response.ok) throw Error()
  return response.json()
}
function savedMessage(m) {
  const mine = m.from === 'user'
  const sourceTool = m.agent ?? data.snapshot.current?.participants.find((p) => p.name === m.from)?.tool
  const label = mine
    ? m.to === 'leader' && !m.agent
      ? 'You'
      : 'You → @' + (m.to === 'leader' ? m.agent : m.to)
    : m.from === 'leader' && sourceTool
      ? toolName(sourceTool)
      : m.from
  const { row, block } = messageRow(label, m.at, mine, sourceTool)
  const body = add(block, mine ? 'p' : 'div', '', mine ? '' : 'markdown')
  function display(value) {
    if (mine) body.textContent = value
    else {
      body.replaceChildren()
      globalThis.renderMarkdown(body, value)
    }
  }
  display(m.body)
  for (const file of m.attachments ?? []) icon(add(block, 'small', file, 'sent-file'), 'file')
  if (m.truncated) {
    let full,
      expanded = false
    const toggle = button(
      block,
      'Show more',
      async () => {
        if (toggle.disabled) return
        toggle.disabled = true
        try {
          if (!full) {
            toggle.textContent = 'Loading…'
            const page = await historyPage('message', m.id, m.run)
            if (!row.isConnected || page.messages[0]?.id !== m.id) throw Error()
            full = page.messages[0].body
          }
          expanded = !expanded
          display(expanded ? full : m.body)
          toggle.textContent = expanded ? 'Show less' : 'Show more'
          toggle.setAttribute('aria-expanded', String(expanded))
          if (!expanded && toggle.getBoundingClientRect().top < main.getBoundingClientRect().top)
            main.scrollTop += row.getBoundingClientRect().top - main.getBoundingClientRect().top
        } catch {
          toggle.textContent = 'Retry loading full message'
        } finally {
          toggle.disabled = false
        }
      },
      'history-link',
    )
    toggle.setAttribute('aria-expanded', 'false')
  }
  return row
}
function queuedLabel(row) {
  const label = add(row.querySelector('small'), 'span', 'Queued', 'queued-label')
  label.setAttribute('role', 'status')
}
function showHistory(current, run) {
  const peers = current.peers ?? []
  const queued = new Set([...(current.queued ?? []), ...peers.flatMap((p) => p.queued ?? [])])
  const timeline = peers.length
    ? [
        ...thread.messages.map((m) => ({ ...m, agent: run.tool })),
        ...peers.flatMap((p) => p.messages.map((m) => ({ ...m, agent: p.tool, run: p.id }))),
      ].sort((a, b) => (a.at ?? '').localeCompare(b.at ?? ''))
    : thread.messages
  if (!timeline.length) add(content, 'p', 'No recent messages.')
  if (thread.more) {
    if (thread.control) content.append(thread.control)
    else thread.control = button(content, 'Load earlier messages', () => loadEarlier(), 'history-link earlier')
  }
  thread.keys = []
  for (const m of timeline) {
    const key = m.agent ? m.agent + ':' + m.id : m.id
    if (m.id) thread.keys.push(key)
    let row = thread.rows.get(key)
    if (row) content.append(row)
    else {
      row = savedMessage(m)
      if (m.id) {
        row.dataset.message = key
        // Room peers have their own filtered histories. Never page them through this Run.
        if (!m.run) row.dataset.cursor = m.id
        thread.rows.set(key, row)
      }
    }
    if (m.from !== 'user') continue
    const label = row.querySelector('.queued-label')
    if (!queued.has(m.id)) label?.remove()
    else if (!label) queuedLabel(row)
  }
}
async function loadEarlier(position) {
  const current = thread
  const control = current.control
  if (control.disabled) return
  control.disabled = true
  control.textContent = 'Loading…'
  const stream = lifecycle.current?.signal
  const start = main.scrollTop
  if (position) {
    position.pendingAt = start
    current.search = stream
  }
  const older = []
  const seen = new Set(current.messages.map((m) => m.id))
  try {
    // Show the fresh snapshot first. Only search a few pages for a displaced reader.
    let more = true
    const limit = position ? 3 : 1
    for (let i = 0; i < limit && more; i++) {
      const first = older[0] ?? current.messages[0]
      const page = await historyPage('before', first.id, current.id, stream)
      if (current !== thread || document.hidden || stream?.aborted) return
      if (!page.messages.length) throw Error()
      for (const message of page.messages) {
        if (!message.id || seen.has(message.id)) throw Error()
        seen.add(message.id)
      }
      older.unshift(...page.messages)
      more = page.hasMore
      if (main.scrollTop !== start || seen.has(position?.cursor)) break
    }
    current.messages.unshift(...older)
    current.failed = false
    current.more = more
    current.control = undefined
    const restore = position && main.scrollTop === start && seen.has(position.cursor)
    if (position) delete position.pendingAt
    render(restore ? { position } : undefined)
  } catch {
    if (!stream?.aborted) {
      if (position) delete position.pendingAt
      current.failed = true
    }
  } finally {
    control.disabled = false
    control.textContent = current.failed ? 'Retry loading earlier messages' : 'Load earlier messages'
  }
}
// Keep only a reading position per Run, in memory for this pairing.
const positions = new Map()
const reviewPending = document.querySelector('#review-pending')
const latest = document.querySelector('#latest')
function rememberPosition() {
  if (!selected || !content.querySelector('article')) return
  // A temporary fallback row should not displace the original anchor on a second handover.
  if (positions.get(selected)?.pendingAt === main.scrollTop) return
  const position = { pinned: atBottom(), offset: main.scrollTop, through: positions.get(selected)?.through }
  positions.set(selected, position)
  if (position.pinned) return
  const edge = main.getBoundingClientRect()
  for (const row of content.children) {
    if (!row.dataset.message) continue
    const rect = row.getBoundingClientRect()
    if (rect.top >= edge.bottom) break
    if (rect.bottom <= edge.top) continue
    position.key = row.dataset.message
    position.cursor = row.dataset.cursor
    position.top = rect.top - edge.top
    break
  }
}
function restorePosition(current) {
  const position = positions.get(selected)
  if (!current) {
    reviewPending.hidden = latest.hidden = true
    return
  }
  if (position?.offset === undefined) {
    main.scrollTop = current.decisions.length ? 0 : main.scrollHeight
    positions.set(selected, { through: thread.keys.at(-1) })
  } else if (position.pinned) main.scrollTop = main.scrollHeight
  else {
    const row = thread.rows.get(position.key)
    if (row?.isConnected)
      main.scrollTop += row.getBoundingClientRect().top - main.getBoundingClientRect().top - position.top
    else {
      main.scrollTop = position.offset
      if (position.cursor && thread.more && !thread.search && !thread.control.disabled) {
        void loadEarlier(position)
      }
    }
  }
  const index = thread.keys.lastIndexOf(position?.through)
  const count = index < 0 ? 0 : thread.keys.length - index - 1
  latest.textContent = count ? '↓ ' + count + (count === 1 ? ' new message' : ' new messages') : '↓ Latest'
  refreshApprovals()
}
function refreshApprovals() {
  const cards = content.querySelectorAll('.reviewable')
  thread.review = cards[0]
  reviewPending.textContent = 'Review ' + cards.length + (cards.length === 1 ? ' approval' : ' approvals')
  updateJumps()
}
function updateJumps() {
  if (tab === 6) {
    latest.hidden = atBottom() || !content.querySelector('article')
    latest.textContent = '↓ Latest'
    return
  }
  if (!selected || !data || !thread?.keys) return
  const pinned = atBottom()
  latest.hidden = pinned || !content.querySelector('article')
  if (pinned && !thread.control?.disabled && positions.get(selected).through !== thread.keys.at(-1)) {
    positions.get(selected).through = thread.keys.at(-1)
    latest.textContent = '↓ Latest'
  }
  const first = thread.review?.getBoundingClientRect()
  const edge = first && main.getBoundingClientRect()
  reviewPending.hidden = !first || (first.bottom > edge.top && first.top < edge.bottom)
}
function reveal(card) {
  if (!card) return
  card.tabIndex = -1
  card.focus({ preventScroll: true })
  card.scrollIntoView({ block: 'start' })
}
reviewPending.onclick = () => reveal(content.querySelector('.reviewable'))
latest.onclick = () => {
  main.scrollTop = main.scrollHeight
  updateJumps()
}
let lastScroll = 0
main.addEventListener('scroll', () => {
  updateJumps()
  const up = main.scrollTop < lastScroll
  lastScroll = main.scrollTop
  if (!up || !data || !thread?.more || thread.failed || thread.control.disabled) return
  const distance = thread.control.getBoundingClientRect().bottom - main.getBoundingClientRect().top
  if (distance >= 0 && distance < main.clientHeight) loadEarlier()
})
function conversation(run, current) {
  if (!current) {
    add(content, 'p', 'Chat unavailable. Return to Chats to refresh.')
    return
  }
  // A fresh snapshot clears old prompts. Never resubmit on reconnect.
  for (const key of pendingApprovals.keys()) {
    const [device, id, gate] = JSON.parse(key)
    if (device === data.device && id === run.id && !current.approvals?.some((a) => a.gate === gate))
      pendingApprovals.delete(key)
  }
  if (run.code && data.allow.includes('code'))
    button(
      content,
      current.project ? 'Review repositories' : 'Review changes',
      () => openTool(3, run.id),
      'review-link',
    )
  if (current.pr && data.allow.includes('code')) globalThis.githubPull(content, current.pr)
  for (const [index, question] of current.decisions.entries()) {
    const ordinary = current.questions.find((q) => q.index === index)
    const gate = data.allow.includes('decision') && ordinary
    const card = add(content, 'aside', '')
    const tool = current.approvals?.find((a) => a.index === index && a.kind === 'tool')
    if (tool?.gate && data.allow.includes('approval')) {
      approvalCard(card, run.id, tool)
      continue
    }
    icon(add(card, 'strong', gate ? 'Needs you' : 'Needs you · Answer on host'), 'bell')
    add(
      card,
      'p',
      ordinary
        ? question
        : tool
          ? 'Tool permission requested. Review it in Fleet on the host.'
          : 'Open this run in Fleet on the host to review the approval.',
    )
    if (ordinary && !gate) add(card, 'p', 'This device has no decision permission.')
    if (gate) button(card, 'Answer', () => compose('decision', { gate: gate.id }, gate))
  }
  const team = current.participants.length > 1
  const group = add(content, team ? 'details' : 'div', '', 'agents')
  const working = []
  if (team) {
    add(group, 'summary', current.participants.length + ' agents')
    group.open = !!thread?.showTeam
    const owner = thread
    group.ontoggle = () => {
      owner.showTeam = group.open
    }
  }
  for (const p of current.participants) {
    if (p.tool && !team && !p.actions && p.state === 'idle' && !(p.attempt && data.allow.includes('stop'))) continue
    const row = add(group, 'div', '', 'agent')
    if (p.state === 'running') working.push({ row, name: p.name })
    avatar(row, p.tool)
    const label = add(row, 'div', '')
    add(label, 'strong', team ? p.name : toolName(p.tool))
    if (team) add(label, 'small', toolName(p.tool))
    add(row, 'span', p.state.replaceAll('_', ' '), 'state ' + p.state)
    if (p.actions) add(row, 'small', p.actions + ' tool calls · ' + p.recent.join(' / '), 'steps')
    const chat = p.expected && data.allow.includes('chat') && (current.participants.length > 1 || dock.hidden)
    const stop = p.attempt && data.allow.includes('stop')
    if (chat || stop) {
      const actions = add(row, 'div', '', 'actions')
      if (chat)
        button(actions, 'Message', () => {
          chooseRecipient({ name: p.name, expected: p.expected })
        })
      if (stop) button(actions, 'Stop', () => compose('stop', { name: p.name, attempt: p.attempt }), 'stop')
    }
  }
  const heading = add(content, 'div', '', 'chat-tools')
  if (!data.allow.length) icon(add(heading, 'small', 'Read only'), 'eye')
  const pendingRun = recipient?.team ? '' : (recipient?.runId ?? run.id)
  const pending = sessionStorage.getItem(pendingKey(data.device, pendingRun))
  if (pending && pending !== sendingChat) button(heading, 'Check delivery', () => checkDelivery(pendingRun, pending))
  showHistory(current, run)
  if (team && working.length) {
    const label = working.length === 1 ? '1 agent working' : working.length + ' agents working'
    button(
      content,
      label + ' · View activity ↑',
      () => {
        group.open = thread.showTeam = true
        reveal((working.find((item) => item.name !== 'leader') ?? working[0]).row)
      },
      'history-link',
    )
    return
  }
  if (current.active && !needsAttention(run) && !current.decisions.length) {
    const running = working.length > 0
    if (!running && current.queued?.length) return
    replyStatus = add(content, 'p', running ? 'Agent working…' : 'Message queued…', 'reply-status')
    replyStatus.setAttribute('role', 'status')
  }
}
function messageRow(label, at, mine = false, tool, parent = content, botId) {
  const row = add(parent, 'article', '', mine ? 'mine' : 'reply')
  if (!mine && botId) fleetIndex.face(row, botId)
  else if (!mine) avatar(row, tool)
  const block = add(row, 'div', '')
  const meta = add(block, 'small', label)
  if (at) add(meta, 'time', stamp(at))
  return { row, block }
}
function atBottom(view = main, height = view.clientHeight) {
  return view.scrollHeight - height - view.scrollTop < 32
}
function showReplyPreview() {
  if (!selected || replyView?.id !== replyPreview?.id) {
    replyView?.row.remove()
    replyView = undefined
  }
  if (replyStatus) replyStatus.hidden = !!replyPreview
  if (!selected || !replyPreview) return
  const pinned = atBottom()
  if (!replyView) {
    const tool = data.snapshot.runs.find((r) => r.id === selected)?.tool
    const { row, block } = messageRow((toolName(tool) ?? 'leader') + ' · Replying…', replyPreview.at, false, tool)
    replyView = { id: replyPreview.id, row, text: add(block, 'div', '', 'markdown') }
  }
  replyView.text.replaceChildren()
  globalThis.renderMarkdown(replyView.text, replyPreview.body)
  if (pinned) main.scrollTop = main.scrollHeight
}
function needsAttention(run) {
  return run.needs || ['blocked', 'failed', 'interrupted', 'timed_out'].includes(run.state)
}
function render({ position, firstFrame } = {}) {
  if (!data || tab === 6) return
  if (position) positions.set(selected, position)
  else rememberPosition()
  const opening = selected && !content.querySelector('article') && !!data.snapshot.current
  const { workspace, device, snapshot } = data
  const { runs, current, unavailable } = snapshot
  if (selected && current && current.id !== selected) return
  const pendingMessages = [...drafts.values()].filter((d) => d.outbox || d.uncertain || d.refused).length
  const needs = runs.reduce((n, r) => n + (needsAttention(r) ? r.needs || 1 : 0), pendingMessages)
  form.hidden = true
  const canReview = !data.noHead && data.allow.includes('code') && (!data.folder || runs.some((r) => r.code))
  const review = history.state?.codeRun
  const missing = review && !runs.some((r) => r.code && r.id === review)
  if ((tab === 3 && (!canReview || missing)) || (tab === 4 && !data.allow.includes('terminal'))) {
    // Never silently switch an archived review to another checkout.
    if (fleetWorkbench.closePreview() && history.state?.reading) {
      content.replaceChildren()
      history.back()
      return
    }
    notify(tab === 3 ? 'This review is no longer available.' : 'Terminal access is no longer available.')
    tab = fleetTarget.load()?.info.features?.includes('conversations') ? 7 : 2
    history.replaceState(fleetTarget.state({ page: tab }), '')
    content.replaceChildren()
  }

  fleetTeam.chatHeader(selected && current ? runs.find((r) => r.id === selected) : undefined, current)
  const paired =
    data.workspaceName && data.workspaceName !== workspace ? data.workspaceName + ' / ' + workspace : workspace
  project.textContent = content.querySelector('.settings-title')?.textContent ?? (tab === 3 ? 'Code' : paired)
  badge.hidden = !needs
  badge.textContent = String(needs)
  // Keep the active file, preview and shell intact while unrelated Runs change.
  if (!selected && tab === 0 && content.querySelector('.workspace-picker')) return
  if (!selected && tab >= 3 && content.querySelector('.workbench')) return
  if (!selected && (tab === 9 || tab === 10) && content.querySelector('.overview')) return
  const target = fleetTarget.load()?.info
  const conversations = target?.features?.includes('conversations')
  const managed = !conversations || (target.policy?.mode === 'workers' && target.policy.permissions === 'auto')
  const starter =
    !conversations &&
    !selected &&
    tab === 0 &&
    !runs.length &&
    !pendingMessages &&
    data.allow.includes('create') &&
    data.agents?.length &&
    !sessionStorage.getItem(pendingKey(device, ''))
  // A live snapshot can include the new Run before the launch receipt arrives.
  const first = content.querySelector('.first-message')
  // Catalog discovery may finish after the editor opens. Preserve its focus,
  // selection and local File objects as the agent list changes.
  if (extras.open) extras.querySelector('.recipient-list')?.syncAgents()
  if (sheet.open) sheet.querySelector('.agent-picker')?.syncAgents()
  if (first && (starter || first === submittingFirst)) {
    first.querySelector('.agent-picker')?.syncAgents()
    return
  }
  fleetIndex.capture()
  content.replaceChildren()
  replyView = replyStatus = undefined
  navigation.update(conversations, data.allow, canReview, tab)
  nav.hidden = !pages.includes(tab)
  search.hidden = !!selected || tab >= 2 || (!conversations && !runs.length)
  search.setAttribute('aria-label', tab === 1 ? 'Search activity' : 'Search chats')
  filter.placeholder = tab === 1 ? 'Search activity' : 'Search chats'
  if (!search.hidden && filter.value) filter.hidden = false
  back.hidden = !selected && pages.includes(tab)
  back.setAttribute('aria-label', tab >= 3 ? 'Back' : 'Back to list')
  if (!selected && tab === 3) return fleetWorkbench.projectCode(add(content, 'div', '', 'workbench repository'))
  if (selected) {
    syncDock(current)
    dock.querySelector('.mentions')?.syncAgents()
  }
  if (selected) {
    conversation(
      runs.find((r) => r.id === selected),
      current,
    )
    showReplyPreview()
    // The list was taller than the chat. Its height cannot tell us whether
    // this conversation was pinned before the composer appeared.
    if (opening) previousHeight = main.clientHeight
    restorePosition(current)
    return
  }
  if (starter) {
    if (unavailable) add(content, 'p', unavailable + ' unavailable. Check Fleet on the host.')
    const start = add(content, 'div', '', 'starter')
    add(start, 'h1', 'What are we working on?')
    compose('create', {}, undefined, add(start, 'div', '', 'first-message'))
    return
  }
  if (conversations && tab === 5 && history.state?.settings !== 'host')
    return fleetSettings.render(history.state?.settings)
  let refreshRuns
  let heading = add(content, 'h1', headings[tab])
  if (conversations && pages.includes(tab)) {
    heading.className = 'phone-title'
    search.hidden = filter.hidden = true
    if (tab >= 9) return fleetOverview(heading, tab)
    if (tab !== 2) {
      if (tab === 1) fleetInbox.outboxView()
      const list = add(content, 'div', '', 'conversation-list')
      void fleetIndex.list(list, heading, tab, fleetChats.select, () => refreshRuns?.(), firstFrame)
      if (
        (tab === 0 && data.workspaces && history.state?.workspaces) ||
        tab >= 7 ||
        (!runs.length && !(tab === 0 && managed))
      )
        return
      heading = add(content, 'h2', 'Runs', 'activity-group')
    }
  }
  if (tab === 4) return fleetWorkbench.terminalView(add(content, 'div', '', 'workbench'))
  if (tab === 2) {
    const list = add(content, 'section', '', 'list')
    function tool(page, label, symbol, hint) {
      const row = button(list, '', () => openTool(page), 'tool-row')
      icon(add(row, 'span', '', 'avatar'), symbol)
      const info = add(row, 'span', '')
      add(info, 'strong', label)
      add(info, 'small', hint)
      icon(add(row, 'span', '', 'chevron'), 'next')
    }
    if (canReview)
      tool(3, fleetLabel('Code', '代码'), 'code', fleetLabel('Files, changes and commits', '文件、改动与提交'))
    if (data.allow.includes('terminal'))
      tool(4, fleetLabel('Terminal', '终端'), 'terminal', fleetLabel('Open a shell on this host', '在电脑上打开终端'))
    tool(
      5,
      fleetLabel('Host', '电脑'),
      'device',
      data.allow.includes('maintain')
        ? fleetLabel('Updates, restart and device access', '更新、重启和设备访问')
        : fleetLabel('Connection and device access', '连接和设备访问'),
    )
    return
  }
  if (tab === 1 && !conversations) fleetInbox.outboxView()
  const canCreate = managed && tab === 0 && data.allow.includes('create')
  const pending = canCreate && sessionStorage.getItem(pendingKey(device, ''))
  const offline = canCreate && [...drafts.values()].some((d) => d.outbox?.body?.agent)
  if (canCreate) {
    heading.className = 'run-heading'
    if (pending) button(heading, 'Check delivery', () => checkDelivery('', pending))
    else if (offline) button(heading, 'Queued on phone', () => go(1))
    else if (data.agents?.length)
      button(heading, conversations ? 'New managed Run' : '＋ New chat', () => compose('create', {}), 'primary')
    else add(content, 'p', 'No compatible agent available. Check the CLI setup on the host.')
  }
  if (tab === 5) {
    if (conversations) {
      heading.className = 'settings-title'
      project.textContent = heading.textContent
    }
    const home = add(content, 'div', '', 'workbench host-settings')
    const connectionCard = add(home, 'section', '', 'device')
    add(connectionCard, 'strong', data.computerName || fleetLabel('Connection', '连接'))
    add(connectionCard, 'p', fleetLabel('Paired root · ', '工作区 · ') + paired)
    add(connectionCard, 'small', location.origin)
    add(connectionCard, 'p', '', 'connection-info')
    showConnection()
    if (data.allow.includes('maintain')) hostCard(add(home, 'section', 'Loading host…', 'device'))
    fleetWorkbench.worktrees(home)
    fleetWorkbench.previews(home)
    if (data.allow.includes('agents')) fleetWorkbench.agentCard(home)
    const card = add(home, 'section', '', 'device')
    icon(add(card, 'strong', fleetLabel('Device access', '设备权限')), 'eye')
    const grants = {
      read: '查看',
      chat: '聊天',
      create: '新建对话',
      decision: '决策',
      stop: '停止',
      approval: '批准操作',
      terminal: '终端',
      code: '代码',
      maintain: '维护',
      agents: 'Agent',
      projects: '项目',
      publish: '发布',
    }
    add(
      card,
      'p',
      data.allow.map((key) => fleetLabel(key, grants[key] ?? key)).join(' · ') ||
        fleetLabel('Read-only access', '只读'),
    )
    if (data.allow.includes('create') && !target?.policy)
      add(
        card,
        'p',
        fleetLabel(
          'Auto (YOLO) can edit files and run commands without asking.',
          '自动（YOLO）可直接修改文件、执行命令，无需逐次确认。',
        ),
      )
    if (!conversations) void fleetInbox.pushControl(card)
    button(card, fleetLabel('Update pairing', '更新配对'), () => pair(true))
    forgetPairing(card)
    const revoke = add(card, 'details', '')
    add(revoke, 'summary', fleetLabel('Revoke access from your computer', '如何在电脑上撤销授权'))
    add(revoke, 'code', 'fleet pair revoke ' + (target.primary?.id ?? target.id))
    return
  }
  const parent = conversations ? add(content, 'div', '', 'run-results') : content
  refreshRuns = () => {
    if (conversations) parent.replaceChildren()
    renderRuns(parent, { runs, unavailable, conversations, pendingMessages, pending, offline, canCreate })
  }
  refreshRuns()
}
function renderRuns(parent, { runs, unavailable, conversations, pendingMessages, pending, offline, canCreate }) {
  const query = filter.value.trim().toLowerCase()
  const matching = runs.filter((r) => r.title.toLowerCase().includes(query))
  if (tab === 1) {
    const groups = new Map([
      ['Needs you', []],
      ['In progress', []],
      ['Recent', []],
    ])
    for (const r of matching) {
      if (needsAttention(r)) groups.get('Needs you').push(r)
      else if (['running', 'queued'].includes(r.state)) groups.get('In progress').push(r)
      else if (r.finished || r.state === 'done') groups.get('Recent').push(r)
    }
    for (const [label, rows] of groups) {
      if (!rows.length) continue
      add(parent, 'h2', label, 'activity-group')
      chatList(parent, label === 'Recent' && !query ? rows.slice(0, 10) : rows, true)
    }
    if (unavailable) add(parent, 'p', unavailable + ' unavailable. Check Fleet on the host.')
    if ([...groups.values()].some((rows) => rows.length) || (pendingMessages && !query)) return
  }
  const visible = []
  if (tab === 0) {
    const shown = new Set()
    for (const r of matching) {
      if (!r.team) {
        visible.push(r)
        continue
      }
      if (shown.has(r.team)) continue
      shown.add(r.team)
      const members = runs.filter((peer) => peer.team === r.team)
      const owner = members.find((peer) => peer.id === r.team)
      visible.push(
        members.length === 1
          ? r
          : {
              ...r,
              title: owner?.title ?? r.title,
              agents: members.length,
              needs: members.reduce((n, m) => n + m.needs, 0),
              onHost: members.reduce((n, m) => n + (m.onHost ?? 0), 0),
              tools: members.reduce((n, m) => n + (m.tools ?? 0), 0),
            },
      )
    }
  }
  if (!tab && unavailable) add(parent, 'p', unavailable + ' unavailable. Check Fleet on the host.')
  if (!visible.length) {
    if (conversations) return
    const empty = add(parent, 'div', '', 'empty')
    icon(empty, tab ? 'review' : 'runs')
    add(empty, 'strong', query ? 'No matches' : tab ? 'All caught up' : 'No chats yet')
    if (!query && pending) return add(empty, 'p', 'Check whether your first message arrived before sending again.')
    if (!query && offline) return add(empty, 'p', 'Your first message is queued on this phone.')
    if (!query && !tab && canCreate && !data.agents?.length) return
    add(
      empty,
      'p',
      query
        ? 'Try a different title.'
        : tab
          ? 'New requests and task updates will appear here.'
          : canCreate
            ? 'Your first message starts a conversation.'
            : 'Start on your host or pair with chat and create access.',
    )
    return
  }
  chatList(parent, visible, false)
}
function chatList(parent, visible, activity) {
  const list = add(parent, 'div', '', activity ? 'updates' : 'chats')
  for (const r of visible) {
    const decisions = r.needs - (r.onHost ?? 0) - (r.tools ?? 0)
    const row = add(list, 'button', '', 'run')
    if (activity) {
      const symbol = needsAttention(r) ? 'bell' : ['running', 'queued'].includes(r.state) ? 'progress' : 'complete'
      icon(add(row, 'span', '', 'event-icon ' + symbol), symbol)
    }
    const body = add(row, 'div', '')
    add(body, 'strong', r.title)
    const meta = add(body, 'div', '', 'meta')
    const agent = r.agents > 1 ? r.agents + ' agents' : toolName(r.tool)
    if (agent) {
      const name = add(meta, 'span', agent)
      if (!activity && !(r.agents > 1)) brand(name, r.tool)
    }
    if (activity || r.needs || r.state !== 'idle' || !agent)
      add(
        meta,
        'span',
        r.needs
          ? [
              decisions ? decisions + (decisions === 1 ? ' decision' : ' decisions') : '',
              r.tools ? r.tools + (r.tools === 1 ? ' approval' : ' approvals') : '',
              r.onHost ? r.onHost + ' on host' : '',
            ]
              .filter(Boolean)
              .join(' · ')
          : activity && r.finished && r.state === 'idle'
            ? 'Turn completed'
            : r.state.replaceAll('_', ' '),
        'state ' + (r.needs ? 'attention' : r.state),
      )
    add(row, 'time', stamp(r.updated))
    row.onclick = () => {
      history.pushState(fleetTarget.state({ page: tab, run: r.id }), '')
      go(tab, r.id)
    }
  }
}
const sheet = document.querySelector('dialog')
const notice = document.querySelector('#notice')
const drafts = new Map()
const pendingKey = (device, run) => 'fleet.pending.v1.' + device + '.' + run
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
    const result = await fleetTarget.current('/actions/' + action, {
      method: 'POST',
      signal: AbortSignal.timeout(
        input.attachments ? 90000 : ['merge', 'publish', 'repository', 'agents'].includes(action) ? 90000 : 15000,
      ),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    })
    if (result.ok) return await result.json()
    if (result.status < 500) return { status: 'refused', code: result.status }
  } catch {}
  return { status: 'unknown' }
}
function receipt(runId, requestId) {
  return runId ? request('receipt', { runId, requestId }) : request('created', { requestId })
}
function openCreated(result, firstMessage, joining = false) {
  const page = joining ? tab : 0
  if (joining) history.replaceState(fleetTarget.state({ page, run: result.runId }), '')
  else history.pushState(fleetTarget.state({ page, run: result.runId }), '')
  go(page, result.runId)
  if (firstMessage && !thread) {
    content.replaceChildren()
    acceptedMessage('leader', firstMessage)
  }
}
// A receipt can arrive before the next snapshot. Never infer delivery from matching text.
function acceptedMessage(to, body, agent, attachments) {
  const row = savedMessage({ from: 'user', to, body, agent, attachments, at: Date.now() })
  queuedLabel(row)
  main.scrollTop = main.scrollHeight
}
async function checkDelivery(runId, requestId) {
  if (!navigator.onLine) return notify('Offline. Reconnect to check delivery.')
  const device = data.device
  const view = viewVersion
  const key = pendingKey(device, runId)
  const result = await receipt(runId, requestId)
  if (
    view !== viewVersion ||
    data?.device !== device ||
    (selected !== runId && tab !== 1 && recipient?.runId !== runId && !(recipient?.team && !runId)) ||
    (sessionStorage.getItem(key) !== requestId &&
      ![...drafts.values()].some((draft) => draft.requestId === requestId && draft.uncertain))
  )
    return
  if (result.status === 'queued') {
    if (sessionStorage.getItem(key) === requestId) sessionStorage.removeItem(key)
    fleetInbox.clearSent(requestId)
    if (!runId) return openCreated(result)
    notify('Queued on host')
    render()
  } else if (!sheet.open) {
    sheet.replaceChildren()
    add(sheet, 'h2', 'Delivery unknown').id = 'action-title'
    add(
      sheet,
      'p',
      'Check the conversation on the host first. Discarding a draft here cannot cancel delivery. Sending a new message may duplicate work.',
    )
    const actions = add(sheet, 'div', '', 'actions delivery-actions')
    button(actions, 'Close', () => sheet.close())
    const missing = [...drafts.entries()].find(
      ([, draft]) => draft.requestId === requestId && draft.hasFiles && !localFiles.get(draft)?.length,
    )
    if (missing)
      button(actions, 'Keep text as new draft', () => {
        const [id, draft] = missing
        const fresh = { ...draft }
        delete fresh.requestId
        delete fresh.uncertain
        drafts.set(id, fresh)
        if (!fleetInbox.saveDraft(id)) {
          drafts.set(id, draft)
          return
        }
        if (sessionStorage.getItem(key) === requestId) sessionStorage.removeItem(key)
        if (activeDraft === draft) hideDock()
        sheet.close()
        render()
      })
    const first = drafts.get(JSON.stringify([device, '', 'create-v3', {}]))
    if (
      !runId &&
      !selected &&
      !missing &&
      first?.uncertain &&
      first.requestId === requestId &&
      data.allow.includes('create') &&
      data.agents?.includes(first.agent)
    ) {
      button(actions, 'Review and retry', () => {
        sheet.close()
        compose('create', {})
      })
    }
    button(
      actions,
      [...drafts.values()].some((draft) => draft.requestId === requestId) ? 'Discard draft' : 'Clear warning',
      () => {
        if (sessionStorage.getItem(key) === requestId) sessionStorage.removeItem(key)
        fleetInbox.clearSent(requestId)
        sheet.close()
        render()
      },
      'stop',
    )
    sheet.showModal()
  }
}
const dock = document.querySelector('#dock')
let activeDraft, recipient
function hideDock() {
  dock.hidden = true
  dock.replaceChildren()
  activeDraft = undefined
}
function syncDock(current) {
  if (!current || !data.allow.includes('chat')) return hideDock()
  const choices = roomChoices()
  const target = recipient
    ? choices.find((c) => sameTarget(c.target, recipient))?.target
    : fleetTeam.addressed('leader')?.target
  if (!target) {
    if (sendingChat && activeDraft?.requestId === sendingChat) {
      nav.hidden = true
      return
    }
    hideDock()
    if (choices.some((c) => c.target)) {
      nav.hidden = true
      dock.hidden = false
      const pick = button(dock, 'Choose agent', () => fleetTeam.openExtras(undefined, true), 'choose-recipient')
      icon(pick, 'plus')
    }
    return
  }
  nav.hidden = true
  recipient = target
  compose('chat', recipient)
}
new ResizeObserver(() => {
  document.documentElement.style.setProperty('--dock-height', dock.offsetHeight + 'px')
}).observe(dock)
// A tap may inherit focus-visible when a dialog opens from a text field.
document.addEventListener(
  'pointerdown',
  (event) => {
    document.documentElement.toggleAttribute('data-touch', event.pointerType === 'touch')
  },
  true,
)
document.addEventListener(
  'keydown',
  (event) => {
    if (event.key === 'Tab' || event.key.startsWith('Arrow')) document.documentElement.removeAttribute('data-touch')
  },
  true,
)
// Safari can pan the visual viewport independently of resizing it.
const viewport = window.visualViewport
function fitKeyboard() {
  const root = document.documentElement
  const style = root.style
  // A collapsed browser toolbar also changes the viewport. Only compact
  // the controls when a keyboard-sized part of the screen is obscured.
  const obscured = window.innerHeight - viewport.height
  const keyboard = viewport.scale === 1 && obscured > 120
  root.toggleAttribute('data-keyboard', keyboard)
  if (keyboard) style.setProperty('--keyboard-bottom', Math.max(0, obscured - viewport.offsetTop) + 'px')
  else style.removeProperty('--keyboard-bottom')
  if (viewport.scale === 1) {
    style.setProperty('--remote-top', viewport.offsetTop + 'px')
    style.setProperty('--remote-height', viewport.height + 'px')
  } else {
    style.removeProperty('--remote-top')
    style.removeProperty('--remote-height')
  }
}
if (viewport) {
  window.addEventListener('resize', fitKeyboard)
  window.addEventListener('pageshow', fitKeyboard)
  viewport.addEventListener('resize', fitKeyboard)
  viewport.addEventListener('scroll', fitKeyboard)
  fitKeyboard()
}

// Keep the latest reply visible as the keyboard or multiline editor grows.
let previousHeight = main.clientHeight
new ResizeObserver(() => {
  if (!dock.hidden && main.clientHeight < previousHeight && atBottom(main, previousHeight))
    main.scrollTop = main.scrollHeight
  previousHeight = main.clientHeight
  updateJumps()
}).observe(main)

function sendIcon(submit) {
  submit.replaceChildren()
  icon(submit, 'send')
  submit.setAttribute('aria-label', 'Send message')
}
function compose(action, target, gate, starter) {
  const originRun = selected
  const joining = !!target.team
  const create = action === 'create' || joining
  const runId = create ? '' : (target.runId ?? selected)
  const device = data.device
  const key = pendingKey(device, runId)
  const inline = action === 'chat'
  const chat = create || inline
  const stop = action === 'stop'
  // Older clients reconstruct create requests without selected repositories.
  // Give the draft a distinct action so a rollback cannot send it in the parent.
  const address = target.runId ? { name: target.name, expected: target.expected } : target
  const id = JSON.stringify([device, runId, create ? 'create-v3' : inline ? 'chat-v3' : action, address])
  const draft = drafts.get(id) ?? { message: '' }
  drafts.set(id, draft)
  const surface = starter ?? (inline ? dock : sheet)
  if (inline) {
    if (activeDraft === draft) return
    activeDraft = draft
    dock.hidden = false
  }
  surface.replaceChildren()
  const title = joining
    ? 'Message @' + target.agent
    : create
      ? 'New chat'
      : stop
        ? 'Stop ' + target.name + '?'
        : inline
          ? 'Message ' + target.name
          : 'Answer decision'
  if (!inline && !starter) {
    add(sheet, 'h2', title).id = 'action-title'
    add(
      sheet,
      'p',
      create
        ? data.allow.includes('approval')
          ? 'Review supported tool requests here. Other approvals stay on the host.'
          : 'Tool approvals stay on the host.'
        : stop
          ? 'Only this attempt will be stopped. Other agents can keep working.'
          : gate.body,
    )
  }
  let repositories
  if (create && !joining && data.folder && data.allow.includes('projects')) {
    repositories = add(surface, 'fieldset', '', 'device')
    repositories.disabled = !!draft.requestId
    const chosen = new Set(draft.members ? draft.members.split(',') : [])
    const title = add(repositories, 'legend', 'Loading repositories…')
    const scope = add(repositories, 'p', '')
    function showScope() {
      scope.textContent = chosen.size
        ? 'Isolated worktrees · ' + [...chosen].join(', ')
        : 'No selection · chat in the original folder'
    }
    showScope()
    request('projects', { branch: '' }).then((result) => {
      if (!title.isConnected) return
      if (result.members?.length === 0 && !chosen.size) {
        repositories.remove()
        return
      }
      title.textContent = result.members?.length
        ? 'Task repositories · select for isolated worktrees'
        : 'No repositories available'
      for (const name of new Set([...(result.members ?? []), ...chosen])) {
        const label = add(repositories, 'label', '')
        const box = add(label, 'input', '')
        box.type = 'checkbox'
        box.checked = chosen.has(name)
        add(label, 'span', result.members?.includes(name) ? name : name + ' (unavailable)')
        box.onchange = () => {
          if (box.checked) chosen.add(name)
          else chosen.delete(name)
          draft.members = [...chosen].join(',')
          showScope()
          fleetInbox.saveDraft(id)
        }
      }
      if (!result.members) add(repositories, 'p', 'Refresh to check repository access.')
    })
  }
  const editor = chat ? add(surface, 'div', '', 'composer') : surface
  const choice = inline ? roomChoices().find((c) => sameTarget(c.target, target)) : undefined
  const labelName = choice?.label
  const tray = chat && (data.uploads || draft.hasFiles) ? fleetTeam.fileTray(editor, draft, id, sizeField) : undefined
  let field
  let composing = false
  if (!stop) {
    if (gate?.options.length) {
      field = add(editor, 'select', '')
      for (const option of gate.options) add(field, 'option', option).value = option
      if (draft.message) field.value = draft.message
    } else {
      field = add(editor, chat ? 'textarea' : 'input', '')
      field.maxLength = 4000
      field.value = draft.message
      field.placeholder = inline ? 'Message or @mention…' : create ? 'Describe a task or ask a question' : 'Your answer'
    }
    field.setAttribute('aria-label', title)
    const mentions = chat ? fleetTeam.mentionMenu(editor, field, draft, inline) : undefined
    if (chat) {
      field.addEventListener('compositionstart', () => {
        composing = true
        submit.disabled = true
      })
      field.addEventListener('compositionend', () => {
        composing = false
        sizeField()
      })
    }
    field.oninput = (event) => {
      if (chat && !draft.requestId && !composing && !event?.isComposing) {
        const mention = /^@([a-z0-9-]+)\s+([\s\S]*)$/i.exec(field.value)
        if (mention) {
          const name = mention[1].toLowerCase()
          if (picker && data.agents.includes(name) && !mention[2].startsWith('@')) {
            picker.value = name
            picker.onchange()
            field.value = mention[2]
          } else if (inline) {
            const next = mention[2].startsWith('@') ? undefined : fleetTeam.addressed(name)?.target
            if (next && sameTarget(next, target)) field.value = mention[2]
            else if (next && !draft.hasFiles) {
              const prior = field.value
              field.value = draft.message = ''
              fleetInbox.saveDraft(id)
              chooseRecipient(next)
              const destination = dock.querySelector('textarea')
              if (!mention[2]) return
              if (destination && !destination.value && !destination.disabled && !activeDraft?.hasFiles) {
                destination.value = mention[2]
                destination.oninput()
                return
              }
              chooseRecipient(target)
              const restored = dock.querySelector('textarea')
              restored.value = draft.message = prior
              fleetInbox.saveDraft(id)
              notify('That agent has a draft. Switch with + to review it.')
              return
            }
          }
        }
      }
      draft.message = field.value
      if (picker?.value) draft.agent = picker.value
      mentions?.()
      delete draft.refused
      if (chat) fleetInbox.saveDraft(id)
      if (chat) sizeField()
    }
    if (draft.requestId) field.disabled = true
  }
  const actions = add(editor, 'div', '', chat ? 'composer-bar' : 'actions')
  let picker, cancel, plus
  if (chat && (data.uploads || inline)) {
    plus = button(
      actions,
      '＋',
      () => fleetTeam.openExtras(draft.requestId ? undefined : tray?.pick, inline),
      'add-options',
    )
    plus.setAttribute('aria-label', inline ? 'Attachments and agents' : 'Add attachments')
  }
  if (create && !joining) {
    picker = add(actions, 'select', '', 'agent-picker')
    picker.setAttribute('aria-label', 'Agent')
    const mark = add(actions, 'span', '', 'picker-brand')
    const refreshBrand = () => {
      mark.replaceChildren()
      brand(mark, picker.value)
    }
    let choices
    picker.syncAgents = () => {
      const agents = data.agents ?? []
      const signature = agents.join(',')
      if (choices === signature) return
      const current = picker.value || draft.agent
      const choicesChanged = choices !== undefined
      choices = signature
      picker.replaceChildren()
      for (const name of agents) add(picker, 'option', toolName(name)).value = name
      if (current && !agents.includes(current)) {
        // Losing catalog access must never send an existing draft to the first available tool.
        draft.agent = current
        const unavailable = add(picker, 'option', toolName(current) + ' · Unavailable')
        unavailable.value = ''
        unavailable.disabled = true
        picker.value = ''
      } else if (current) picker.value = current
      editor.querySelector('.mentions')?.syncAgents()
      refreshBrand()
      if (choicesChanged) sizeField()
    }
    picker.syncAgents()
    picker.onchange = () => {
      refreshBrand()
      sizeField()
      draft.agent = picker.value
      fleetInbox.saveDraft(id)
    }
    picker.disabled = !!draft.requestId
  } else if (inline) {
    const label = button(actions, '@' + labelName, () => fleetTeam.openExtras(undefined, true), 'recipient')
    label.setAttribute('aria-label', 'Choose agent, current @' + labelName)
    brand(label, choice?.tool)
    icon(label, 'next')
  }
  if (!inline && !starter) cancel = button(actions, 'Cancel', () => sheet.close(), create ? 'plain' : '')
  const submit = button(actions, stop ? 'Stop attempt' : chat ? '' : 'Answer', submitAction, stop ? 'stop' : 'primary')
  const feedback = add(surface, 'p', '', 'feedback')
  feedback.setAttribute('role', 'status')
  let expand,
    expanded = false
  if (chat) {
    // Keep the same field, selection, attachments and addressed draft when expanding.
    expand = button(
      actions,
      'Expand',
      () => {
        expanded = !expanded
        sizeField()
        field.focus({ preventScroll: true })
      },
      'expand',
    )
    field.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || !expanded || event.isComposing || composing) return
      event.preventDefault()
      expanded = false
      sizeField()
    })
    sendIcon(submit)
    if (draft.requestId && !(draft.hasFiles && !localFiles.get(draft)?.length))
      feedback.textContent = draft.outbox
        ? 'Queued offline. Manage in Activity.'
        : draft.uncertain
          ? 'Retry sends this exact message with the same request ID.'
          : 'Check delivery before sending another message.'
  }
  if (starter)
    add(
      surface,
      'p',
      data.allow.includes('approval')
        ? 'Review supported tool requests here. Other approvals stay on the host.'
        : 'Tool approvals stay on the host.',
    )
  if (!inline && !starter) sheet.showModal()
  if (chat) sizeField()
  if (!inline && !starter && field && !field.disabled) field.focus()
  function sizeField() {
    if (!field.value) expanded = false
    editor.classList.toggle('expanded', expanded)
    field.style.height = 'auto'
    if (!expanded) field.style.height = field.scrollHeight + 'px'
    expand.hidden = !expanded && (!field.value || field.scrollHeight <= field.clientHeight + 1)
    expand.textContent = expanded ? 'Collapse' : 'Expand'
    expand.setAttribute('aria-expanded', String(expanded))
    submit.disabled =
      composing ||
      (!field.value.trim() && !draft.hasFiles) ||
      !!draft.requestId ||
      field.value.trimStart().startsWith('@') ||
      (!!picker && !picker.value)
    if (draft.uncertain) retryButton()
  }
  function retryButton() {
    if ((picker && !picker.value) || (draft.hasFiles && !localFiles.get(draft)?.length)) return
    submit.textContent = 'Retry'
    submit.setAttribute('aria-label', 'Retry same message')
    submit.disabled = false
  }
  async function submitAction() {
    if (composing) return
    if (chat && !draft.requestId && field.value.trimStart().startsWith('@')) {
      feedback.textContent = 'Choose one recipient with + before sending. Attach files after choosing.'
      return
    }
    const files = localFiles.get(draft) ?? []
    if (draft.hasFiles && !files.length) {
      feedback.textContent = 'Choose the attachments again before sending.'
      return
    }
    if (!stop && !field.value.trim() && !files.length) {
      feedback.textContent = 'Enter a message first.'
      return
    }
    if (draft.outbox) return
    if (create && !joining) {
      if (!picker.value) {
        feedback.textContent = 'Choose an available agent.'
        return
      }
      draft.agent = picker.value
    }
    const launch = joining
      ? { team: target.team, agent: target.agent }
      : create
        ? { agent: picker.value, ...(draft.members ? { members: draft.members } : {}) }
        : { runId, ...target }
    const retrying = !!draft.requestId
    if (!navigator.onLine) {
      if (files.length || joining) {
        feedback.textContent = 'Reconnect to send. Your draft is still here.'
        return
      }
      if (
        chat &&
        !retrying &&
        !sessionStorage.getItem(key) &&
        window.confirm?.('Queue this message on the phone and send it automatically on reconnect?')
      ) {
        draft.requestId = crypto.randomUUID()
        const body = {
          ...launch,
          message: field.value,
          requestId: draft.requestId,
        }
        draft.message = field.value
        delete draft.refused
        draft.outbox = { time: Date.now(), body }
        if (!fleetInbox.saveDraft(id)) {
          delete draft.outbox
          delete draft.requestId
          return
        }
        field.disabled = submit.disabled = true
        feedback.textContent = 'Queued offline. Manage in Activity.'
        if (create && !starter) sheet.close()
        render()
        return
      }
      feedback.textContent = retrying ? 'Offline. Earlier delivery is still unconfirmed.' : 'Offline. Nothing was sent.'
      return
    }
    const body = launch
    if (!stop) body.message = files.length && !field.value.trim() ? 'See attached files.' : field.value
    if (chat) {
      const pending = sessionStorage.getItem(key)
      if (pending && pending !== draft.requestId) {
        feedback.textContent = 'Check delivery of the last message before sending another.'
        return
      }
      draft.requestId ??= crypto.randomUUID()
      body.requestId = draft.requestId
      draft.message = field.value
      if (!fleetInbox.saveDraft(id)) {
        if (!retrying) delete draft.requestId
        return
      }
      sessionStorage.setItem(key, draft.requestId)
    }
    draft.uncertain = false
    if (cancel) cancel.disabled = true
    submit.disabled = true
    if (chat) {
      field.readOnly = true
      feedback.textContent = 'Sending…'
      sendIcon(submit)
      submit.setAttribute('aria-label', 'Sending message')
      submit.setAttribute('aria-busy', 'true')
      if (inline) sendingChat = body.requestId
    } else {
      if (field) field.disabled = true
      feedback.textContent = 'Submitting…'
    }
    if (picker) picker.disabled = true
    if (repositories) repositories.disabled = true
    if (starter) submittingFirst = starter
    if (plus) plus.disabled = true
    tray?.draw()
    let result
    const targetVersion = fleetTarget.generation
    try {
      if (files.length) body.attachments = await fleetTeam.encodeFiles(files)
      if (data?.device !== device || drafts.get(id) !== draft) throw Error()
      result = await request(joining ? 'create' : action, body)
    } catch {
      result = { status: 'refused' }
    }
    if (plus) plus.disabled = false
    // A refused retry cannot settle the first request.
    if (retrying && result.status === 'refused') result = { status: 'unknown' }
    if (fleetTarget.generation !== targetVersion) return
    if (chat && result.status === 'unknown') {
      feedback.textContent = 'Checking delivery…'
      const saved = await receipt(runId, body.requestId)
      if (fleetTarget.generation !== targetVersion) return
      if (saved.status === 'queued') result = saved
    }
    if (starter && submittingFirst === starter) submittingFirst = undefined
    if (inline && sendingChat === body.requestId) sendingChat = undefined
    if (chat) {
      submit.setAttribute('aria-busy', 'false')
      field.readOnly = false
    }
    draft.uncertain = chat && result.status === 'unknown'
    const success = ['queued', 'recorded', 'requested'].includes(result.status)
    if (success && drafts.get(id) === draft) drafts.delete(id)
    if (result.status === 'refused') {
      delete draft.requestId
      if (repositories) repositories.disabled = false
    }
    if (chat) fleetInbox.saveDraft(id)
    const composerOpen =
      !document.hidden &&
      (inline || starter || sheet.open) &&
      submit.isConnected &&
      selected === originRun &&
      data?.device === device
    // A late create receipt is the way back to the new Run when its composer is gone.
    const keepReceipt = create && result.status === 'queued' && !composerOpen
    if (
      chat &&
      !keepReceipt &&
      sessionStorage.getItem(key) === body.requestId &&
      (success || result.status === 'refused')
    )
      sessionStorage.removeItem(key)
    if (!composerOpen) {
      if (activeDraft === draft) hideDock()
      if (data?.device === device && selected === originRun) render()
      return
    }
    if (success) {
      if (!inline && !starter) sheet.close()
      if (joining) return openCreated(result, body.message, true)
      if (inline) {
        if (
          result.id &&
          !result.duplicate &&
          !thread?.messages.some((m) => m.id === result.id) &&
          !data.snapshot.current?.peers?.some((p) => p.messages.some((m) => m.id === result.id))
        ) {
          acceptedMessage(
            target.name,
            body.message,
            labelName,
            files.map((f) => f.name),
          )
        }
        localFiles.delete(draft)
        delete draft.hasFiles
        tray?.draw()
        draft.message = field.value = ''
        sendIcon(submit)
        delete draft.requestId
        drafts.set(id, draft)
        feedback.textContent = ''
        field.disabled = false
        sizeField()
      }
      if (create) return openCreated(result, result.duplicate ? undefined : body.message)
      if (result.status === 'recorded') notify('Decision recorded')
      if (result.status === 'requested') notify('Stop requested')
      connect()
      return
    }
    if (cancel) cancel.disabled = false
    if (result.status === 'refused') {
      if (chat) {
        sendIcon(submit)
        tray?.draw()
        if (picker) picker.disabled = false
        field.disabled = submit.disabled = false
        feedback.textContent = inline
          ? 'Message refused. Refresh and check access.'
          : draft.members
            ? 'Could not start. Check repository selection, access and agent setup.'
            : 'Could not start. Check access and the agent setup on the host.'
        return
      }
      feedback.textContent = 'Request refused. Refresh the run and check access.'
    } else {
      feedback.textContent = 'Delivery unknown. Check the latest run state before retrying.'
      if (chat) {
        field.disabled = true
        retryButton()
      }
    }
    render()
  }
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    navigation.close()
    fleetWorkbench.detachTerminal()
    viewVersion++
    rememberPosition()
    reviewPending.hidden = latest.hidden = true
    if (data && !selected) hiddenOffset = main.scrollTop
    if (tab !== 6) fleetIndex.capture()
    forgetPreviews()
    if (fleetWorkbench.closePreview() && history.state?.reading) history.back()
    sheet.close()
    fleetBotMenu.suspend()
    extras.close()
    extras.replaceChildren()
    disconnect()
    quick.hidden = true
    hideDock()
    content.replaceChildren()
    replyPreview = replyView = replyStatus = undefined
    data = undefined
    fleetTeam.chatHeader()
    project.textContent = 'Fleet Server'
    filter.hidden = true
    status('Paused')
  } else resume()
})
window.addEventListener('pageshow', (event) => {
  if (event.persisted) resume()
})
window.addEventListener('offline', () => {
  if (document.hidden || !form.hidden || !credential) return
  disconnect()
  fleetWorkbench.detachTerminal()
  status('Offline')
})
window.addEventListener('online', resume)
// Require a tap before exchanging or replacing a credential, even on a scanned link.
function scanInvitation() {
  const invitation = fleetInvitation(location.protocol, location.hash)
  if (invitation === undefined) return false
  history.replaceState(null, '', '/')
  pair(!!credential)
  if (invitation) code.value = invitation
  else error.textContent = 'Invalid pairing link. Scan a new code.'
  return true
}
window.addEventListener('hashchange', scanInvitation)
function restoreView() {
  const saved = credential && fleetTarget.recall('selection')
  if (!fleetTarget.owns(history.state)) history.replaceState(null, '')
  if (credential && history.state?.run) go(history.state.page ?? tab, history.state.run)
  else if (credential && history.state?.codeRun !== undefined) go(3)
  else if (credential && history.state?.page !== undefined) go(history.state.page)
  else if (saved && !tab && (saved.terminal || saved.run || [...pages, 3, 4, 5].includes(saved.page))) {
    const page = saved.terminal ? 4 : (saved.page ?? 0)
    history.replaceState(
      fleetTarget.state({ page, run: saved.run, codeRun: saved.codeRun, codeMember: saved.codeMember }),
      '',
    )
    go(page, saved.run)
  } else if (credential && !tab && fleetTarget.load()?.info.features?.includes('conversations'))
    fleetChats.restore(fleetTarget.load().info)
  else connect(true)
}

fleetSettings.apply()
if (!scanInvitation()) restoreView()

async function hostCard(card, retries = 4) {
  const state = await request('status', {})
  if (!card.isConnected) return
  card.replaceChildren()
  if (!state.instance) {
    // Restart can briefly retire the status socket. Retry only the read.
    if (retries && (state.code === 409 || state.status === 'unknown')) {
      add(card, 'p', 'Reconnecting to host…')
      setTimeout(() => {
        if (card.isConnected) hostCard(card, retries - 1)
      }, 1200)
      return
    }
    add(card, 'p', 'Host unavailable')
    button(card, 'Retry', () => hostCard(card))
    return
  }
  add(card, 'strong', 'Fleet ' + state.version + ' · ' + (state.current?.slice(0, 12) ?? 'Local'))
  add(card, 'p', state.message)
  const running = data.snapshot.runs.filter((r) => r.state === 'running')
  if (state.terminals === null) add(card, 'p', 'Terminal inventory unavailable')
  else if (state.terminals) add(card, 'p', state.terminals + ' shells open. Compatible updates preserve them.')
  add(card, 'p', state.occupied ? 'Host busy or dashboard attached' : 'Runtime idle')
  for (const r of running) add(card, 'p', r.title)
  async function perform(action) {
    const wait = state.occupied || (action !== 'restart' && state.terminals !== 0)
    if (
      !['check', 'cancel'].includes(action) &&
      !window.confirm(
        (wait ? 'Wait for idle, then ' : '') +
          action +
          ' Fleet? ' +
          (action === 'update' ? state.latest : action === 'rollback' ? state.previous : '') +
          ' Active Runtime clients block this action.',
      )
    )
      return
    card.replaceChildren()
    add(card, 'p', 'Requesting ' + action + '…')
    const reply = await request('maintenance', { action, wait, revision: state.revision, instance: state.instance })
    if (reply.status !== 'requested')
      notify(reply.status === 'unknown' ? 'Check host status before retrying' : 'Host changed. Refresh first.')
    if (card.isConnected) hostCard(card)
  }
  if (state.busy) {
    button(card, 'Cancel pending maintenance', () => perform('cancel'))
    setTimeout(() => {
      if (card.isConnected) hostCard(card)
    }, 1800)
    return
  }
  button(card, 'Restart Runtime', () => perform('restart'))
  if (state.current) {
    button(card, 'Check main', () => perform('check'))
    if (state.latest && state.latest !== state.current) {
      const link = add(card, 'a', 'Review changes ↗')
      const ref =
        state.current === 'launcher' ? 'commit/' + state.latest : 'compare/' + state.current + '...' + state.latest
      link.href = 'https://github.com/gtchaos/coding-fleet/' + ref
      link.target = '_blank'
      link.rel = 'noopener noreferrer'
      add(card, 'br', '')
      button(card, 'Install ' + state.latest.slice(0, 12), () => perform('update'), 'primary')
    }
    if (state.previous) button(card, 'Roll back to ' + state.previous.slice(0, 12), () => perform('rollback'))
  } else add(card, 'p', 'For upgrades start Fleet Server with --managed.')
  button(card, 'Refresh', () => hostCard(card))
}
