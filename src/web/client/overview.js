// Load workspace details only when the corresponding destination is visible.
globalThis.fleetOverview = (heading, page) => {
  const t = fleetLabel
  const symbol = { 9: 'usage', 10: 'automation', 11: 'tasks' }[page]
  const host = add(content, 'button', data.computerName || data.workspace, 'overview-host')
  host.onclick = () => openTool(5, '', 'host')
  const root = add(content, 'div', '', 'overview')
  const refresh = add(heading, 'button', '', 'reload')
  refresh.setAttribute('aria-label', t('Refresh', '刷新'))
  icon(refresh, 'refresh')
  function empty(title, detail) {
    const box = add(root, 'div', '', 'overview-empty')
    icon(box, symbol)
    add(box, 'strong', title)
    add(box, 'p', detail)
  }
  function usage(agents) {
    if (!agents.length)
      return empty(
        t('No usage yet', '暂无使用情况'),
        t('Usage appears after the first completed chat turn.', '完成第一轮对话后，这里会显示用量。'),
      )
    function sum(rows) {
      const total = (key) => rows.reduce((n, item) => n + item[key], 0)
      return { chats: total('chats'), turns: total('turns'), tokens: total('tokens'), reported: total('reported') }
    }
    const total = sum(agents)
    const format = (n) =>
      n.toLocaleString(undefined, n >= 100000 ? { notation: 'compact', maximumFractionDigits: 1 } : undefined)
    const tokens = (row) => (row.reported ? format(row.tokens) : t('Not reported', '未上报'))
    const title = add(root, 'h2', '', 'pref-section')
    const stats = add(root, 'div', '', 'pref-group stats')
    const note = add(root, 'p', '', 'pref-note')
    add(root, 'h2', t('By agent', '按 Agent 查看'), 'pref-section')
    const list = add(root, 'div', '', 'pref-group')
    const choices = new Map()
    const name = (row) => toolName(row.tool) || t('Other', '其他')
    function select(row) {
      root.dataset.agent = row.tool ?? '*'
      title.textContent = row === total ? t('Overview', '概览') : name(row)
      stats.replaceChildren()
      for (const [label, value] of [
        [t('Chats', '对话'), format(row.chats)],
        [t('Replies', '已回复轮次'), format(row.turns)],
        ['Tokens', tokens(row)],
      ]) {
        const cell = add(stats, 'div', '')
        add(cell, 'strong', value)
        add(cell, 'span', label)
      }
      note.textContent =
        row.reported === row.turns
          ? t('All completed chats in this workspace.', '统计当前工作区已完成的对话轮次。')
          : t('Turns with token data', '上报 Token 的轮次') + ' · ' + row.reported + ' / ' + row.turns
      for (const [item, control] of choices) control.setAttribute('aria-pressed', String(item === row))
    }
    for (const row of [total, ...agents.sort((a, b) => b.turns - a.turns)]) {
      const choice = add(
        list,
        'button',
        row === total ? t('All agents', '全部 Agent') : name(row),
        'pref-row agent-usage',
      )
      if (row === total) icon(choice, 'usage')
      else if (!brand(choice, row.tool)) icon(choice, 'agent')
      add(choice, 'span', tokens(row) + (row.reported ? ' tokens' : ''), 'pref-value')
      icon(add(choice, 'span', '', 'pref-check'), 'review')
      choice.onclick = () => select(row)
      choices.set(row, choice)
    }
    select(agents.find((row) => row.tool === root.dataset.agent) ?? total)
  }
  function automations(rules, chats) {
    if (!rules.length)
      return empty(
        t('Schedule agent work', '安排智能体工作'),
        t(
          'Create an automation on your computer to see its schedule here.',
          '在电脑上创建自动化后，可在这里查看计划和相关对话。',
        ),
      )
    const names = new Map(chats.map((chat) => [chat.conversation, chat.title]))
    const list = add(root, 'div', '', 'pref-group')
    for (const rule of rules) {
      const row = add(list, 'button', '', 'pref-row')
      icon(row, 'automation')
      const body = add(row, 'span', names.get(rule.conversation) || t('Automation', '自动化'))
      const interval = rule.minutes
        ? t('Every ' + rule.minutes + ' min', '每 ' + rule.minutes + ' 分钟')
        : t('Manual', '手动')
      add(
        body,
        'small',
        interval + (rule.paused ? t(' · Paused', ' · 已暂停') : rule.next ? ' · ' + stamp(rule.next) : ''),
      )
      icon(add(row, 'span', '', 'pref-end'), 'next')
      row.onclick = () => fleetChats.select(rule.conversation)
    }
  }
  function tasks() {
    const runs = data.snapshot.runs.filter((run) => run.tasks)
    if (!runs.length)
      return empty(
        t('No tasks yet', '暂无任务'),
        t('Team tasks will appear here.', '团队分配任务后，可在这里查看进度。'),
      )
    for (const finished of [false, true]) {
      const matches = runs.filter((run) => (run.done === run.tasks) === finished)
      if (!matches.length) continue
      add(root, 'h2', finished ? t('Done', '已完成') : t('Open', '未完成'), 'pref-section')
      const list = add(root, 'div', '', 'pref-group')
      for (const run of matches) {
        const row = add(list, 'button', run.title, 'pref-row task-progress')
        icon(row, finished ? 'complete' : 'tasks')
        add(row, 'span', run.done + ' / ' + run.tasks, 'pref-value')
        icon(add(row, 'span', '', 'pref-end'), 'next')
        row.onclick = () => {
          history.pushState(fleetTarget.state({ page, run: run.id }), '')
          go(page, run.id)
        }
      }
    }
  }
  async function load() {
    refresh.disabled = true
    root.setAttribute('aria-busy', 'true')
    try {
      const rows = await fleetResource('/conversations/' + (page === 9 ? 'usage' : 'automations'))
      const chats = page === 10 && rows.length ? await fleetResource('/conversations') : []
      if (!root.isConnected) return
      root.replaceChildren()
      if (page === 9) usage(rows)
      else automations(rows, chats)
    } catch {
      if (!root.isConnected) return
      root.replaceChildren()
      empty(
        t('Could not load', '加载失败'),
        t('Check the connection and tap refresh.', '请检查电脑连接后点右上角刷新。'),
      )
    } finally {
      refresh.disabled = false
      root.setAttribute('aria-busy', 'false')
    }
  }
  if (page === 11) {
    refresh.remove()
    tasks()
  } else {
    refresh.onclick = load
    void load()
  }
}
