// Conversation navigation owns a separate history entry. A cold open
// validates the saved target before restoring text or issuing any action.
globalThis.fleetChats = (() => {
  const prefix = '/conversations'
  // Only committed messages are previewable. Live actions, permissions,
  // image data and drafts always require the current verified view.
  const recent = new Map()
  function forget() {
    for (const entry of recent.values()) clearTimeout(entry.timer)
    recent.clear()
  }
  function discard(key) {
    clearTimeout(recent.get(key)?.timer)
    recent.delete(key)
  }
  function remember(key, info, page, more) {
    discard(key)
    if (!page.items.length) return
    if (recent.size >= 3) discard(recent.keys().next().value)
    const until = Math.min(info.expires ?? Infinity, Date.now() + 30000)
    const timer = setTimeout(() => recent.delete(key), until - Date.now())
    const { items, bot, agent, title } = page
    const footer = page.send ? dock.offsetHeight : 0
    recent.set(key, { items, bot, agent, title, more, until, timer, footer })
  }
  function key(info, kind, id = '') {
    return 'fleet.conversation.v1.' + JSON.stringify([info.host, info.origin, info.workspace, info.id, kind, id])
  }
  function isSheet(id) {
    return id === 'new' || id === 'create-bot'
  }
  function prepareSheet() {
    nav.hidden = true
    if (
      !content.querySelector('.bot-form') &&
      !dock.querySelector('.draft-heading') &&
      !content.querySelector('.sheet-loading')
    ) {
      content.replaceChildren()
      const loading = add(content, 'div', '', 'sheet-loading')
      add(loading, 'span', t('Opening…', '正在打开…')).setAttribute('role', 'status')
      button(loading, t('Cancel', '取消'), () => history.back(), 'plain')
    }
  }
  function heading(title, centered) {
    if (centered || (history.state?.tabOwner && !isSheet(history.state.conversation))) header.dataset.centered = 'true'
    else delete header.dataset.centered
    const label = title ?? t('Chat', '对话')
    if (topic.textContent !== label) topic.textContent = label
    topic.hidden = false
  }
  function select(id, replace = false, botName, tabs) {
    const info = fleetTarget.load().info
    const previous = history.state?.conversation
    const state = { page: 6, child: true, conversation: id, scope: key(info, 'last') }
    if (tabs) {
      state.tabOwner = tabs.owner
      if (tabs.tool) state.pickTool = tabs.tool
    } else if (replace && history.state?.tabOwner) state.tabOwner = history.state.tabOwner
    // A new draft pushes an entry so Cancel can return to the Bot. Reuse
    // that return path after delivery instead of stacking two copies of home.
    if (tabs?.fromHome || (replace && state.tabOwner && history.state?.fromHome)) state.fromHome = true
    if (replace) history.replaceState(fleetTarget.state(state), '')
    else {
      if (tab !== 6) history.replaceState(fleetTarget.state({ page: tab }), '')
      history.pushState(fleetTarget.state(state), '')
    }
    localStorage.setItem(state.scope, id)
    // A receipt stays in the same thread, including a Bot's first send.
    // Keep the visible conversation in place until history is ready.
    if (replace && !tabs && tab === 6 && (previous === id || previous?.startsWith('bot-'))) return connect(true)
    // Keep only the current index behind a new sheet. Never carry a thread
    // or its controls into a new conversation or a restored session.
    const title = tab !== 6 && content.querySelector('.phone-title')
    const list = content.querySelector('.conversation-list')
    const offset = main.scrollTop
    go(6, '', botName)
    if (title && list && isSheet(id)) {
      const scrim = add(content, 'div', '', 'sheet-context')
      scrim.setAttribute('aria-hidden', 'true')
      const index = add(scrim, 'div', '')
      index.inert = true
      index.append(title, list)
      scrim.scrollTop = offset
      scrim.onclick = () => history.back()
    }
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
  const t = fleetLabel
  const labels = {
    uncertain: t('Delivery unconfirmed', '投递未确认'),
    mismatch: t('Session changed', '会话已变更'),
    paused: t('Paused', '已暂停'),
    running: t('Replying…', '正在回复…'),
    queued: t('Queued', '排队中'),
  }
  function welcome(parent, title, hint, botId) {
    const empty = add(parent, 'div', '', 'chat-welcome')
    if (botId) fleetIndex.face(empty, botId)
    else icon(add(empty, 'span', '', 'spark'), 'agent')
    add(empty, 'strong', title)
    add(empty, 'p', hint)
  }
  async function open(controller, saved) {
    const { signal } = controller
    const active = () => controller === lifecycle.current && !signal.aborted
    const id = history.state?.conversation
    const scope = key(saved.info, 'last')
    if (!id || history.state.scope !== scope) return go(0)
    const sheet = isSheet(id)
    nav.hidden = true
    if (!sheet) {
      back.hidden = false
      project.textContent = saved.info.workspaceName
    }
    const path = prefix + '/' + id
    const botHome = id.startsWith('bot-')
    const fresh = sheet || botHome
    const cursor = key(saved.info, 'position', id)
    const cacheKey = key(saved.info, 'preview', [id, saved.info.revision])
    const cached = recent.get(cacheKey)
    let bot, agent, attempt, unread, timeline, state
    let archived = false
    let items = [],
      more = true
    if (!fresh && cached && cached.until > Date.now() && content.querySelector('.opening-chat')) {
      ;({ bot, agent, items, more } = cached)
      content.replaceChildren()
      timeline = add(content, 'div', '', 'timeline')
      timeline.inert = true
      timeline.setAttribute('aria-busy', 'true')
      heading(bot?.name ?? cached.title, !!bot)
      if (cached.footer) timeline.style.paddingBottom = cached.footer + 'px'
      draw(true)
      const top = localStorage.getItem(cursor)
      main.scrollTop = top === null ? main.scrollHeight : Number(top)
    }
    const read = botHome ? prefix + '/inbox' : !sheet ? path + '/history' : undefined
    const [info, initial] = await Promise.all([
      fleetResource('/descriptor', undefined, signal),
      read && fleetResource(read, undefined, signal),
    ])
    if (!active()) return
    if (!fleetTarget.matches(saved.info, info)) return pair()
    localStorage.setItem(scope, id)
    const allow = info.allow
    const draftKey = key(info, 'draft', id)
    const pending = fresh && JSON.parse(localStorage.getItem(draftKey) || '{}').requestId
    if (botHome) {
      fleetIndex.rememberInbox(info, initial)
      bot = initial.bots.find((b) => 'bot-' + b.id === id)
      if (!bot) return go(0)
      if (bot.home && !pending) return select(bot.home, true, bot.name)
    }
    items = []
    search.hidden = form.hidden = true
    back.hidden = false
    project.textContent = info.workspaceName
    hideDock()
    const backdrop = sheet && content.querySelector('.sheet-context')
    fleetBotMenu.suspend()
    extras.close()
    if (backdrop) content.replaceChildren(backdrop)
    else content.replaceChildren()
    failures = 0
    status('Live')
    topic.hidden = false
    const editor = { info, id, draftKey, active, select }
    function details() {
      fleetComposer.sheetTitle(t('Chat details', '对话详情'))
      add(extras, 'strong', bot?.name ?? topic.textContent)
      if (bot) add(extras, 'p', bot.role)
      const technical = document.createElement('details')
      add(technical, 'summary', t('Technical details', '技术信息'))
      if (agent) {
        const mode = fleetComposer.modeLabels[agent.execution]
        add(bot ? technical : extras, 'p', [fleetComposer.modelName(agent), mode].filter(Boolean).join(' · '))
      }
      extras.append(technical)
      const actions = document.createElement('div')
      actions.className = 'actions chat-detail-actions'
      if (!fresh) {
        add(technical, 'p', 'Conversation ' + id)
        if (attempt) add(technical, 'p', 'Attempt ' + attempt)
        const seen = items.findLast(
          (item) => ['agent', 'report', 'result'].includes(item.from) || (item.from === 'leader' && item.question),
        )
        if (unread && seen && allow.includes('chat'))
          button(actions, t('Mark read', '标为已读'), () => {
            extras.close()
            command('read', { item: seen.id })
          })
      }
      if (!bot && allow.includes('create')) {
        add(
          extras,
          'p',
          t(
            'Start a new chat to change the model or execution mode. This conversation stays here.',
            '更换模型或模式需新建对话，原对话会保留。',
          ),
        )
        button(actions, t('New chat', '新建对话'), () => select('new'), 'primary')
      }
      if (actions.children.length) extras.append(actions)
      extras.showModal()
    }
    function menu() {
      roster.replaceChildren()
      roster.hidden = false
      roster.dataset.details = 'true'
      if (bot || history.state?.tabOwner) {
        fleetBotMenu.attach({ info, id, bot, agent, details, select, signal, archived, idle: () => state === 'idle' })
      } else {
        fleetBotMenu.reset()
        roster.setAttribute('aria-label', t('Chat details', '对话详情'))
        roster.onclick = details
        icon(roster, 'more')
      }
    }
    if (fresh) {
      // Pending receipts and Bot homes resolve their original route without a model lookup.
      heading(bot?.name ?? (id === 'create-bot' ? 'Bots' : t('New chat', '新建对话')), !!bot)
      if (bot) {
        agent = bot.agent
        menu()
        welcome(content, bot.name, bot.role, bot.id)
        fleetComposer.open({ ...editor, bot, agent, details })
        return
      }
      if (pending) {
        fleetComposer.open(editor)
        return
      }
      if (!allow.includes('create')) {
        content.replaceChildren()
        welcome(
          content,
          t('No available agent', '暂无可用 Agent'),
          t('Check agent setup on your Mac.', '请检查 Mac 上的 Agent 设置。'),
        )
        return
      }
      if (id === 'create-bot') {
        fleetComposer.createBot(info, active, select)
      } else fleetComposer.open(editor)
      return
    }
    timeline = add(content, 'div', '', 'timeline')
    const live = add(content, 'div', '', 'chat-live')
    const controls = add(content, 'div', '', 'chat-controls')
    let last, instance, stale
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
      const next = JSON.stringify([
        stream?.turnId,
        stream?.streaming,
        stream?.permission,
        stream?.needsApproval,
        last,
        state,
      ])
      if (bot && next === offered) return
      live.replaceChildren()
      const author = bot?.name ?? toolName(agent?.tool) ?? 'Agent'
      if (stream?.streaming) {
        const { block } = messageRow(author, undefined, false, agent?.tool, live, bot?.id)
        const progress = (!bot && (stream.tools?.at(-1) || stream.progress)) || labels.running
        add(block, 'small', progress, 'progress')
        if (!bot && stream.text) globalThis.renderMarkdown(add(block, 'div', '', 'markdown'), stream.text)
      } else if (['uncertain', 'mismatch', 'paused'].includes(state)) {
        const notice = add(live, 'aside', '', 'delivery-warning')
        add(notice, 'strong', labels[state])
        add(
          notice,
          'p',
          state === 'uncertain'
            ? t(
                'Fleet could not confirm a reply. Check this chat on your Mac before resending.',
                '未能确认回复。请先在 Mac 上检查这条消息，避免重复发送。',
              )
            : state === 'paused'
              ? 'Resume this chat on your Mac.'
              : 'Check the original session on your Mac.',
        )
        if (allow.includes('create')) button(notice, t('New chat', '新建对话'), () => select('new'))
      } else if (labels[state]) add(live, 'p', labels[state], 'reply-status')
      attempt = stream?.turnId
      const prompt = stream?.permission
      if (next !== offered) {
        offered = next
        controls.replaceChildren()
        if (stream?.needsApproval) add(controls, 'p', t('Approval needed on Host', '等待电脑端批准'))
        if (attempt && prompt && allow.includes('approval')) {
          add(controls, 'p', prompt.title)
          const actions = add(controls, 'div', '', 'actions')
          for (const choice of prompt.once ?? [])
            button(actions, prompt.labels[choice], () =>
              command('permissions', { attempt, request: prompt.id, choice }),
            )
        }
        if (attempt && stream.streaming && allow.includes('stop'))
          button(controls, t('Stop reply', '停止回复'), () => command('stop', { attempt }), 'stop')
      }
      if (pinned) main.scrollTop = main.scrollHeight
    }
    function draw(preview = false) {
      timeline.replaceChildren()
      if (!preview && more && items.length)
        button(timeline, t('Earlier messages', '更早的消息'), async () => {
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
        const label = mine
          ? t('You', '你')
          : item.from === 'agent'
            ? (bot?.name ?? toolName(agent?.tool) ?? 'Agent')
            : item.from
        const { block } = messageRow(
          label,
          item.createdAt,
          mine,
          agent?.tool,
          timeline,
          item.from === 'agent' ? bot?.id : undefined,
        )
        if (mine) {
          const role = bot && item === items[0] && !more ? 'You are ' + bot.name + '. ' + bot.role + '\n\n' : ''
          const body = role && item.body?.startsWith(role) ? item.body.slice(role.length) : item.body
          const markers = item.images?.map((index) => '[Image #' + index + ']').join(' ')
          if (body && body !== markers) add(block, 'p', body)
        } else globalThis.renderMarkdown(add(block, 'div', '', 'markdown'), item.body ?? '')
        if (item.phase === 'abandoned') add(block, 'small', 'Stopped', 'progress')
        else if (!mine && item.phase) add(block, 'small', item.phase, 'progress')
        if (preview) continue
        for (const marker of item.images ?? []) {
          const show = button(block, t('View image ', '查看图片 ') + marker, async () => {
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
          button(block, 'Open Run', () => {
            history.pushState(fleetTarget.state({ page: 0, run: item.run }), '')
            go(0, item.run)
          })
        }
      }
    }
    async function refresh(first = false) {
      const page = first ? initial : await fleetResource(path + '/history', undefined, signal)
      if (!active()) return
      const pinned = atBottom()
      const start = items.findIndex((item) => item.id === page.items[0]?.id)
      if (start < 0) more = page.items.length === 50
      items = [...items.slice(0, Math.max(start, 0)), ...page.items]
      last = items.at(-1)?.id
      bot = page.bot
      agent = page.agent
      state = page.state
      if (extras.open) {
        extras.querySelector('.bot-save')?.sync()
        extras.querySelector('.bot-restart')?.sync?.()
      }
      unread = page.unread
      fleetIndex.remember(info, id, page)
      heading(bot?.name ?? page.title, !!bot)
      if (first || archived !== !!page.archived) {
        archived = !!page.archived
        if (!first) {
          fleetIndex.forget()
          hideDock()
          content.querySelector('.archived-draft')?.remove()
          project.textContent = info.workspaceName
        }
        if (archived) {
          fleetComposer.archivedDraft(content, id, draftKey, signal)
          project.textContent = t('Chat history · Read only', '历史聊天 · 只读')
          if (bot) {
            dock.hidden = false
            button(
              dock,
              t('Back to main chat', '返回主聊天'),
              () => select(bot.home ?? 'bot-' + bot.id, true, undefined, { owner: bot.id }),
              'return-home',
            )
          }
        } else if (page.send) fleetComposer.open({ ...editor, agent, bot, details })
        menu()
      }
      remember(cacheKey, info, page, more)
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
    const res = await fleetTarget.current(path + '/events', { signal }).finally(() => clearTimeout(opening))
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
        if (record.startsWith('event: expired')) return expiredWorkspace(saved.info)
        if (record.startsWith('event: stale')) {
          stale = true
          status('Offline')
          continue
        }
        if (!record.startsWith('data: ')) continue
        const frame = JSON.parse(record.slice(6))
        const current = frame.snapshot
        if (
          stale ||
          archived !== !!current.archived ||
          last !== current.last ||
          (instance && instance !== frame.instance) ||
          (state && state !== current.state)
        ) {
          // History can be newer than the notification which triggered this read.
          await refresh()
          if (!active()) return
          if (stale) menu()
          stale = false
        } else {
          state = current.state
          paint(current.stream)
        }
        status('Live')
        instance = frame.instance
      }
    }
    throw Error('Disconnected')
  }
  return { select, heading, open, restore, leave, labels, welcome, key, isSheet, prepareSheet, forget }
})()
