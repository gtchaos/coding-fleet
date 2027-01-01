globalThis.fleetWorkspaces = (() => {
  const t = fleetLabel
  const create = t('New workspace', '新建工作区')
  function unavailable(primary) {
    navigation.close()
    extras.close()
    hideDock()
    form.hidden = true
    status('Unavailable')
    nav.hidden = quick.hidden = back.hidden = true
    content.replaceChildren()
    fleetChats.welcome(
      content,
      t('Workspace unavailable', '工作区不可用'),
      t('Check the folder on your computer.', '请检查电脑上的目录是否还在。'),
    )
    const control = button(
      content,
      t('Return to paired workspace', '返回原配对工作区'),
      async () => {
        control.disabled = true
        try {
          const response = await fleetTarget.current(
            '/descriptor',
            { headers: {}, signal: AbortSignal.timeout(12000) },
            true,
          )
          if (response.status === 401) return pair()
          const home = await response.json()
          if (home.workspace !== primary.workspace || home.id !== primary.id) throw Error()
          fleetTarget.switchTo(home)
        } catch {
          notify(t('Unable to reconnect.', '无法重新连接。'))
          control.disabled = false
        }
      },
      'index-cta',
    )
  }
  async function open(parent, info) {
    parent.className = 'workspace-picker'
    narrow.hidden = startChat.hidden = true
    lookup.placeholder = t('Search workspaces', '搜索工作区')
    lookup.setAttribute('aria-label', lookup.placeholder)
    let busy = false
    async function select(input, control, error) {
      if (busy) return
      busy = true
      control.disabled = true
      error.textContent = ''
      try {
        const next = await fleetResource('/workspaces', input)
        if (!control.isConnected || (input.name && !extras.open)) return
        if (input.pick && next.workspace !== control.dataset.workspace) throw Error()
        fleetTarget.switchTo(next)
      } catch (reason) {
        error.textContent =
          reason.message === '409'
            ? t('This folder already exists.', '目录已存在，请从列表选择。')
            : t('Check the folder and refresh the list.', '请检查目录后刷新列表。')
      } finally {
        busy = false
        control.disabled = false
      }
    }
    function prompt(directory) {
      fleetComposer.sheetTitle(create)
      const box = add(extras, 'div', '', 'workspace-create')
      const input = add(box, 'input', '')
      input.placeholder = t('Workspace name', '工作区名称')
      input.setAttribute('aria-label', input.placeholder)
      input.maxLength = 80
      input.autocomplete = 'off'
      input.autocapitalize = 'off'
      input.spellcheck = false
      add(box, 'small', t('Creates a folder in ', '将在电脑上新建文件夹 · ') + directory)
      const error = add(box, 'div', '', 'workspace-error')
      error.setAttribute('role', 'alert')
      const submit = button(
        box,
        t('Create and open', '创建并打开'),
        () => select({ name: input.value.trim() }, submit, error),
        'primary',
      )
      input.oninput = () => {
        const value = input.value.trim()
        const valid = /^[\p{L}\p{N}_-][\p{L}\p{M}\p{N}._ -]{0,79}$/u.test(value)
        error.textContent =
          value && !valid ? t('Enter a folder name without a path.', '请输入文件夹名称，不含路径。') : ''
        submit.disabled = !valid || busy
      }
      input.onkeydown = (event) => {
        if (event.key === 'Enter' && !event.isComposing && !submit.disabled) submit.click()
      }
      input.oninput()
      extras.showModal()
      input.focus()
    }
    const error = add(parent, 'div', '', 'workspace-error')
    error.setAttribute('role', 'alert')
    const list = add(parent, 'div', '')
    async function load() {
      list.replaceChildren()
      error.textContent = t('Loading…', '正在加载…')
      try {
        const { directory, items } = await fleetResource('/workspaces')
        if (!parent.isConnected) return
        error.textContent = ''
        const draw = () => {
          list.replaceChildren()
          const query = lookup.value.trim().toLowerCase()
          const shown = items.filter((row) => row.name.toLowerCase().includes(query))
          const added = shown.filter((row) => row.added)
          const available = shown.filter((row) => !row.added)
          const first = add(list, 'div', '', 'pref-group')
          const newWorkspace = add(first, 'button', create, 'pref-row renew')
          icon(newWorkspace, 'plus')
          newWorkspace.onclick = () => prompt(directory)
          function row(box, item) {
            const current = item.key === info.workspace
            const control = add(box, 'button', '', 'pref-row')
            icon(control, item.repository ? 'branch' : 'folder')
            const label = add(control, 'span', item.name)
            add(label, 'small', item.repository ? t('Git repository', 'Git 仓库') : t('Folder', '文件夹'))
            control.dataset.workspace = item.key
            if (current) control.setAttribute('aria-current', 'true')
            icon(add(control, 'span', '', current ? 'pref-check' : 'pref-end'), current ? 'review' : 'next')
            control.onclick = () => {
              if (current) return go(0)
              void select({ pick: item.pick ?? item.key }, control, error)
            }
          }
          for (const item of added) row(first, item)
          if (available.length) {
            add(list, 'h2', t('On this computer', '电脑上的目录') + ' · ' + directory, 'pref-section')
            const second = add(list, 'div', '', 'pref-group')
            for (const item of available) row(second, item)
          }
          if (!shown.length) add(list, 'p', t('No matches', '没有匹配的结果'), 'index-empty')
        }
        lookup.oninput = draw
        draw()
      } catch {
        if (!parent.isConnected) return
        error.textContent = t('Workspaces unavailable.', '暂时无法加载工作区。')
        button(list, t('Refresh', '刷新'), load)
      }
    }
    await load()
  }
  return { open, unavailable }
})()
