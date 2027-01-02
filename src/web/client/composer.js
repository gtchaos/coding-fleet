// Only the first send chooses a route. Keep photos in memory and persist
// enough information to stop a restored draft silently losing attachments.
globalThis.fleetComposer = (() => {
  const photos = new Map()
  const t = fleetLabel
  function agentLabel(tool) {
    return tool === 'claude' ? 'Claude' : tool === 'agy' ? 'agy' : toolName(tool)
  }
  function modelLabel({ tool, model }) {
    return model && tool === 'claude' ? model[0].toUpperCase() + model.slice(1) : model
  }
  function modelName({ tool, provider, model }) {
    const name = agentLabel(tool)
    const label = modelLabel({ tool, model })
    return [name, label || t('Default', '默认'), provider].filter(Boolean).join(' · ')
  }
  const modeLabels = {
    read: t('Read only', '只读'),
    ask: t('Ask', '询问'),
    edit: t('Auto-edit', '自动编辑'),
    auto: t('Auto (YOLO)', '自动（YOLO）'),
    text: t('No tools', '无工具'),
    plan: t('Plan', '计划'),
  }
  function explanation(mode, tool) {
    if (mode === 'read')
      return t(
        'Read and search files accessible to Pi, including outside the project.',
        '可查看和搜索文件，包括项目外的文件。',
      )
    if (mode === 'edit' && tool === 'pi')
      return t('Read and write files, including outside the project. No Bash.', '可读写项目内外的文件，不开放 Bash。')
    if (mode === 'text')
      return t(
        'No tools or project context. Image support depends on the model.',
        '关闭工具和项目上下文。能否发图片取决于模型。',
      )
    if (mode === 'plan') return t('Use Antigravity planning mode.', '使用 Antigravity 计划模式。')
    if (mode === 'auto')
      return t('May edit files and run commands without asking.', '可直接修改文件、执行命令，无需逐次确认。')
    if (mode === 'edit')
      return tool === 'codex'
        ? t('Write files and run commands inside the workspace sandbox.', '允许在工作区沙箱内修改文件和运行命令。')
        : t('Accept edits. Other requests follow the agent’s approval rules.', '自动允许编辑，其他操作按需询问。')
    return tool === 'codex'
      ? t('Start read-only. Codex can request more access.', '从只读沙箱开始，Codex 可申请更多权限。')
      : t('Review requests raised by the agent.', '按 Agent 的规则请求批准。')
  }
  function sheetTitle(title, back, dismiss = () => extras.close()) {
    // Keep the keyboard closed when dismissing a picker opened from a field.
    if (document.activeElement?.matches('input, textarea')) document.activeElement.blur()
    extras.replaceChildren()
    extras.scrollTop = 0
    const h = add(extras, 'h2', '', 'chat-sheet-title')
    if (back) {
      const previous = button(h, '', back, 'plain sheet-back')
      previous.setAttribute('aria-label', t('All agents', '全部 Agent'))
      icon(previous, 'arrow')
    }
    add(h, 'span', title)
    h.id = 'extras-title'
    h.tabIndex = -1
    h.autofocus = true
    const close = button(h, '', dismiss, 'plain sheet-close')
    close.setAttribute('aria-label', t('Close', '关闭'))
    icon(close, 'close')
  }
  // Reuse Pi's capabilities when a first message opens the saved thread.
  // The host checks the native catalog again before accepting photos.
  let piModels
  function catalog(path) {
    const generation = fleetTarget.generation
    if (path !== 'options/pi') return fleetResource('/conversations/' + path)
    if (piModels?.generation === generation && piModels.expires > Date.now()) return piModels.request
    const request = fleetResource('/conversations/options/pi')
    piModels = { generation, request, expires: Date.now() + 60000 }
    const clear = () => {
      if (piModels?.request === request) piModels = undefined
    }
    request.then((result) => {
      if (!result.agents?.length) clear()
    }, clear)
    return request
  }
  function modelControl({ parent, initial, change, active, details, returnToSettings, cache = new Map() }) {
    function chosen() {
      if (returnToSettings) return returnToSettings({ ...selected, execution })
      extras.close()
      draw()
      change()
    }
    const cancel = returnToSettings && (() => returnToSettings())
    function title(label, back) {
      sheetTitle(label, back, cancel)
      if (returnToSettings) extras.querySelector('.chat-sheet-title').className += ' bot-picker'
    }
    const editable = !details
    let selected = initial?.tool ? initial : undefined
    let execution = selected?.execution
    const choose = t('Choose model', '选择模型')
    const matches = (choice) =>
      selected?.tool === choice.tool && selected.provider === choice.provider && selected.model === choice.model

    // Keep requests local to this editor. A late response may fill its
    // cache, but cannot replace a different sheet or select a model.
    async function load(path, retry) {
      const pending = add(extras, 'p', t('Loading…', '加载中…'), 'catalog-progress')
      pending.setAttribute('role', 'status')
      const current = () => active() && extras.open && extras.querySelector('.catalog-progress') === pending
      try {
        let entry = cache.get(path)
        if (!entry || entry.expires <= Date.now()) {
          entry = { request: catalog(path), expires: Date.now() + 60000 }
          cache.set(path, entry)
        }
        const result = await entry.request
        if (result.agents?.length === 0) cache.delete(path)
        if (!current()) return
        pending.remove()
        return result
      } catch {
        cache.delete(path)
        if (!current()) return
        pending.textContent = t('Could not reach the host.', '暂时无法连接电脑。')
        button(extras, t('Retry', '重试'), retry, 'plain')
      }
    }
    function clearChoice() {
      selected = execution = undefined
      if (parent) {
        draw()
        change()
      }
    }
    async function agentList() {
      title(t('Choose agent', '选择 Agent'))
      if (!extras.open) extras.showModal()
      const tools = await load('tools', agentList)
      if (!tools) return
      if (selected && !tools.some((item) => item.tool === selected.tool && item.installed)) {
        clearChoice()
        add(extras, 'p', t('Select another agent.', '原 Agent 已不可用，请重新选择。'), 'mode-note')
      }
      const list = add(extras, 'div', '', 'recipient-list agent-choices')
      for (const { tool, installed } of tools) {
        const row = button(list, '', () => modelList(tool), 'tool-row')
        avatar(row, tool)
        const label = add(row, 'div', '')
        add(label, 'strong', tool === 'agy' ? 'Antigravity (agy)' : toolName(tool))
        if (!installed) {
          row.disabled = true
          add(label, 'small', t('Not installed on Mac', 'Mac 上未安装'))
          continue
        }
        if (selected?.tool === tool) row.setAttribute('aria-current', 'true')
        icon(add(row, 'span', '', 'chevron'), 'next')
      }
    }
    async function modelList(tool, modesOnly = false) {
      title(toolName(tool) + ' · ' + choose, agentList)
      if (!extras.open) extras.showModal()
      const retry = () => modelList(tool, modesOnly)
      const result = await load('options/' + tool, retry)
      if (!result) return
      const items = result.agents.flatMap((agent) => {
        const models = agent.requiredModel ? agent.models : [undefined, ...agent.models]
        return models.map((model) => ({ ...agent, model }))
      })
      const current = items.find(matches)
      if (selected?.tool === tool) {
        if (!current) {
          clearChoice()
          if (items.length) add(extras, 'p', t('Select another model.', '原模型已不可用，请重新选择。'), 'mode-note')
        } else if (execution && !current.modes.includes(execution)) {
          selected = current
          execution = undefined
          if (parent) {
            draw()
            change()
          }
          return modeSheet(current)
        }
      }
      if (!items.length) {
        const hints = {
          unsupported: t('Update the CLI on your Mac', '请在 Mac 上更新 CLI'),
          policy: t('Unavailable with this pairing', '当前配对权限不支持'),
        }
        const reason = result.blocked?.[0]?.reason
        add(extras, 'p', hints[reason] ?? t('No models found', '未找到可用模型'), 'catalog-progress')
        if (reason !== 'policy') button(extras, t('Retry', '重试'), retry, 'plain')
        return
      }
      if (modesOnly && current) return modeSheet(current)
      function show(query) {
        list.scrollTop = 0
        list.replaceChildren()
        for (const choice of items) {
          if (!modelName(choice).toLowerCase().includes(query)) continue
          const row = button(
            list,
            '',
            () => {
              const keepMode =
                (matches(choice) || (returnToSettings && selected?.tool === tool)) && choice.modes.includes(execution)
              if (!keepMode) execution = choice.modes.find((mode) => mode !== 'auto')
              selected = choice
              if (returnToSettings && !execution) return modeSheet(choice)
              chosen()
            },
            'tool-row',
          )
          avatar(row, choice.tool)
          if (choice.provider) {
            const label = add(row, 'div', '')
            add(label, 'strong', choice.model)
            add(
              label,
              'small',
              [choice.provider, choice.modes?.length === 1 && choice.modes[0] === 'text' && modeLabels.text]
                .filter(Boolean)
                .join(' · '),
            )
          } else add(row, 'strong', modelLabel(choice) || t('Default', '默认'))
          if (matches(choice)) {
            row.setAttribute('aria-current', 'true')
            icon(add(row, 'span', '', 'chevron'), 'review')
          }
        }
        if (!list.children.length) add(list, 'p', t('No matches', '没有匹配的模型'))
      }
      if (items.length > 10) {
        const box = add(extras, 'div', '', 'search-field')
        const filter = add(box, 'input', '', 'model-search')
        searchField(box, filter)
        filter.placeholder = t('Search models or providers', '搜索模型或提供商')
        filter.setAttribute('aria-label', filter.placeholder)
        filter.oninput = () => show(filter.value.trim().toLowerCase())
      }
      const list = add(extras, 'div', '', 'recipient-list agent-choices')
      show('')
    }
    function modeSheet(choice) {
      title(t('Execution mode', '执行模式'))
      if (!execution) add(extras, 'p', t('Select an available mode.', '请重新选择可用的执行模式。'), 'mode-note')
      const list = add(extras, 'div', '', 'recipient-list agent-choices')
      const modes = choice.modes
      for (const mode of [...modes, ...(choice.locked ?? [])]) {
        const allowed = modes.includes(mode)
        const row = button(
          list,
          '',
          () => {
            if (!allowed) return
            selected = choice
            execution = mode
            chosen()
          },
          'tool-row',
        )
        row.disabled = !allowed
        const label = add(row, 'div', '')
        add(label, 'strong', modeLabels[mode])
        add(
          label,
          'small',
          allowed
            ? explanation(mode, selected.tool)
            : t('Restricted by the paired policy.', '当前配对策略未开放此模式。'),
        )
        if (execution === mode) {
          row.setAttribute('aria-current', 'true')
          icon(add(row, 'span', '', 'chevron'), 'review')
        }
      }
      add(
        extras,
        'p',
        returnToSettings
          ? t('Changes take effect after saving.', '保存 Bot 设置后生效。')
          : t('The first message sets the mode for this conversation.', '发送首条消息后，模式固定。'),
        'mode-note',
      )
      if (!extras.open) extras.showModal()
    }
    function pickMode() {
      if (!selected) return
      return modelList(selected.tool, true)
    }
    if (returnToSettings) return { agentList, pickMode }
    const buttonEl = button(parent, '', details ?? agentList, 'recipient')
    const modeButton = button(parent, '', details ?? pickMode, 'execution-mode')
    function draw() {
      modeButton.hidden = editable ? !selected : !execution
      modeButton.replaceChildren()
      const mode = modeLabels[execution] ?? t('Mode', '选模式')
      modeButton.setAttribute('aria-label', t('Execution mode', '执行模式') + ' · ' + mode)
      modeButton.dataset.mode = execution ?? ''
      add(modeButton, 'span', execution === 'auto' ? 'YOLO' : mode)
      if (editable) icon(modeButton, 'next')
      buttonEl.replaceChildren()
      const name = selected ? modelName(selected) : choose
      const label = editable ? choose : t('Chat details', '对话详情')
      buttonEl.setAttribute('aria-label', selected ? label + ' · ' + name : label)
      if (selected) brand(buttonEl, selected.tool)
      const compact = selected && (modelLabel(selected) || agentLabel(selected.tool))
      add(buttonEl, 'span', compact || choose)
      icon(buttonEl, 'next')
    }
    draw()
    return {
      models: modelList,
      button: buttonEl,
      modeButton,
      updateImages(previous, images) {
        if (matches(previous)) selected = { ...selected, images }
      },
      get ready() {
        return !!selected && (!editable || !!execution)
      },
      get value() {
        return selected && { ...selected, execution }
      },
    }
  }
  function editAgent({ agent, modesOnly, signal, cache, done }) {
    const picker = modelControl({ initial: agent, active: () => !signal.aborted, returnToSettings: done, cache })
    return modesOnly ? picker.pickMode() : picker.agentList()
  }
  function createBot(info, active, select) {
    const box = add(content, 'div', '', 'bot-form')
    const current = () => JSON.stringify(fleetTarget.recall('bot-form'))
    let previous = current()
    const draft = JSON.parse(previous) ?? { id: crypto.randomUUID() }
    function storeForm(next) {
      if (previous !== current()) {
        notify(t('Bot draft changed in another tab.', '其他页面已修改 Bot 草稿。'))
        return false
      }
      fleetTarget.remember('bot-form', next)
      previous = current()
      return true
    }
    const actions = add(box, 'div', '', 'sheet-actions')
    const title = add(actions, 'div', '', 'sheet-title')
    add(title, 'strong', t('New Bot', '新建 Bot'))
    add(title, 'small', info.workspaceName)
    button(
      actions,
      t('Cancel', '取消'),
      () => {
        storeForm(undefined)
        history.back()
      },
      'plain',
    )
    const body = add(box, 'div', '', 'bot-body')
    const shuffle = add(body, 'button', '', 'shuffle')
    shuffle.setAttribute('aria-label', t('Change avatar', '更换头像'))
    function showFace() {
      shuffle.replaceChildren()
      fleetIndex.face(shuffle, draft.id)
      icon(add(shuffle, 'span', '', 'rotate-face'), 'refresh')
    }
    shuffle.onclick = () => {
      draft.id = crypto.randomUUID()
      update()
      showFace()
    }
    showFace()
    const fields = add(body, 'div', '', 'bot-fields')
    const name = add(fields, 'input', '')
    name.placeholder = t('Name your Bot', '为你的 Bot 命名')
    name.setAttribute('aria-label', name.placeholder)
    name.maxLength = 40
    name.autocomplete = 'off'
    name.enterKeyHint = 'next'
    const role = add(fields, 'textarea', '')
    role.placeholder = t('Who are they and what should they do?', '它是谁，负责做什么')
    role.setAttribute('aria-label', role.placeholder)
    role.maxLength = 800
    name.onkeydown = (event) => {
      if (event.key !== 'Enter' || event.isComposing) return
      event.preventDefault()
      role.focus()
    }
    name.value = draft.name ?? ''
    role.value = draft.role ?? ''
    const modelRow = add(fields, 'div', '', 'bot-model')
    add(modelRow, 'span', t('Model', '模型'))
    const pick = modelControl({ parent: modelRow, initial: draft, change: update, active })
    const modeRow = add(fields, 'div', '', 'bot-model bot-mode')
    add(modeRow, 'span', t('Mode', '执行模式'))
    pick.modeButton.remove()
    modeRow.append(pick.modeButton)
    modeRow.hidden = pick.modeButton.hidden
    const templates = button(
      body,
      t('Use a template', '使用模板'),
      () => {
        sheetTitle(t('Choose a role', '选择角色'))
        const list = add(extras, 'div', '', 'recipient-list')
        for (const [label, instruction] of [
          [
            t('Code reviewer', '代码审查'),
            t(
              'Review changes for regressions, cite the affected lines and suggest focused tests.',
              '审查代码变更，指出可能的回归、对应行号和建议补充的测试。',
            ),
          ],
          [
            t('Debugging partner', '问题排查'),
            t(
              'Help isolate bugs. Separate observations from hypotheses and propose a minimal reproduction.',
              '协助定位故障，区分已知事实和假设，给出最小复现步骤。',
            ),
          ],
          [
            t('Technical writer', '技术写作'),
            t(
              'Write concise documentation with working examples and clear prerequisites.',
              '编写简明的技术文档，列出前置条件和可运行的示例。',
            ),
          ],
        ]) {
          button(
            list,
            label,
            () => {
              extras.close()
              if (!name.value) name.value = label
              role.value = instruction
              update()
            },
            'tool-row',
          )
        }
        extras.showModal()
      },
      'bot-template',
    )
    icon(templates, 'file')
    icon(add(templates, 'span', '', 'chevron'), 'next')
    add(
      body,
      'p',
      t(
        'The role is shared in the first message and visible in chat history.',
        '角色说明会随首条消息发送，保留在对话中。',
      ),
    )
    const note = add(box, 'p', '', 'attention')
    note.setAttribute('role', 'status')
    const save = button(
      actions,
      t('Create', '创建'),
      async () => {
        if (!active() || save.disabled || !storeForm(draft)) return
        busy(true)
        note.textContent = t('Saving…', '保存中…')
        try {
          const { id } = await fleetResource('/conversations/bots', {
            id: draft.id,
            name: name.value.trim(),
            role: role.value.trim(),
            agent: pick.value.tool,
            provider: pick.value.provider,
            execution: pick.value.execution,
            model: pick.value.model,
          })
          if (!active()) return
          storeForm(undefined)
          select('bot-' + id, true, name.value.trim())
        } catch (error) {
          if (!active()) return
          note.textContent = ['400', '409'].includes(error.message)
            ? t('Check the name and selected model, then try again.', '请检查名称是否重复，以及所选模型是否可用。')
            : t('Could not confirm creation. Check Bots or retry.', '未能确认创建结果，请检查 Bots 列表或重试。')
          busy(false)
        }
      },
      'primary',
    )
    function busy(value) {
      for (const el of [name, role, pick.button, pick.modeButton, templates, shuffle, save]) el.disabled = value
    }
    function sync() {
      modeRow.hidden = pick.modeButton.hidden
      save.disabled = !name.value.trim() || !role.value.trim() || !pick.ready
    }
    function update() {
      draft.name = name.value
      draft.role = role.value
      const { tool, provider, execution, model } = pick.value ?? {}
      Object.assign(draft, { tool, provider, execution, model })
      storeForm(draft)
      sync()
    }
    name.oninput = role.oninput = update
    sync()
  }
  // Another paired device may have restarted this chat while this phone
  // was offline. Keep the local draft readable without enabling a new send.
  function archivedDraft(parent, id, draftKey, signal) {
    const saved = localStorage.getItem(draftKey)
    if (!saved) return
    const draft = JSON.parse(saved)
    const card = add(parent, 'section', '', 'archived-draft')
    const label = add(
      card,
      'strong',
      draft.requestId ? t('Delivery unconfirmed', '投递未确认') : t('Local draft', '本机草稿'),
    )
    if (draft.body) add(card, 'p', draft.body)
    if (draft.hasFiles) add(card, 'small', t('Reselect photos in a new chat.', '请在新聊天中重新选择图片。'))
    const actions = add(card, 'div', '', 'actions')
    if (draft.body)
      button(actions, t('Copy draft', '复制草稿'), async () => {
        try {
          await navigator.clipboard.writeText(draft.body)
          if (!signal.aborted) notify(t('Copied', '已复制'))
        } catch {
          if (!signal.aborted) notify(t('Select the text to copy it.', '请长按文字复制。'))
        }
      })
    if (!draft.requestId) return
    const check = button(actions, t('Check delivery', '查询结果'), async () => {
      if (signal.aborted || check.disabled) return
      check.disabled = true
      const receipt = await fleetResource('/conversations/receipts/' + draft.requestId, undefined, signal).catch(
        () => null,
      )
      if (signal.aborted) return
      if (receipt?.conversation !== id) {
        label.textContent = t('Still unconfirmed. Try again later.', '暂未确认，请稍后再查。')
        check.disabled = false
        return
      }
      if (localStorage.getItem(draftKey) === saved) {
        localStorage.removeItem(draftKey)
        photos.delete(draftKey)
      }
      card.replaceChildren()
      add(card, 'strong', t('Delivered to this chat', '已投递到此聊天'))
    })
  }
  function open({ info, draftKey, agent, bot, active, details, select, id }) {
    const fresh = id === 'new' || id.startsWith('bot-')
    let previous = localStorage.getItem(draftKey)
    const draft = JSON.parse(previous || '{}')
    const cached = photos.get(draftKey)
    if (cached?.value === previous && draft.hasFiles) localFiles.set(draft, cached.files)
    if (fresh && !bot) {
      const top = add(dock, 'div', '', 'draft-heading')
      icon(top, 'folder')
      add(top, 'strong', info.workspaceName)
      const close = button(top, t('Cancel', '取消'), () => history.back(), 'plain')
      close.setAttribute('aria-label', t('Back to chats', '返回对话'))
    }
    const wrapper = add(dock, 'div', '', bot ? 'composer chat-editor bot-editor' : 'composer chat-editor')
    const tray = fleetTeam.fileTray(wrapper, draft, draftKey, () => changed(true), { limits: info.uploads, active })
    const bar = document.createElement('div')
    bar.className = 'composer-bar'
    const input = add(bot ? bar : wrapper, 'textarea', '')
    input.setAttribute('aria-label', t('Message', '消息'))
    input.placeholder = bot
      ? t('Message ', '发消息给 ') + bot.name
      : fresh
        ? t('Ask a question or describe a task', '提个问题，或描述任务')
        : t('Message', '发消息')
    input.rows = 1
    input.maxLength = 4000 - (fresh && bot ? ('You are ' + bot.name + '. ' + bot.role + '\n\n').length : 0)
    input.value = draft.body ?? ''
    wrapper.append(bar)
    const plus = button(bar, '', () => tray.pick(true), 'add-options')
    icon(plus, 'plus')
    plus.setAttribute('aria-label', t('Add photos', '添加图片'))
    // A Bot already owns its route. Never fall back to a model from its draft.
    const picker = bot
      ? undefined
      : modelControl({
          parent: bar,
          initial: agent ?? {
            tool: draft.agent,
            provider: draft.provider,
            execution: draft.execution,
            model: draft.model,
            images: draft.images,
          },
          change: () => changed(false),
          active,
          details,
        })
    const route = () => (bot ? agent : picker.value)
    const submit = button(bar, '', send, 'primary')
    const note = add(wrapper, 'small', '', 'feedback')
    note.setAttribute('role', 'status')
    dock.hidden = false
    const conflict = bot
      ? t('Remove photos to send this message.', '请移除图片后再发送。')
      : t('Remove photos or choose a model that supports them.', '请移除图片或选择支持图片的模型。')
    function lock(locked) {
      input.readOnly = plus.disabled = locked
      if (picker) picker.modeButton.disabled = picker.button.disabled = locked
    }
    function sync() {
      const chosen = route()
      const ready = bot ? !!chosen?.tool : picker.ready
      lock(!!draft.requestId)
      plus.hidden = !info.uploads || chosen?.images === false
      submit.replaceChildren()
      if (input.readOnly) {
        submit.textContent = t('Check delivery', '查询结果')
        submit.setAttribute('aria-label', 'Check delivery')
      } else sendIcon(submit)
      if (note.textContent === conflict) note.textContent = ''
      if (!input.readOnly && draft.hasFiles && plus.hidden && !note.textContent) note.textContent = conflict
      const missing = draft.hasFiles && (!localFiles.get(draft)?.length || plus.hidden)
      submit.disabled = !input.readOnly && (!ready || missing || (!input.value.trim() && !draft.hasFiles))
      input.style.height = 'auto'
      input.style.height = input.scrollHeight + 'px'
    }
    function save() {
      try {
        if (localStorage.getItem(draftKey) !== previous) {
          note.textContent = 'Draft changed in another tab. Copy your text before reopening.'
          return false
        }
        const value = input.value || draft.requestId || draft.hasFiles || draft.agent ? JSON.stringify(draft) : null
        if (value === null) localStorage.removeItem(draftKey)
        else localStorage.setItem(draftKey, value)
        previous = value
        if (draft.hasFiles && localFiles.has(draft)) photos.set(draftKey, { value, files: localFiles.get(draft) })
        else photos.delete(draftKey)
        return true
      } catch {
        note.textContent = 'Cannot save draft on this phone.'
        return false
      }
    }
    function changed(files) {
      if (draft.requestId) return
      const chosen = route()
      const { tool, provider, model, execution } = chosen ?? {}
      if (
        files ||
        draft.body !== input.value ||
        (fresh &&
          (draft.agent !== tool ||
            draft.provider !== provider ||
            draft.execution !== execution ||
            draft.model !== model))
      )
        draft.deliveryId = crypto.randomUUID()
      draft.body = input.value
      if (fresh) {
        draft.agent = tool
        draft.images = chosen?.images
        draft.provider = provider
        draft.execution = execution
        draft.model = model
      }
      note.textContent = ''
      sync()
      return save()
    }
    input.oninput = () => changed(false)
    sync()
    // Pinned routes and restored drafts predate the current Pi catalog.
    // Let the user type immediately while checking just this model.
    const pinned = route()
    if (info.uploads && pinned?.tool === 'pi' && !draft.requestId) {
      void catalog('options/pi')
        .then(({ agents }) => {
          if (!active()) return
          const match = agents.find((row) => row.provider === pinned.provider && row.models.includes(pinned.model))
          if (bot) agent = { ...pinned, images: !!match?.images }
          else picker.updateImages(pinned, !!match?.images)
          if (!input.readOnly) sync()
        })
        .catch(() => {})
    }
    async function send() {
      if (submit.disabled || !active()) return
      const check = !!draft.requestId
      let attachments
      if (!check) {
        if (!changed(false)) return
        const files = localFiles.get(draft) ?? []
        if (files.length) {
          lock(true)
          submit.disabled = true
          note.textContent = 'Preparing photos…'
          const before = draft.deliveryId
          try {
            attachments = await fleetTeam.encodeFiles(files)
          } catch {
            sync()
            note.textContent = 'Could not read photos. Select them again.'
            return
          }
          if (!active() || draft.deliveryId !== before) return
        }
        draft.requestId = draft.deliveryId ?? crypto.randomUUID()
        delete draft.deliveryId
        if (!save()) {
          delete draft.requestId
          sync()
          return
        }
      }
      sync()
      tray.draw()
      submit.disabled = true
      if (!check) {
        sendIcon(submit)
        submit.setAttribute('aria-busy', 'true')
      }
      note.textContent = check ? t('Checking…', '查询中…') : ''
      const saved = previous
      const payload = {
        requestId: draft.requestId,
        body: draft.body?.trim() ? draft.body : attachments?.map((_, i) => '[Image #' + (i + 1) + ']').join(' '),
        attachments,
      }
      if (fresh)
        Object.assign(payload, {
          agent: draft.agent,
          provider: draft.provider,
          execution: draft.execution,
          model: draft.model,
          bot: bot?.id,
          botRevision: bot?.revision,
        })
      let receipt
      try {
        receipt = await fleetConnection.confirm(
          check
            ? undefined
            : () => fleetResource(fresh ? '/conversations' : '/conversations/' + id + '/messages', payload),
          () => fleetResource('/conversations/receipts/' + draft.requestId),
          active,
        )
      } catch (error) {
        if (!check && ['400', '403', '404', '409', '422'].includes(error.message)) {
          delete draft.requestId
          if (localStorage.getItem(draftKey) === saved) save()
          if (!active()) return
          note.textContent =
            error.message === '422'
              ? t(
                  'Not sent. Sign in to Claude Code for restricted chats on your Mac. Your draft is saved.',
                  '未发送。请在 Mac 上为受限聊天登录 Claude Code。草稿已保留。',
                )
              : t(
                  'Message declined. Check the model, photos and chat access.',
                  '消息未被接受，请检查模型、图片和对话权限。',
                )
          submit.setAttribute('aria-busy', 'false')
          sync()
          tray.draw()
          return
        }
      }
      if (!active()) return
      if (!receipt?.conversation || (!fresh && receipt.conversation !== id)) {
        note.textContent = t(
          'Delivery unknown. Check again before sending another message.',
          '投递未确认，请先查询结果，避免重复发送。',
        )
        submit.setAttribute('aria-busy', 'false')
        sync()
        return
      }
      if (localStorage.getItem(draftKey) === saved) {
        localStorage.removeItem(draftKey)
        photos.delete(draftKey)
      }
      select(receipt.conversation, true)
    }
    if (draft.requestId) void send()
    else if (id === 'new' && history.state?.pickTool) {
      const { pickTool, ...state } = history.state
      history.replaceState(state, '')
      if (!previous && /^[a-z]+$/.test(pickTool)) void picker.models(pickTool)
    }
  }
  return { open, archivedDraft, createBot, editAgent, sheetTitle, modelName, modeLabels }
})()
