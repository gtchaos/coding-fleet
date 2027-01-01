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
    text: t('Text only', '纯文本'),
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
    if (mode === 'text') return t('Chat without tools or project files.', '仅聊天，关闭工具和项目上下文。')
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
  function sheetTitle(title) {
    extras.replaceChildren()
    const h = add(extras, 'h2', title, 'chat-sheet-title')
    h.id = 'extras-title'
    button(h, t('Close', '关闭'), () => extras.close(), 'plain')
  }
  function modelControl(parent, agents, initial, change, details, blocked = []) {
    let choices, tools, grouped, editable, selected, execution
    let loading = !agents
    const defaultMode = (choice) => choice?.modes?.find((mode) => mode !== 'auto')
    function populate(rows, unavailable) {
      blocked = unavailable
      choices = rows.flatMap((agent) => {
        const models = agent.requiredModel ? agent.models : [undefined, ...agent.models]
        return models.map((model) => ({ ...agent, model }))
      })
      tools = [...new Set(rows.map((a) => a.tool))]
      grouped = tools.length > 1 || blocked.length > 0
      editable = grouped || choices.length > 0
      selected = initial?.tool
        ? choices.find((c) => c.tool === initial.tool && c.provider === initial.provider && c.model === initial.model)
        : choices[0]
      if (!editable && !loading) selected = initial
      loading = false
      execution = initial?.execution ?? defaultMode(selected)
      if (editable && execution && !selected?.modes?.includes(execution)) execution = undefined
      draw()
    }
    const choose = t('Choose model', '选择模型')
    function agentName(tool) {
      return tool === 'agy' ? 'Antigravity (agy)' : toolName(tool)
    }
    function agentList() {
      sheetTitle(t('Choose agent', '选择 Agent'))
      const list = add(extras, 'div', '', 'recipient-list agent-choices')
      for (const tool of tools) {
        const row = button(list, '', () => modelList(tool), 'tool-row')
        avatar(row, tool)
        const label = add(row, 'div', '')
        add(label, 'strong', agentName(tool))
        if (choices.some((a) => a.tool === tool && a.modes?.length === 1 && a.modes[0] === 'text'))
          add(label, 'small', t('Text only · Tools off', '纯文本 · 工具已关闭'))
        if (selected?.tool === tool) row.setAttribute('aria-current', 'true')
        icon(add(row, 'span', '', 'chevron'), 'next')
      }
      for (const { tool, reason } of blocked) {
        const row = button(list, '', undefined, 'tool-row')
        row.disabled = true
        avatar(row, tool)
        const label = add(row, 'div', '')
        add(label, 'strong', agentName(tool))
        const hint =
          reason === 'adapter'
            ? t('No supported execution modes', '暂不支持手机执行模式')
            : reason === 'models'
              ? t('No models found', '未找到可用模型')
              : reason === 'unsupported'
                ? t('Update the CLI on your Mac', '请在 Mac 上更新 CLI')
                : t('Unavailable with this pairing', '当前配对权限不支持')
        add(label, 'small', hint)
      }
    }
    function modelList(tool) {
      sheetTitle(toolName(tool) + ' · ' + choose)
      if (grouped) button(extras, t('‹ All agents', '‹ 全部 Agent'), agentList, 'plain')
      const items = choices.filter((c) => c.tool === tool)
      function show(query) {
        list.replaceChildren()
        for (const choice of items) {
          if (!modelName(choice).toLowerCase().includes(query)) continue
          const row = button(
            list,
            '',
            () => {
              extras.close()
              if (selected !== choice) execution = defaultMode(choice)
              selected = choice
              draw()
              change()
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
          if (selected === choice) {
            row.setAttribute('aria-current', 'true')
            icon(add(row, 'span', '', 'chevron'), 'review')
          }
        }
        if (!list.children.length) add(list, 'p', t('No matches', '没有匹配的模型'))
      }
      if (items.length > 10) {
        const filter = add(extras, 'input', '', 'model-search')
        filter.type = 'search'
        filter.placeholder = t('Search models or providers', '搜索模型或提供商')
        filter.setAttribute('aria-label', filter.placeholder)
        filter.oninput = () => show(filter.value.trim().toLowerCase())
      }
      const list = add(extras, 'div', '', 'recipient-list agent-choices')
      show('')
    }
    const buttonEl = button(
      parent,
      '',
      () => {
        if (!editable) return details?.()
        if (grouped) agentList()
        else modelList(tools[0])
        extras.showModal()
      },
      'recipient',
    )
    function modeSheet() {
      if (!editable) return details?.()
      if (!selected) return
      sheetTitle(t('Execution mode', '执行模式'))
      const list = add(extras, 'div', '', 'recipient-list agent-choices')
      const modes = selected.modes
      for (const mode of [...modes, ...(selected.locked ?? [])]) {
        const allowed = modes.includes(mode)
        const row = button(
          list,
          '',
          () => {
            if (!allowed) return
            extras.close()
            execution = mode
            draw()
            change()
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
        t('The first message sets the mode for this conversation.', '发送首条消息后，模式固定。'),
        'mode-note',
      )
      extras.showModal()
    }
    const modeButton = button(parent, '', modeSheet, 'execution-mode')
    function draw() {
      modeButton.hidden = editable ? !selected?.modes?.length : !execution
      modeButton.replaceChildren()
      const mode = modeLabels[execution] ?? t('Mode', '选模式')
      modeButton.setAttribute('aria-label', t('Execution mode', '执行模式') + ' · ' + mode)
      modeButton.dataset.mode = execution ?? ''
      add(modeButton, 'span', execution === 'auto' ? 'YOLO' : mode)
      if (editable) icon(modeButton, 'next')
      buttonEl.replaceChildren()
      buttonEl.disabled = !editable && !details
      if (!editable && !selected) {
        buttonEl.textContent = t('No available agent', '暂无可用 Agent')
        return
      }
      const name = selected ? modelName(selected) : choose
      const label = editable ? choose : t('Chat details', '对话详情')
      buttonEl.setAttribute('aria-label', selected ? label + ' · ' + name : label)
      if (selected) brand(buttonEl, selected.tool)
      const compact = selected && (modelLabel(selected) || agentLabel(selected.tool))
      add(buttonEl, 'span', compact || choose)
      if (editable || details) icon(buttonEl, 'next')
    }
    if (loading) {
      add(buttonEl, 'span', t('Loading models…', '加载模型中…'))
      modeButton.hidden = buttonEl.disabled = true
    } else populate(agents, blocked)
    return {
      populate,
      get loading() {
        return loading
      },
      get editable() {
        return editable
      },
      button: buttonEl,
      modeButton,
      get ready() {
        return !!selected && (!editable || !selected.modes || !!execution)
      },
      get value() {
        return selected && { ...selected, execution }
      },
    }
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
    const title = add(box, 'div', '', 'sheet-title')
    add(title, 'strong', t('New Bot', '新建 Bot'))
    add(title, 'small', info.workspaceName)
    const actions = add(box, 'div', '', 'sheet-actions')
    button(
      actions,
      t('Cancel', '取消'),
      () => {
        storeForm(undefined)
        history.back()
      },
      'plain',
    )
    const shuffle = add(box, 'button', '', 'shuffle')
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
    const fields = add(box, 'div', '', 'bot-fields')
    const name = add(fields, 'input', '')
    name.placeholder = t('Name your Bot', '为你的 Bot 命名')
    name.setAttribute('aria-label', name.placeholder)
    name.maxLength = 40
    const role = add(fields, 'textarea', '')
    role.placeholder = t('Who are they and what should they do?', '它是谁，负责做什么')
    role.setAttribute('aria-label', role.placeholder)
    role.maxLength = 800
    name.value = draft.name ?? ''
    role.value = draft.role ?? ''
    const modelRow = add(fields, 'div', '', 'bot-model')
    add(modelRow, 'span', t('Model', '模型'))
    const pick = modelControl(modelRow, undefined, draft, update)
    const modeRow = add(fields, 'div', '', 'bot-model bot-mode')
    add(modeRow, 'span', t('Mode', '执行模式'))
    pick.modeButton.remove()
    modeRow.append(pick.modeButton)
    modeRow.hidden = pick.modeButton.hidden
    const templates = button(
      box,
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
      box,
      'p',
      t(
        'The role is shared in the first message and visible in chat history.',
        '角色说明会随首条消息发送，保留在对话中。',
      ),
    )
    const note = add(box, 'p', '', 'attention')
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
          select('bot-' + id, true)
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
      if (pick.value) {
        const { tool, provider, execution, model } = pick.value
        Object.assign(draft, { tool, provider, execution, model })
      }
      storeForm(draft)
      sync()
    }
    name.oninput = role.oninput = update
    sync()
    return (agents, blocked) => {
      pick.populate(agents, blocked)
      sync()
    }
  }
  function open({ info, draftKey, agents = [], blocked, agent, bot, active, details, select, id, loading }) {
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
    const wrapper = add(dock, 'div', '', 'composer chat-editor')
    const tray = fleetTeam.fileTray(wrapper, draft, draftKey, () => changed(true), { limits: info.uploads, active })
    const input = add(wrapper, 'textarea', '')
    input.setAttribute('aria-label', 'Message')
    input.placeholder = bot
      ? t('Message ', '发消息给 ') + bot.name
      : fresh
        ? t('Ask a question or describe a task', '提个问题，或描述任务')
        : t('Message', '发消息')
    input.rows = 1
    input.maxLength = 4000 - (fresh && bot ? ('You are ' + bot.name + '. ' + bot.role + '\n\n').length : 0)
    input.value = draft.body ?? ''
    const bar = add(wrapper, 'div', '', 'composer-bar')
    const plus = button(bar, '', () => tray.pick(true), 'add-options')
    icon(plus, 'plus')
    plus.setAttribute('aria-label', 'Add photos')
    const picker = modelControl(
      bar,
      loading ? undefined : agents,
      agent ?? { tool: draft.agent, provider: draft.provider, execution: draft.execution, model: draft.model },
      () => changed(false),
      details,
      blocked,
    )
    const submit = button(bar, '', send, 'primary')
    const note = add(wrapper, 'small', '', 'feedback')
    note.setAttribute('role', 'status')
    dock.hidden = false
    function sync() {
      const chosen = picker.value
      input.readOnly = !!draft.requestId
      picker.modeButton.disabled = picker.button.disabled =
        input.readOnly || picker.loading || (!chosen && !picker.editable)
      plus.hidden = !info.uploads || !chosen?.images
      plus.disabled = input.readOnly
      submit.replaceChildren()
      if (input.readOnly) {
        submit.textContent = t('Check delivery', '查询结果')
        submit.setAttribute('aria-label', 'Check delivery')
      } else sendIcon(submit)
      const missing = draft.hasFiles && (!localFiles.get(draft)?.length || plus.hidden)
      submit.disabled = !input.readOnly && (!picker.ready || missing || (!input.value.trim() && !draft.hasFiles))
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
      const { tool, provider, model, execution } = picker.value ?? {}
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
      if (fresh && tool) {
        draft.agent = tool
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
    async function send() {
      if (submit.disabled || !active()) return
      const check = !!draft.requestId
      let attachments
      if (!check) {
        if (!changed(false)) return
        const files = localFiles.get(draft) ?? []
        if (files.length) {
          input.readOnly = plus.disabled = picker.modeButton.disabled = picker.button.disabled = submit.disabled = true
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
    if (loading)
      return (agents, blocked) => {
        picker.populate(agents, blocked)
        sync()
      }
  }
  return { open, createBot, sheetTitle, modelName, modeLabels }
})()
