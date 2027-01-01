// Only the first send chooses a route. Keep photos in memory and persist
// enough information to stop a restored draft silently losing attachments.
globalThis.fleetComposer = (() => {
  const photos = new Map()
  const t = fleetLabel
  function modelName({ tool, model }) {
    const name = tool === 'claude' ? 'Claude' : toolName(tool)
    const label = model && tool === 'claude' ? model[0].toUpperCase() + model.slice(1) : model
    return name + ' · ' + (label || t('Default', '默认'))
  }
  function sheetTitle(title) {
    extras.replaceChildren()
    const h = add(extras, 'h2', title)
    h.id = 'extras-title'
    button(h, t('Close', '完成'), () => extras.close(), 'plain')
  }
  function modelControl(parent, agents, initial, change, details) {
    const choices = agents.flatMap((agent) => [undefined, ...agent.models].map((model) => ({ ...agent, model })))
    let selected = initial?.tool
      ? choices.find((c) => c.tool === initial.tool && c.model === initial.model)
      : choices[0]
    if (!agents.length) selected = initial
    const buttonEl = button(
      parent,
      '',
      () => {
        if (!choices.length) return details?.()
        sheetTitle(t('Choose model', '选择模型'))
        const list = add(extras, 'div', '', 'recipient-list')
        for (const choice of choices) {
          const row = button(
            list,
            '',
            () => {
              extras.close()
              selected = choice
              draw()
              change(choice)
            },
            'tool-row',
          )
          avatar(row, choice.tool)
          add(row, 'strong', modelName(choice))
          if (selected === choice) icon(add(row, 'span', '', 'chevron'), 'review')
        }
        extras.showModal()
      },
      'recipient',
    )
    function draw() {
      buttonEl.replaceChildren()
      buttonEl.setAttribute('aria-label', choices.length ? 'Choose model' : 'Chat details')
      if (selected) brand(buttonEl, selected.tool)
      add(buttonEl, 'span', selected ? modelName(selected) : 'Choose model')
      if (choices.length || details) icon(buttonEl, 'next')
    }
    draw()
    return {
      button: buttonEl,
      get value() {
        return selected
      },
    }
  }
  function createBot(info, agents, active, select) {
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
    const pick = modelControl(modelRow, agents, draft, update)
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
      },
      'bot-template',
    )
    icon(templates, 'file')
    add(
      box,
      'p',
      t(
        'The role is shared in the first message and visible in chat history.',
        '角色说明将随首条消息发送，并在对话历史中可见。',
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
            model: pick.value.model,
          })
          if (!active()) return
          storeForm(undefined)
          select('bot-' + id, true)
        } catch (error) {
          if (!active()) return
          note.textContent =
            error.message === '409'
              ? t('Check the name and selected model, then try again.', '请检查名称是否重复，以及所选模型是否可用。')
              : t('Could not confirm creation. Check Bots or retry.', '未能确认创建结果，请检查 Bots 列表或重试。')
          busy(false)
        }
      },
      'primary',
    )
    function busy(value) {
      for (const el of [name, role, pick.button, templates, shuffle, save]) el.disabled = value
    }
    function sync() {
      save.disabled = !name.value.trim() || !role.value.trim() || !pick.value
    }
    function update() {
      Object.assign(draft, { name: name.value, role: role.value, tool: pick.value?.tool, model: pick.value?.model })
      storeForm(draft)
      sync()
    }
    name.oninput = role.oninput = update
    sync()
  }
  function open({ info, draftKey, agents = [], agent, bot, active, details, select, id }) {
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
      agents,
      agent ?? { tool: draft.agent, model: draft.model },
      () => changed(false),
      details,
    )
    const submit = button(bar, '', send, 'primary')
    const note = add(wrapper, 'small', '', 'feedback')
    note.setAttribute('role', 'status')
    dock.hidden = false
    function sync() {
      const chosen = picker.value
      input.readOnly = !!draft.requestId
      picker.button.disabled = input.readOnly
      plus.hidden = !info.uploads || !chosen?.images
      plus.disabled = input.readOnly
      submit.replaceChildren()
      if (input.readOnly) {
        submit.textContent = t('Check delivery', '查询结果')
        submit.setAttribute('aria-label', 'Check delivery')
      } else sendIcon(submit)
      const missing = draft.hasFiles && (!localFiles.get(draft)?.length || plus.hidden)
      submit.disabled = !input.readOnly && (!chosen || missing || (!input.value.trim() && !draft.hasFiles))
      input.style.height = 'auto'
      input.style.height = input.scrollHeight + 'px'
    }
    function save() {
      try {
        if (localStorage.getItem(draftKey) !== previous) {
          note.textContent = 'Draft changed in another tab. Copy your text before reopening.'
          return false
        }
        const value = input.value || draft.requestId || draft.hasFiles || draft.model ? JSON.stringify(draft) : null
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
      const { tool, model } = picker.value ?? {}
      if (files || draft.body !== input.value || (fresh && (draft.agent !== tool || draft.model !== model)))
        draft.deliveryId = crypto.randomUUID()
      draft.body = input.value
      if (fresh && tool) {
        draft.agent = tool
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
          input.readOnly = plus.disabled = picker.button.disabled = submit.disabled = true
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
      if (fresh) Object.assign(payload, { agent: draft.agent, model: draft.model, bot: bot?.id })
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
  }
  return { open, createBot, sheetTitle, modelName }
})()
