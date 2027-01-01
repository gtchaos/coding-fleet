// Display preferences belong to this browser's pairing, never to the host profile.
globalThis.fleetSettings = (() => {
  const t = fleetLabel
  const names = {
    settings: t('Settings', '设置'),
    hosts: t('Hosts', '主机'),
    appearance: t('Appearance', '外观'),
    bell: t('Notifications', '通知'),
    terminal: t('Terminal', '终端'),
    chat: t('Chat', '聊天'),
    browser: t('Browser', '浏览器'),
    info: t('About', '关于'),
    privacy: t('Privacy', '隐私'),
  }
  const themes = { system: t('System', '系统'), light: t('Light', '浅色'), dark: t('Dark', '深色') }
  const fonts = { system: t('System', '系统'), serif: t('Serif', '衬线'), mono: t('Mono', '等宽') }
  const leading = { compact: t('Compact', '紧凑'), normal: t('Default', '默认'), wide: t('Relaxed', '宽松') }
  const links = { ask: t('Always ask', '每次询问'), phone: t('Phone browser', '手机浏览器') }
  const defaults = {
    theme: 'system',
    font: 'system',
    spacing: 'normal',
    chat: 16,
    terminal: 13,
    keys: true,
    links: 'phone',
  }
  let prefs
  function apply() {
    prefs = { ...defaults, ...fleetTarget.recall('display') }
    const style = document.documentElement.style
    if (prefs.theme === 'system') style.removeProperty('--brand-filter')
    else style.setProperty('--brand-filter', prefs.theme === 'dark' ? 'invert(1)' : 'none')
    style.setProperty('color-scheme', ['dark', 'light'].includes(prefs.theme) ? prefs.theme : 'light dark')
    style.setProperty(
      '--chat-font',
      { mono: 'ui-monospace,monospace', serif: 'ui-serif,serif' }[prefs.font] ?? 'inherit',
    )
    style.setProperty('--chat-leading', { compact: '1.35', wide: '1.85' }[prefs.spacing] ?? '1.55')
    for (const key of ['chat', 'terminal']) {
      const size = Number(prefs[key])
      style.setProperty('--' + key + '-size', (size >= 11 && size <= 22 ? size : defaults[key]) + 'px')
    }
    document.documentElement.toggleAttribute('data-compact-keys', prefs.keys === false)
  }
  function save(key, value) {
    try {
      fleetTarget.remember('display', { ...prefs, [key]: value })
      apply()
    } catch {
      notify(t('Could not save settings.', '设置保存失败。'))
    }
  }
  function render(screen) {
    if (!Object.hasOwn(names, screen)) screen = 'settings'
    project.textContent = names[screen]
    add(content, 'h1', names[screen], 'settings-title')
    const root = add(content, 'div', '', 'workbench preferences')
    const visit = (key) => openTool(5, '', key)
    const group = () => add(root, 'div', '', 'pref-group')
    const caption = (label) => add(root, 'p', label, 'pref-note')
    const section = (label) => add(root, 'h2', label, 'pref-section')
    function row(box, label, action, symbol, detail) {
      const link = add(box, typeof action === 'string' ? 'a' : 'button', label, 'pref-row')
      if (symbol) icon(link, symbol)
      if (typeof action === 'string') {
        link.href = action
        link.rel = 'noopener noreferrer'
        link.target = '_blank'
      } else link.onclick = action
      if (detail) add(link, 'span', detail, 'pref-value')
      icon(add(link, 'span', '', 'pref-end'), typeof action === 'string' ? 'external' : 'next')
      return link
    }
    function option(box, key, detail) {
      return row(box, names[key], () => visit(key), key, detail)
    }
    function choices(box, key, values, segment = false) {
      const list = segment ? add(box, 'div', '', 'pref-segment') : box
      const buttons = new Map()
      function sync() {
        for (const [id, choice] of buttons) choice.setAttribute('aria-pressed', String(id === prefs[key]))
      }
      for (const [id, label] of Object.entries(values)) {
        const choice = add(list, 'button', label, segment ? '' : 'pref-row')
        if (!segment) icon(add(choice, 'span', '', 'pref-check'), 'review')
        buttons.set(id, choice)
        choice.onclick = () => {
          save(key, id)
          sync()
        }
      }
      sync()
    }
    function size(box, key, min, max) {
      const label = add(box, 'label', '', 'pref-size')
      const title = add(label, 'span', t('Text size', '文字大小'))
      const value = add(title, 'span', prefs[key] + ' px', 'pref-value')
      const range = add(label, 'input', '')
      range.type = 'range'
      range.min = min
      range.max = max
      range.value = prefs[key]
      range.oninput = () => {
        save(key, Number(range.value))
        value.textContent = prefs[key] + ' px'
        range.value = prefs[key]
      }
    }
    const computer = data.computerName || data.workspace
    const repo = 'https://github.com/gtchaos/coding-fleet'
    const diagnostic = (box) => row(box, t('Troubleshooting', '故障排查'), () => visit('host'), 'progress')
    switch (screen) {
      case 'settings': {
        row(group(), names.hosts, () => visit('hosts'), 'computer', computer)
        const general = group()
        option(general, 'appearance', themes[prefs.theme])
        if (!fleetTarget.load()?.info.primary) option(general, 'bell')
        const display = group()
        if (data.allow.includes('terminal')) option(display, 'terminal')
        option(display, 'chat')
        option(display, 'browser')
        const help = group()
        diagnostic(help)
        option(help, 'info')
        row(help, names.privacy, () => visit('privacy'), 'lock')
        row(help, t('Support', '支持'), repo + '/issues', 'browser')
        break
      }
      case 'hosts': {
        const host = row(group(), computer, () => visit('host'), 'computer')
        const state = add(host, 'small', statusLabel.textContent, 'host-connection')
        state.dataset.live = statusLabel.dataset.live
        const renew = add(group(), 'button', t('Update pairing', '更新配对'), 'pref-row renew')
        icon(renew, 'plus')
        renew.onclick = () => pair(true)
        break
      }
      case 'appearance':
        section(t('Theme', '主题'))
        choices(group(), 'theme', themes)
        caption(
          t('System follows your device’s light or dark appearance.', '选择「系统」时，跟随设备的浅色或深色设置。'),
        )
        break
      case 'bell': {
        const push = group()
        const help = group()
        void fleetInbox.pushControl(push, true).then(() => {
          if (!push.querySelector('button'))
            add(
              push,
              'p',
              t(
                'Push is unavailable. On iPhone, open Fleet from your Home Screen.',
                '当前无法启用推送。在 iPhone 上，请将 Fleet 添加到主屏幕后从那里打开。',
              ),
              'pref-note',
            )
          if (!push.querySelector('button') || !window.Notification) return
          const test = add(help, 'button', t('Send a local test', '发送本地测试通知'), 'pref-row')
          test.onclick = async () => {
            try {
              if (Notification.permission !== 'granted') throw Error()
              const worker = await navigator.serviceWorker.getRegistration()
              await worker.showNotification('Fleet', { body: t('Notifications are working.', '本地通知正常。') })
            } catch {
              notify(t('Enable notifications first.', '请先启用通知并允许浏览器发送通知。'))
            }
          }
          help.prepend(test)
        })
        diagnostic(help)
        break
      }
      case 'chat': {
        section(t('Text', '文字'))
        const box = group()
        size(box, 'chat', 14, 22)
        add(box, 'div', t('Font', '字体'), 'pref-field')
        choices(box, 'font', fonts, true)
        add(box, 'div', t('Line spacing', '行距'), 'pref-field')
        choices(box, 'spacing', leading, true)
        add(
          group(),
          'div',
          t('Fleet is ready.\nWhat shall we work on today?', 'Fleet 已就绪。\n今天想一起做点什么？'),
          'chat-sample',
        )
        break
      }
      case 'terminal': {
        const box = group()
        size(box, 'terminal', 11, 20)
        const toggle = add(box, 'button', t('Extra keys', '扩展按键'), 'pref-row')
        toggle.setAttribute('role', 'switch')
        toggle.setAttribute('aria-checked', String(prefs.keys))
        toggle.onclick = () => {
          save('keys', !prefs.keys)
          toggle.setAttribute('aria-checked', String(prefs.keys))
        }
        caption('Tab · ↑ · ↓ · Esc')
        add(group(), 'pre', '$ fleet --version\n' + data.serverVersion, 'terminal-sample')
        break
      }
      case 'browser':
        section(t('Open chat links', '打开聊天链接'))
        choices(group(), 'links', links)
        caption(t('Choose Always ask to open or copy a link.', '选择「每次询问」可在打开前复制链接。'))
        break
      case 'info': {
        const hero = add(root, 'div', '', 'about-fleet')
        add(hero, 'img', '').src = '/icon.svg'
        add(hero, 'strong', 'Coding Fleet')
        add(hero, 'span', 'v' + data.serverVersion)
        const about = group()
        row(about, 'gtchaos/coding-fleet', repo, 'code')
        row(about, t('Latest release', '查看最新版本'), repo + '/releases/latest', 'branch')
        break
      }
      case 'privacy':
        caption(
          t(
            'This browser stores your pairing, drafts and display settings. Chats are kept on the paired computer. Messages and attachments are shared with the selected agent.',
            '此浏览器保存配对信息、草稿和显示设置。对话保存在配对电脑上，消息和附件会交给所选 Agent 处理。',
          ),
        )
        row(group(), t('Device access', '设备权限'), () => visit('host'), 'lock')
        break
    }
  }
  document.addEventListener('click', (event) => {
    if (prefs.links !== 'ask' || event.defaultPrevented) return
    const link = event.target.closest?.('article a[href]')
    if (!link || !/^https?:/.test(link.href)) return
    event.preventDefault()
    const url = link.href
    fleetComposer.sheetTitle(t('Open link', '打开链接'))
    add(extras, 'p', url, 'pref-note')
    const box = add(extras, 'div', '', 'pref-group')
    const visit = add(box, 'a', links.phone, 'pref-row')
    visit.href = url
    visit.target = '_blank'
    visit.rel = 'noopener noreferrer'
    visit.onclick = () => extras.close()
    const copy = add(box, 'button', t('Copy link', '复制链接'), 'pref-row')
    copy.onclick = async () => {
      try {
        await navigator.clipboard.writeText(url)
        extras.close()
        notify(t('Copied', '已复制'))
      } catch {
        notify(t('Copy unavailable', '无法复制链接'))
      }
    }
    extras.showModal()
  })
  return { apply, render }
})()
