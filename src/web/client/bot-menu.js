// Tabs are shortcuts on this device. A regular conversation keeps its own
// agent, draft and history. Only host-provided Bot metadata identifies a home.
globalThis.fleetBotMenu = (() => {
  const t = fleetLabel
  const tabs = document.querySelector('#bot-tabs')
  const newTab = t('New tab', '新标签页')
  const mainChat = t('Main chat', '主聊天')
  const restart = t('Restart main chat', '重新开始主聊天')
  const settings = t('Bot settings', 'Bot 设置')
  // Only an interrupted editor can resume. Never persist role text or replay a save.
  let editing, interrupted
  function forget() {
    editing = interrupted = undefined
  }
  function suspend() {
    if (!extras.open) return
    if (
      extras.querySelector('.bot-settings') ||
      extras.querySelector('.bot-picker') ||
      extras.querySelector('.bot-conflict')
    )
      interrupted = editing
    editing = undefined
  }
  function reset() {
    tabs.hidden = true
    tabs.onclick = null
    delete header.dataset.tabs
  }
  function row(parent, label, action, symbol) {
    const el = add(parent, 'button', label, 'pref-row')
    if (symbol) icon(el, symbol)
    el.onclick = action
    return el
  }
  function group(parent, label) {
    if (label) add(parent, 'h3', label, 'pref-section')
    return add(parent, 'div', '', 'pref-group')
  }
  function panel(kind, label, back) {
    if (document.activeElement?.matches('textarea, input')) document.activeElement.blur()
    extras.replaceChildren()
    const body = add(extras, 'div', '', 'bot-panel ' + kind)
    const top = add(body, 'div', '', 'bot-panel-top')
    if (back) {
      const prev = row(top, '', back, 'arrow')
      prev.setAttribute('aria-label', t('Back', '返回'))
    }
    const title = add(top, 'h2', label)
    title.id = 'extras-title'
    title.tabIndex = -1
    const close = row(top, '', () => extras.close(), 'close')
    close.setAttribute('aria-label', t('Close', '关闭'))
    if (!extras.open) extras.showModal()
    extras.scrollTop = 0
    title.focus()
    return body
  }
  document.addEventListener('click', (event) => {
    if (event.target === extras && extras.querySelector('.bot-panel')) extras.close()
  })
  function preferences({ bot, agent, info, back, select, signal, idle, archived, id }, resume) {
    const editable = !archived && info.allow.includes('create') && !!bot.revision
    const draft = resume?.draft ?? { name: bot.name, role: bot.role, agent }
    const edit = { info, id, bot: bot.id, revision: bot.revision, home: bot.home, draft }
    editing = editable ? edit : undefined
    const cache = new Map()
    const dirty = () =>
      draft.name !== bot.name ||
      draft.role !== bot.role ||
      ['tool', 'provider', 'model', 'execution'].some((field) => draft.agent[field] !== agent[field])
    function editProfile(fields = draft) {
      const body = panel('bot-settings', t('Bot profile', 'Bot 资料'), show)
      function field(label, tag, value, limit) {
        const box = add(body, 'label', '', 'bot-field')
        add(box, 'span', label, 'pref-section')
        const input = add(box, tag, '')
        input.value = value
        input.maxLength = limit
        input.autocomplete = 'off'
        return input
      }
      const name = field(t('Name', '名称'), 'input', fields.name, 40)
      const role = field(t('Role', '角色设定'), 'textarea', fields.role, 800)
      const done = button(
        body,
        t('Done', '完成'),
        () => {
          draft.name = name.value.trim()
          draft.role = role.value.trim()
          show()
        },
        'primary bot-apply',
      )
      name.oninput = role.oninput = () => {
        edit.fields = { name: name.value, role: role.value }
        done.disabled = !name.value.trim() || !role.value.trim()
      }
      name.oninput()
    }
    function pick(modesOnly) {
      return fleetComposer.editAgent({
        agent: draft.agent,
        modesOnly,
        signal,
        cache,
        done(choice) {
          if (signal.aborted) return
          if (choice) draft.agent = choice
          show()
        },
      })
    }
    function show() {
      delete edit.fields
      const body = panel('bot-settings', archived ? t('Past settings', '历史设置') : settings, back)
      function setting(parent, action) {
        const item = add(parent, editable ? 'button' : 'div', '', 'pref-row')
        if (editable) item.onclick = () => action()
        return item
      }
      function end(item) {
        if (editable) icon(add(item, 'span', '', 'pref-end'), 'next')
      }
      const profile = setting(group(body), editProfile)
      fleetIndex.face(profile, bot.id)
      const name = add(profile, 'strong', draft.name)
      add(name, 'small', info.workspaceName)
      end(profile)
      const config = group(body, t('Agent', '智能体'))
      const route = setting(config, () => pick(false))
      brand(route, draft.agent.tool)
      const model = add(route, 'span', t('Agent and model', '智能体和模型'))
      add(model, 'small', fleetComposer.modelName(draft.agent))
      end(route)
      const mode = fleetComposer.modeLabels[draft.agent.execution]
      if (mode || editable) {
        const permission = setting(config, () => pick(true))
        add(permission, 'span', t('Permissions', '权限'))
        add(permission, 'span', mode ?? t('Select', '请选择'), 'pref-value')
        end(permission)
      }
      if (data?.computerName && !dirty()) {
        const host = row(config, t('Computer', '电脑'), () => openTool(5, '', 'host'))
        add(host, 'span', data.computerName, 'pref-value')
        icon(add(host, 'span', '', 'pref-end'), 'next')
      }
      const role = setting(group(body, t('Role', '角色设定')), editProfile)
      add(role, 'span', draft.role, 'bot-role')
      end(role)
      if (dirty()) return saveBar(body)
      const display = group(body, t('On this device', '此设备'))
      const chat = row(display, t('Chat display', '聊天显示'), () => openTool(5, '', 'chat'), 'chat')
      icon(add(chat, 'span', '', 'pref-end'), 'next')
    }
    function saveBar(body) {
      const bar = add(body, 'div', '', 'bot-save')
      const note = add(bar, 'p', '', 'pref-note')
      note.setAttribute('role', 'status')
      const label = bot.home ? t('Save and start a new chat', '保存并开始新聊天') : t('Save changes', '保存修改')
      const save = button(bar, label, commit, 'primary bot-apply')
      const readDraft = () => JSON.parse(localStorage.getItem(fleetChats.key(info, 'draft', id)) || '{}')
      function blocked() {
        if (bot.home && !idle()) return t('Wait until this chat is idle.', '请等当前聊天空闲后再保存。')
        const pending = readDraft()
        if (pending.body || pending.hasFiles || pending.requestId)
          return t('Send or clear the current draft first.', '请先发送或清空当前聊天草稿。')
        if (!draft.agent.execution) return t('Select a permission mode.', '请先选择权限模式。')
      }
      const message = bot.home
        ? t('This chat will stay in history with its original settings.', '当前对话将按原设置保留在历史聊天中。')
        : ''
      const auto =
        draft.agent.execution === 'auto'
          ? t('YOLO can edit files and run commands without asking.', 'YOLO 可直接修改文件、执行命令。')
          : ''
      bar.sync = () => {
        if (body.inert) return
        const warning = blocked()
        note.textContent = warning || [message, auto].filter(Boolean).join(' ')
        save.disabled = !!warning
      }
      bar.sync()
      async function commit() {
        if (signal.aborted || body.inert) return
        bar.sync()
        if (save.disabled) return
        const { tool, model, provider, execution } = draft.agent
        save.disabled = true
        save.textContent = t('Saving…', '正在保存…')
        body.inert = true
        try {
          const result = await fleetResource(
            '/conversations/bots/' + bot.id + '/edit',
            {
              revision: bot.revision,
              expectedHome: bot.home ?? null,
              name: draft.name,
              role: draft.role,
              agent: tool,
              model,
              provider,
              execution,
            },
            signal,
          )
          if (signal.aborted) return
          if (result?.id !== bot.id || !result.revision) throw Error('Unknown result')
          fleetIndex.forget()
          if (extras.open && extras.querySelector('.bot-settings') === body)
            select('bot-' + bot.id, true, draft.name, { owner: bot.id })
        } catch (error) {
          if (signal.aborted) return
          body.inert = false
          save.disabled = false
          save.textContent = label
          cache.clear()
          if (error.message === '400')
            note.textContent = t('Check the selected agent and model.', '请检查 Agent 和模型是否可用。')
          else if (error.message === '409')
            note.textContent = t(
              'Check the name or reopen the Bot to see the latest settings.',
              '请检查名称是否重复，或重新打开 Bot 查看最新设置。',
            )
          else
            note.textContent = t(
              'Could not confirm changes. Reopen the Bot or retry.',
              '未能确认保存结果，请重新打开 Bot 查看或重试。',
            )
        }
      }
    }
    if (resume?.fields) editProfile(resume.fields)
    else show()
  }
  function showConflict(saved) {
    editing = saved
    const body = panel('bot-conflict', t('Bot changed', 'Bot 已变更'))
    add(
      body,
      'p',
      t(
        'Review the latest settings before editing again. Your draft is below.',
        '请先核对最新设置。以下是之前的草稿。',
      ),
      'pref-note',
    )
    const fields = saved.fields ?? saved.draft
    const agent = saved.draft.agent
    add(body, 'p', fields.name)
    add(body, 'p', fields.role)
    add(body, 'p', [fleetComposer.modelName(agent), fleetComposer.modeLabels[agent.execution]].join(' · '), 'pref-note')
  }
  function attach(context) {
    const { info, id, bot, details, select, signal, archived, idle } = context
    const owner = bot?.id ?? history.state.tabOwner
    const canRestart = bot?.home === id && !archived && info.allow.includes('create')
    const key = 'bot-tabs.' + owner
    const stored = fleetTarget.recall(key)
    const ids = new Set(Array.isArray(stored) ? stored : [])
    function update() {
      const count = ids.size + 1
      tabs.replaceChildren()
      add(tabs, 'span', count > 99 ? '99+' : String(count))
      tabs.setAttribute('aria-label', t('Tabs', '标签页') + ' · ' + count)
    }
    function save() {
      fleetTarget.remember(key, [...ids])
      update()
    }
    if (!bot && !ids.has(id)) {
      ids.add(id)
      save()
    } else update()
    header.dataset.tabs = 'true'
    tabs.hidden = false
    tabs.onclick = drawer
    roster.setAttribute('aria-label', t('Tab menu', '标签页菜单'))
    roster.onclick = menu
    icon(roster, 'menu')
    let profile = archived ? undefined : bot
    function home() {
      if (bot && !archived) extras.close()
      else if (history.state.fromHome) history.back()
      else select(profile?.home ?? 'bot-' + owner, true, profile?.name, { owner })
    }
    function confirmRestart() {
      const body = panel('bot-restart', t('Start a new main chat?', '开始新的主聊天？'))
      add(
        body,
        'p',
        bot.name +
          t(
            ' keeps its role and model. This chat stays in history and won’t be included in the new chat.',
            ' 会保留角色和模型。当前对话将存入历史聊天，新聊天不会带入之前的消息。',
          ),
      )
      const note = add(body, 'p', '', 'restart-note')
      note.setAttribute('role', 'status')
      const actions = add(body, 'div', '', 'actions')
      const cancel = button(actions, t('Cancel', '取消'), () => extras.close(), 'plain')
      const submit = button(actions, t('New main chat', '新的主聊天'), submitRestart, 'primary')
      function ready() {
        if (!idle()) note.textContent = t('Wait for the chat to become idle.', '请等当前聊天空闲后再试。')
        else if (localStorage.getItem(fleetChats.key(info, 'draft', id)))
          note.textContent = t('Send or clear your draft first.', '请先发送或清空当前草稿。')
        else note.textContent = ''
        submit.disabled = !!note.textContent
        return !submit.disabled
      }
      body.sync = ready
      ready()
      async function submitRestart() {
        if (submit.disabled || signal.aborted || !ready()) return
        delete body.sync
        submit.disabled = cancel.disabled = true
        submit.textContent = t('Starting…', '正在创建…')
        try {
          const result = await fleetResource('/conversations/bots/' + owner + '/restart', { home: id }, signal)
          if (signal.aborted) return
          if (result?.previous !== id) throw Error('Unexpected Home')
          fleetIndex.forget()
          if (extras.open && extras.querySelector('.bot-restart') === body)
            select('bot-' + owner, true, bot.name, { owner })
        } catch (error) {
          if (signal.aborted) return
          cancel.disabled = false
          note.textContent =
            error.message === '409'
              ? t('Chat changed or busy. Reopen the Bot.', '聊天状态已变化或仍在忙，请重新打开 Bot。')
              : t('Restart unconfirmed. Reopen the Bot to check.', '未能确认结果，请重新打开 Bot 查看。')
          submit.textContent = t('Check status', '查看状态')
          submit.disabled = false
          submit.onclick = () => select('bot-' + owner, true, bot.name, { owner })
        }
      }
    }
    function settingsPanel(resume) {
      preferences({ ...context, back: menu }, resume)
    }
    if (interrupted) {
      const saved = interrupted
      forget()
      if (bot && saved.bot === bot.id && info.allow.includes('create') && fleetTarget.matches(saved.info, info)) {
        // Another tab can send the first message while this phone is offline.
        // Keep the draft readable across that redirect, without rebasing it.
        const unchanged = !archived && saved.id === id && saved.revision === bot.revision && saved.home === bot.home
        if (unchanged) settingsPanel(saved)
        else showConflict(saved)
      }
    }
    function menu() {
      const pop = panel('bot-pop', t('Tab menu', '标签页菜单'))
      if (bot) row(pop, settings, () => settingsPanel(), 'settings')
      row(pop, t('Chat details', '对话详情'), details, 'info')
      row(pop, newTab, () => create(menu), 'plus')
      if (canRestart) row(pop, restart, confirmRestart, 'refresh')
      if (!bot) {
        row(
          pop,
          t('Close tab', '关闭标签页'),
          () => {
            ids.delete(id)
            save()
            home()
          },
          'close',
        ).className += ' close-tab'
      }
      if (ids.size > (bot ? 0 : 1)) {
        row(
          pop,
          t('Close other tabs', '关闭其他标签页'),
          () => {
            ids.clear()
            if (!bot) ids.add(id)
            save()
            extras.close()
          },
          'close',
        ).className += ' close-tab'
      }
    }
    async function read(box, path, retry) {
      const pending = add(box, 'div', t('Loading…', '加载中…'), 'pref-note tab-loading')
      pending.setAttribute('role', 'status')
      const current = () => !signal.aborted && extras.open && extras.querySelector('.tab-loading') === pending
      try {
        const result = await fleetResource('/conversations/' + path, undefined, signal)
        if (!current()) return
        pending.remove()
        return result
      } catch {
        if (!current()) return
        pending.textContent = t('Can’t connect to computer', '无法连接电脑')
        row(box, t('Retry', '重试'), retry, 'refresh')
      }
    }
    function openChat(chat) {
      if (chat.conversation === id) return extras.close()
      select(chat.conversation, true, undefined, { owner })
    }
    function independent(inbox) {
      const homes = new Set(inbox.bots.map((profile) => profile.home))
      return inbox.chats.filter((chat) => !chat.archived && !homes.has(chat.conversation))
    }
    function chatRow(list, chat) {
      const item = row(list, chat.title, () => openChat(chat))
      brand(item, chat.agent?.tool)
      if (id === chat.conversation) item.setAttribute('aria-current', 'true')
    }
    async function drawer() {
      const body = panel('bot-drawer', bot?.name ?? t('Tabs', '标签页'))
      add(body, 'small', statusLabel.textContent, 'tab-status')
      const list = add(body, 'div', '', 'tab-list')
      const main = row(list, '', home)
      fleetIndex.face(main, owner)
      add(main, 'span', mainChat)
      if (bot && !archived) main.setAttribute('aria-current', 'true')
      row(body, newTab, () => create(drawer), 'plus').className += ' new-tab'
      if (!ids.size && !bot?.previous?.length) return
      const inbox = await read(list, 'inbox', drawer)
      if (!inbox) return
      profile = inbox.bots.find((item) => item.id === owner)
      if (profile) body.querySelector('h2').textContent = profile.name
      const chats = independent(inbox).filter((item) => ids.has(item.conversation))
      if (chats.length) add(list, 'h3', t('Independent chats', '独立对话'), 'pref-section')
      for (const chat of chats) chatRow(list, chat)
      if (!profile?.previous?.length) return
      const previous = new Map(inbox.chats.filter((item) => item.archived).map((item) => [item.conversation, item]))
      add(list, 'h3', t('Chat history', '历史聊天'), 'pref-section')
      for (const key of profile.previous) {
        const chat = previous.get(key)
        if (!chat) continue
        const entry = row(list, '', () => openChat(chat), 'history')
        const label = add(entry, 'span', '', 'past-chat')
        add(label, 'span', chat.preview || chat.title)
        add(label, 'small', new Date(chat.updatedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }))
        if (key === id) entry.setAttribute('aria-current', 'true')
      }
    }
    async function existing(back) {
      const body = panel('bot-new', t('Add existing chat', '添加已有对话'), back)
      const list = group(body)
      const inbox = await read(list, 'inbox', () => existing(back))
      if (!inbox) return
      const chats = independent(inbox).filter((item) => !ids.has(item.conversation))
      if (!chats.length) add(list, 'div', t('No other chats', '暂无其他对话'), 'pref-note')
      for (const chat of chats) chatRow(list, chat)
    }
    async function create(back) {
      const body = panel('bot-new', newTab, back)
      if (canRestart) {
        const entry = row(group(body), '', confirmRestart)
        fleetIndex.face(entry, owner)
        add(entry, 'span', mainChat)
        add(entry, 'span', t('Restart', '重新开始'), 'pref-value')
      }
      const draft = localStorage.getItem(fleetChats.key(info, 'draft', 'new'))
      const list = info.allow.includes('create') && group(body, t('Independent chats', '独立对话'))
      const more = group(body, t('More', '更多'))
      row(more, t('Add existing chat', '添加已有对话'), () => existing(() => create(back)), 'chat')
      if (info.features?.includes('terminals') && info.allow.includes('terminal'))
        row(more, t('Workspace terminal', '工作区终端'), () => openTool(4), 'terminal')
      if (!list) return
      const start = (tool) => select('new', false, undefined, { owner, tool, fromHome: !!bot && !archived })
      if (draft) {
        row(list, t('Continue draft', '继续普通对话草稿'), () => start(), 'file')
        return
      }
      const result = await read(list, 'tools', () => create(back))
      if (!result) return
      for (const { tool, installed } of result) {
        const item = row(list, toolName(tool), () => start(tool))
        brand(item, tool)
        if (!installed) {
          item.disabled = true
          add(item, 'small', t('Not installed', '未安装'), 'pref-value')
        }
      }
    }
  }
  return { reset, attach, suspend, forget }
})()
