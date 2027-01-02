globalThis.fleetLabel = (en, zh) => (navigator.language?.startsWith('zh') ? zh : en)
globalThis.fleetIndex = (() => {
  const t = fleetLabel
  const faces = ['🐳', '🐼', '🐥', '🐱', '🦊', '🐸', '🐧', '🐨']
  function face(parent, id) {
    const n = Number.parseInt(id.slice(0, 2), 16) % faces.length
    const mark = add(parent, 'span', faces[n], 'bot-face')
    mark.dataset.tint = String(n % 4)
    return mark
  }
  // Keep navigation state in this tab only. A fresh snapshot may replace
  // the list before its first inbox request has finished.
  let saved
  let recent
  let pendingRead
  let eviction
  function leave() {
    pendingRead = undefined
    lookup.oninput = narrow.onclick = null
  }
  function forget() {
    clearTimeout(eviction)
    leave()
    recent = undefined
  }
  function scope(info) {
    return fleetChats.key(info, 'inbox', info.revision)
  }
  // Share the initial read between the local render and the first stream
  // frame. Opening a new view always gets its own refresh.
  function prefetch(info) {
    const key = scope(info)
    if (pendingRead?.key === key && pendingRead.version === viewVersion && pendingRead.until > Date.now())
      return pendingRead
    const promise = fleetResource('/conversations/inbox')
    const read = { key, version: viewVersion, promise, until: Date.now() + 12000 }
    pendingRead = read
    // A navigation may leave before the verified stream consumes the read.
    promise.catch(() => {
      if (pendingRead === read) pendingRead = undefined
    })
    return read
  }
  function rememberInbox(info, value) {
    const at = Date.now()
    recent = {
      key: scope(info),
      value,
      version: viewVersion,
      at,
      until: Math.min(info.expires ?? Infinity, at + 30000),
    }
    clearTimeout(eviction)
    eviction = setTimeout(() => {
      recent = undefined
    }, recent.until - at)
  }
  function remember(info, id, page) {
    if (recent?.key !== scope(info) || !page.title) return
    const { chats, bots } = recent.value
    if (chats.some((row) => row.conversation === id)) return
    // The first message can finish before the new thread appears in the index.
    const { title, state, agent, unread } = page
    const row = { conversation: id, title, state, agent, unread, archived: page.archived }
    const profiles = page.bot && !page.archived ? [page.bot, ...bots.filter((b) => b.id !== page.bot.id)] : bots
    recent.value = { chats: [row, ...chats], bots: profiles }
  }
  function reset() {
    saved = undefined
    narrow.dataset.unread = 'false'
    narrow.setAttribute('aria-pressed', 'false')
  }
  function capture() {
    const list = content.querySelector('.conversation-list')
    if (!list || tab === 6 || selected) return
    const info = fleetTarget.load()?.info
    if (!info) return reset()
    const scope = fleetChats.key(info, 'index', tab)
    if (!list.dataset.ready && saved?.scope === scope) return
    saved = {
      scope,
      query: lookup.value,
      unread: narrow.dataset.unread === 'true',
      offset: main.scrollTop,
      closed: Array.from(list.querySelectorAll('.chat-group'))
        .filter((group) => !group.open)
        .map((group) => group.dataset.group),
    }
  }
  function group(parent, name, id, closed) {
    const block = add(parent, 'details', '', 'chat-group')
    block.dataset.group = id
    block.open = !closed.includes(id)
    const title = add(block, 'summary', '')
    add(title, 'span', name)
    icon(title, 'next')
    return block
  }
  async function list(parent, heading, page, select, filterRuns, firstFrame) {
    const info = fleetTarget.load().info
    const root = parent
    // A sheet can keep the previous index connected as an inert backdrop.
    const version = viewVersion
    const active = () => version === viewVersion && page === tab && root === content.querySelector('.conversation-list')
    const previous = saved?.scope === fleetChats.key(info, 'index', page) ? saved : undefined
    if (saved && !previous) reset()
    if (previous) {
      lookup.value = previous.query
      if (page < 2) filter.value = previous.query
      narrow.dataset.unread = String(previous.unread)
      narrow.setAttribute('aria-pressed', String(previous.unread))
    }
    let closed = previous?.closed ?? []
    let offset = previous?.offset ?? 0
    const create = data.allow.includes('create')
    const botPage = page === 8
    const feed = page === 7
    const activity = page === 1
    const workspace = info.workspaceName ?? data.workspaceName ?? data.workspace
    const pending = localStorage.getItem(fleetChats.key(info, 'draft', 'new'))
    const queryLabel = botPage
      ? t('Search bots', '搜索 Bots')
      : activity
        ? t('Search activity', '搜索活动')
        : t('Search chats', '搜索对话')
    lookup.placeholder = queryLabel
    lookup.setAttribute('aria-label', queryLabel)
    quick.hidden = false
    startChat.hidden = !create || botPage || activity
    startChat.setAttribute('aria-label', pending ? t('Open draft', '打开草稿') : t('New chat', '新建对话'))
    startChat.onclick = () => select('new')
    narrow.hidden = feed || botPage
    narrow.setAttribute('aria-label', t('Unread only', '仅看未读'))
    if (feed) {
      const settings = add(heading, 'button', '', 'feed-settings')
      settings.setAttribute('aria-label', t('Settings', '设置'))
      icon(settings, 'settings')
      settings.onclick = () => openTool(5)
    }
    if (botPage && create) {
      const plus = add(heading, 'button', '')
      icon(plus, 'plus')
      plus.setAttribute('aria-label', t('Create Bot', '新建 Bot'))
      plus.onclick = () => select('create-bot')
    }
    const workspaceView = page === 0 && !!history.state?.workspaces
    if (page === 0) {
      const tabs = add(parent, 'div', '', 'index-tabs')
      for (const [label, value] of [
        [t('Chats', '对话'), false],
        [t('Workspace', '工作区'), true],
      ]) {
        const control = add(tabs, 'button', label)
        control.setAttribute('aria-pressed', String(value === workspaceView))
        control.onclick = () => {
          if (value === workspaceView) return
          history.replaceState(fleetTarget.state({ page, workspaces: value }), '')
          reset()
          lookup.value = filter.value = ''
          main.scrollTop = 0
          content.replaceChildren()
          render()
        }
      }
      parent = add(parent, 'div', '')
      if (workspaceView && data.workspaces) {
        lookup.oninput = null
        return fleetWorkspaces.open(parent, info)
      }
      if (!workspaceView && data.workspaces) {
        const current = add(heading, 'button', workspace, 'current-workspace')
        icon(current, 'folder')
        current.onclick = () => tabs.children[1].click()
      }
    }
    let redraw
    function applyFilter() {
      if (!active()) return
      saved = undefined
      closed = []
      offset = main.scrollTop = 0
      if (page < 2) {
        filter.value = lookup.value
        filterRuns()
      }
      redraw?.()
    }
    lookup.oninput = applyFilter
    narrow.onclick = () => {
      const value = narrow.dataset.unread !== 'true'
      narrow.dataset.unread = String(value)
      narrow.setAttribute('aria-pressed', String(value))
      applyFilter()
    }
    function display({ chats, bots }) {
      const byHome = new Map(bots.filter((b) => b.home).map((b) => [b.home, b]))
      // Other paired devices can read the chat without having this Bot's drawer.
      const inDrawer = new Set(bots.flatMap((b) => b.previous ?? []))
      const byChat = new Map(chats.map((c) => [c.conversation, c]))
      function row(container, item, bot) {
        const control = add(container, 'button', '', 'chat-row')
        control.onclick = () => select(item?.conversation ?? 'bot-' + bot.id, false, bot?.name)
        if (container.className === 'chat-group') {
          const dot = add(control, 'span', '', 'chat-dot')
          if (item?.unread) dot.dataset.unread = 'true'
          const mark = add(control, 'span', '', 'chat-brand')
          brand(mark, item.agent?.tool)
        } else if (bot) face(control, bot.id)
        else avatar(control, item.agent?.tool)
        const copy = add(control, 'span', '', 'chat-copy')
        add(copy, 'strong', bot?.name ?? item.title)
        const status = fleetChats.labels[item?.state]
        const preview =
          (item?.archived && t('Chat history · Read only', '历史聊天 · 只读')) ||
          status ||
          (item?.preview !== item?.title && item?.preview) ||
          bot?.role ||
          toolName(item?.agent?.tool) ||
          t('Chat', '对话')
        add(
          copy,
          'small',
          preview.replaceAll('**', ''),
          ['paused', 'mismatch', 'uncertain'].includes(item?.state) ? 'attention' : '',
        )
        const when = add(control, 'time', stamp(item?.updatedAt))
        if (item?.unread) when.setAttribute('aria-label', t('Unread', '未读') + ' · ' + when.textContent)
      }
      function draw() {
        parent.replaceChildren()
        const query = lookup.value.trim().toLowerCase()
        const matches = (value) => value.toLowerCase().includes(query)
        const onlyUnread = !narrow.hidden && narrow.dataset.unread === 'true'
        const results = chats.filter((c) => {
          if (inDrawer.has(c.conversation) || (onlyUnread && !c.unread)) return false
          const bot = byHome.get(c.conversation)
          return matches([bot?.name, c.title, c.preview].join(' '))
        })
        const available = bots.filter((b) => matches(b.name) || (botPage && matches(b.role ?? '')))
        if (botPage) {
          for (const bot of available) row(parent, byChat.get(bot.home), bot)
          if (!available.length && !query) {
            fleetChats.welcome(
              parent,
              t('Your Bots', '我的 Bots'),
              t('Create a teammate with its own role and chat.', '为常用的助手设定角色，保留独立的对话。'),
            )
            if (create) button(parent, t('Create Bot', '新建 Bot'), () => select('create-bot'), 'index-cta')
          }
        } else if (feed) {
          if (available.length) {
            const strip = add(parent, 'div', '', 'bot-strip')
            for (const bot of available) {
              const tile = add(strip, 'button', '', 'bot-tile')
              face(tile, bot.id)
              add(tile, 'strong', bot.name)
              tile.onclick = () => select(bot.home ?? 'bot-' + bot.id, false, bot.name)
            }
          }
          if (query) {
            for (const item of results) row(parent, item, byHome.get(item.conversation))
            if (!available.length && !results.length) add(parent, 'p', t('No matches', '没有匹配的结果'), 'index-empty')
            return
          }
          for (const [states, title] of [
            [['uncertain', 'paused', 'mismatch'], t('Needs attention', '需要处理')],
            [['running', 'queued'], t('In progress', '工作中')],
          ]) {
            const items = results.filter((item) => states.includes(item.state))
            if (items.length) {
              add(parent, 'h2', title)
              for (const item of items) row(parent, item, byHome.get(item.conversation))
            }
          }
          add(parent, 'h2', t('Computer', '电脑'))
          const host = add(parent, 'button', '', 'host-row')
          add(host, 'span', data.computerName || workspace)
          add(host, 'small', t('Connection details', '连接详情'))
          host.onclick = () => openTool(5, '', 'host')
        } else if (activity) {
          for (const item of results) row(parent, item, byHome.get(item.conversation))
        } else {
          if (workspaceView) {
            const block = group(parent, workspace, 'chats', closed)
            add(block, 'p', t('Paired workspace', '已配对工作区') + ' · ' + results.length + t(' chats', ' 个对话'))
            for (const item of results) row(block, item, byHome.get(item.conversation))
          } else {
            const homes = results.filter((item) => byHome.has(item.conversation))
            if (homes.length) {
              const block = group(parent, 'Bots', 'bots', closed)
              for (const item of homes) row(block, item, byHome.get(item.conversation))
            }
            const regular = results.filter((item) => !byHome.has(item.conversation))
            if (regular.length) {
              const block = group(parent, workspace, 'chats', closed)
              for (const item of regular) row(block, item)
            }
          }
        }
        if (
          !feed &&
          !workspaceView &&
          !(botPage ? available : results).length &&
          (botPage || !data.snapshot.runs.length || (query && !content.querySelector('.run')))
        ) {
          if (query || onlyUnread) add(parent, 'p', t('No matches', '没有匹配的结果'), 'index-empty')
          else if (activity)
            fleetChats.welcome(
              parent,
              t('All caught up', '暂无活动'),
              t('Recent replies will appear here.', '最近的回复会显示在这里。'),
            )
          else if (!botPage)
            fleetChats.welcome(
              parent,
              t('No chats yet', '暂无对话'),
              create
                ? t('Tap + to start a chat.', '点右下角的 ＋ 开始对话。')
                : t('Chats will appear here.', '工作区中的对话会显示在这里。'),
            )
        }
      }
      redraw = draw
      draw()
      root.dataset.ready = 'true'
      saved = undefined
      if (offset && !main.scrollTop) main.scrollTop = offset
    }
    const cached = recent?.key === scope(info) && Date.now() < recent.until ? recent.value : undefined
    if (cached) {
      display(cached)
      // Returning from a thread reconnects the stream. Its first snapshot
      // often arrives just after this navigation's inbox has resolved.
      if (firstFrame && recent.version === version && Date.now() - recent.at < 1000) return
    }
    // A subsequent snapshot may describe a change newer than the in-flight
    // read. Only the latest active render starts the follow-up after it settles.
    const inFlight = pendingRead
    let read = prefetch(info)
    if (firstFrame === false && read === inFlight) read.refresh = true
    root.setAttribute('aria-busy', 'true')
    try {
      let value = await read.promise
      if (read.refresh && active() && pendingRead === read) {
        pendingRead = undefined
        read = prefetch(info)
        value = await read.promise
      }
      if (!active() || pendingRead !== read) return
      pendingRead = undefined
      rememberInbox(info, value)
      root.setAttribute('aria-busy', 'false')
      if (cached) {
        if (JSON.stringify(cached) === JSON.stringify(value)) return
        capture()
        offset = saved?.offset ?? 0
        closed = saved?.closed ?? []
      }
      display(value)
    } catch (error) {
      if (!active()) return
      root.setAttribute('aria-busy', 'false')
      if (error.message === '401') return pair()
      if (cached && !['403', '404'].includes(error.message)) {
        notify(t('Showing recent chats. Refresh to reconnect.', '暂时显示上次的对话，请刷新重试。'))
        return
      }
      recent = undefined
      redraw = undefined
      parent.replaceChildren()
      add(parent, 'p', t('Chats unavailable.', '无法加载对话。'))
      button(parent, t('Refresh', '刷新'), connect)
    }
  }
  return { list, face, capture, reset, prefetch, leave, forget, remember, rememberInbox }
})()
