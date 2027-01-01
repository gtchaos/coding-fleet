// Feed stays first. A phone can move three destinations into the bar, while
// the host still decides which destinations this pairing may open.
globalThis.fleetNavigation = (nav, labels, visit) => {
  const t = fleetLabel
  const panel = document.querySelector('#more-panel')
  const defaults = [8, 0, 1, 9, 10, 11, 3, 4]
  const symbols = {
    0: 'chat',
    1: 'bell',
    2: 'more',
    3: 'code',
    4: 'terminal',
    5: 'settings',
    7: 'feed',
    8: 'bots',
    9: 'usage',
    10: 'automation',
    11: 'tasks',
  }
  const slots = 3
  const buttons = new Map()
  let mobile = false
  let listed = []
  let current = 0
  let order = []
  const bar = (items) => [7, ...items.slice(0, slots), 2]
  function highlight(items = listed) {
    const visible = mobile ? bar(items) : [0, 1, 2]
    const active = panel.hidden && visible.includes(current) ? current : 2
    for (const [page, control] of buttons) {
      control.hidden = !visible.includes(page)
      control.setAttribute('aria-current', String(page === active))
    }
    const ordered = visible.map((page) => buttons.get(page))
    if (nav.children.length !== ordered.length || ordered.some((control, i) => nav.children[i] !== control))
      nav.replaceChildren(...ordered)
    buttons.get(2).setAttribute('aria-expanded', String(!panel.hidden))
  }
  function close() {
    if (panel.hidden) return
    panel.hidden = true
    panel.replaceChildren()
    header.inert = main.inert = quick.inert = false
    highlight()
    buttons.get(2).focus({ preventScroll: true })
  }
  function choose(page) {
    const wasOpen = !panel.hidden
    close()
    if (mobile && page === 2) {
      if (!wasOpen) open()
    } else if (!(wasOpen && current === page)) visit(page)
  }
  for (const [index, page] of [0, 1, 2, 7, 8, 9, 3, 4, 10, 11].entries()) {
    const control = nav.children[index] ?? add(nav, 'button', '')
    control.hidden = index >= 3
    control.textContent = labels[page]
    control.className = symbols[page] + '-tab'
    icon(control, symbols[page])
    control.onclick = () => choose(page)
    buttons.set(page, control)
  }
  function update(enabled, allow, canReview, tab) {
    mobile = enabled
    current = tab
    if (mobile) {
      const saved = fleetTarget.recall('tab-order')
      const known = Array.isArray(saved) ? saved.filter((page) => defaults.includes(page)) : []
      order = [...new Set([...known, ...defaults])]
      const available = { 8: allow.includes('create'), 3: canReview, 4: allow.includes('terminal') }
      const next = order.filter((page) => available[page] !== false)
      if (next.join() !== listed.join()) close()
      listed = next
    }
    highlight()
  }
  function save(next) {
    // Leave unavailable entries in place if access changes on this phone.
    let index = 0
    const updated = order.map((page) => (listed.includes(page) ? next[index++] : page))
    try {
      fleetTarget.remember('tab-order', updated)
      order = updated
      listed = next
    } catch {
      notify(t('Could not save tab order.', '无法保存菜单顺序。'))
    }
    open()
  }
  function moved(from, to) {
    const next = listed.slice()
    next.splice(to, 0, ...next.splice(from, 1))
    return next
  }
  function handle(row, page, rows) {
    const grip = button(row, '', undefined, 'grip')
    icon(grip, 'grip')
    grip.setAttribute('aria-label', t('Reorder ', '调整顺序 · ') + labels[page])
    const start = listed.indexOf(page)
    grip.onkeydown = (event) => {
      if (!['ArrowUp', 'ArrowDown'].includes(event.key)) return
      event.preventDefault()
      const to = start + (event.key === 'ArrowUp' ? -1 : 1)
      if (to < 0 || to >= listed.length) return
      save(moved(start, to))
      panel.querySelectorAll('.grip')[to]?.focus()
    }
    grip.onpointerdown = (event) => {
      if (!event.isPrimary || event.button !== 0) return
      event.preventDefault()
      const origin = event.clientY
      const positions = rows.map((item) => item.getBoundingClientRect().top)
      let to = start
      grip.setPointerCapture(event.pointerId)
      row.classList.add('moving')
      grip.onpointermove = (move) => {
        const delta = move.clientY - origin
        const y = positions[start] + delta
        to = positions.reduce((best, top, i) => (Math.abs(y - top) < Math.abs(y - positions[best]) ? i : best), start)
        const next = moved(start, to)
        rows.forEach((item, i) => {
          const shift = i === start ? delta : positions[next.indexOf(listed[i])] - positions[i]
          item.style.transform = 'translateY(' + shift + 'px)'
        })
        highlight(next)
      }
      grip.onlostpointercapture = () => {
        grip.onpointermove = grip.onlostpointercapture = grip.onpointerup = null
        rows.forEach((item) => {
          item.style.transform = ''
        })
        row.classList.remove('moving')
        highlight()
      }
      grip.onpointerup = () => {
        if (start !== to) save(moved(start, to))
      }
    }
  }
  function open() {
    panel.replaceChildren()
    panel.hidden = false
    header.inert = main.inert = quick.inert = true
    highlight()
    const shade = add(panel, 'div', '', 'more-shade')
    shade.onclick = (event) => {
      if (event.target === shade) close()
    }
    const card = add(shade, 'div', '', 'more-card')
    card.setAttribute('role', 'dialog')
    card.setAttribute('aria-label', labels[2])
    const title = add(card, 'div', '', 'more-title')
    const standard = defaults.filter((page) => listed.includes(page))
    if (standard.join() !== listed.join()) button(title, t('Reset', '重置'), () => save(standard), 'plain')
    add(title, 'strong', labels[2])
    const done = button(title, t('Done', '完成'), close, 'plain')
    const body = add(card, 'div', '', 'more-body')
    add(body, 'p', t('Drag to reorder. The first three appear in the tab bar.', '拖动以调整顺序，前 3 项显示在底栏。'))
    function entry(parent, page, label = labels[page]) {
      const row = add(parent, 'div', '', 'more-row')
      const link = button(row, label, () => choose(page), 'destination')
      icon(link, symbols[page])
      if (page === current) link.setAttribute('aria-current', 'true')
      return row
    }
    let group = add(body, 'div', '', 'more-group')
    const feed = entry(group, 7)
    add(feed, 'small', t('Always first', '始终在最前'))
    icon(add(feed, 'span', '', 'fixed-tab'), 'lock')
    const rows = []
    for (const [i, page] of listed.entries()) {
      if (i === slots) {
        add(body, 'p', t('In More', '在“更多”中'))
        group = add(body, 'div', '', 'more-group')
      }
      const row = entry(group, page)
      rows.push(row)
      handle(row, page, rows)
    }
    entry(add(card, 'div', '', 'more-group more-settings'), 5, t('Settings', '设置'))
    done.focus({ preventScroll: true })
  }
  document.addEventListener('keydown', (event) => {
    if (!panel.hidden && event.key === 'Escape') {
      event.preventDefault()
      close()
    }
  })
  return { close, update }
}
