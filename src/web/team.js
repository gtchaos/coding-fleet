// Names are presentation only. Delivery always uses the Run and session target
// from the current snapshot. An existing task wins over a tool alias.
const extras = document.querySelector('#extras')
const localFiles = new WeakMap()
function roomChoices() {
  const { current, runs } = data.snapshot
  if (!current || !data.allow.includes('chat')) return []
  const room = runs.find((r) => r.id === current.id)?.team
  const choices = []
  for (const p of current.participants) {
    const label = p.name === 'leader' && !current.participants.some((t) => t.name === p.tool) ? p.tool : p.name
    choices.push({
      label,
      tool: p.tool,
      state: p.state,
      target: p.expected ? { name: p.name, expected: p.expected } : undefined,
    })
  }
  for (const peer of current.peers ?? []) {
    const run = runs.find((r) => r.id === peer.id)
    choices.push({
      label: peer.tool,
      tool: peer.tool,
      state: run?.state,
      run: peer.id,
      target: peer.expected ? { name: 'leader', expected: peer.expected, runId: peer.id } : undefined,
    })
  }
  if (room && runs.some((r) => r.id === room) && data.allow.includes('create') && (current.peers?.length ?? 0) < 7) {
    for (const agent of data.agents ?? []) {
      if (!choices.some((c) => c.label === agent || (c.tool === agent && c.target?.name === 'leader')))
        choices.push({ label: agent, tool: agent, state: 'Join on first message', target: { team: room, agent } })
    }
  }
  const labels = choices.map((c) => c.label.toLowerCase())
  for (const choice of choices) {
    const name = choice.label.toLowerCase()
    if (labels.indexOf(name) !== labels.lastIndexOf(name)) {
      choice.ambiguous = true
      choice.detail = choice.run ?? (choice.target?.name === 'leader' ? current.id : 'Current task')
    }
  }
  return choices
}
function sameTarget(a, b) {
  return (
    !!a &&
    !!b &&
    a.name === b.name &&
    a.expected === b.expected &&
    a.runId === b.runId &&
    a.team === b.team &&
    a.agent === b.agent
  )
}
function addressed(name) {
  const choices = roomChoices()
  if (name === 'leader') return choices.find((c) => c.target?.name === 'leader' && !c.run)
  return choices.find((c) => c.label === name && !c.ambiguous)
}
function chooseRecipient(target) {
  if (sendingChat && activeDraft?.requestId === sendingChat) return notify('Wait for the current message to send.')
  const current = data?.snapshot.current
  if (!current || !roomChoices().some((c) => sameTarget(c.target, target)))
    return notify('Agent changed. Choose again.')
  recipient = target
  syncDock(current)
  dock.querySelector('textarea')?.focus()
}
function openExtras(attach, agents) {
  extras.replaceChildren()
  const heading = add(extras, 'h2', agents ? 'Send to' : 'Attach')
  heading.id = 'extras-title'
  button(heading, 'Close', () => extras.close(), 'plain')
  if (attach && data.uploads) {
    const files = add(extras, 'div', '', 'attach-buttons')
    for (const [label, symbol] of [
      ['Photos', 'photo'],
      ['Files', 'file'],
    ]) {
      const pick = button(files, label, () => {
        extras.close()
        attach(label === 'Photos')
      })
      icon(pick, symbol)
    }
  }
  if (agents) {
    add(extras, 'p', 'Only the selected agent receives your message and attachments.')
    const list = add(extras, 'div', '', 'recipient-list')
    let previous
    list.syncAgents = () => {
      const choices = roomChoices()
      const signature = JSON.stringify(choices)
      if (signature === previous) return
      previous = signature
      list.replaceChildren()
      for (const item of choices) {
        const row = button(
          list,
          '',
          () => {
            extras.close()
            if (item.target) chooseRecipient(item.target)
            else if (item.run) openMember(item.run)
          },
          'tool-row',
        )
        avatar(row, item.tool)
        const label = add(row, 'span', '')
        add(label, 'strong', '@' + item.label)
        add(
          label,
          'small',
          toolName(item.tool) +
            ' · ' +
            (item.state ?? 'Unavailable') +
            (item.detail ? ' · ' + item.detail : '') +
            (!item.target ? ' · ' + (item.run ? 'Open chat' : 'Unavailable') : ''),
        )
        row.disabled = !item.target && !item.run
        if (sameTarget(recipient, item.target)) icon(add(row, 'span', '', 'chevron'), 'review')
      }
    }
    list.syncAgents()
  }
  extras.showModal()
}
function openMember(id) {
  if (!data?.snapshot.runs.some((r) => r.id === id)) return
  history.replaceState(fleetTarget.state({ page: tab, run: id }), '')
  go(tab, id)
}
// A member opens that Run for earlier history and approvals. Only the
// composer changes who receives a new message.
const topic = document.querySelector('#topic')
const roster = document.querySelector('#roster')
function chatHeader(run, current) {
  fleetBotMenu.reset()
  delete header.dataset.centered
  topic.hidden = !run
  topic.textContent = ''
  roster.replaceChildren()
  roster.hidden = true
  roster.onclick = null
  delete roster.dataset.details
  roster.setAttribute('aria-label', 'Chat members')
  if (!run) return
  const runs = data.snapshot.runs
  topic.textContent = runs.find((r) => r.id === run.team)?.title ?? run.title
  const members = runs.filter((r) => r.id === run.id || current.peers?.some((peer) => peer.id === r.id))
  if (members.length < 2) return
  roster.hidden = false
  for (const member of members.slice(0, 3)) {
    const face = add(roster, 'span', '', 'face')
    brand(face, member.tool)
  }
  if (members.length > 3) add(roster, 'span', '+' + (members.length - 3), 'face')
  if (members.some((m) => m.needs)) add(roster, 'span', '', 'pending-dot')
  roster.onclick = () => {
    extras.replaceChildren()
    const heading = add(extras, 'h2', 'Chat members')
    heading.id = 'extras-title'
    button(heading, 'Close', () => extras.close(), 'plain')
    add(extras, 'p', 'Choose a member to see earlier messages, activity and decisions.')
    for (const m of members) {
      const row = button(
        extras,
        '',
        () => {
          extras.close()
          if (m.id !== selected) openMember(m.id)
        },
        'tool-row',
      )
      avatar(row, m.tool)
      const text = add(row, 'span', '')
      add(text, 'strong', toolName(m.tool))
      add(text, 'small', m.needs ? 'Needs you' : m.state)
      icon(add(row, 'span', '', 'chevron'), m.id === selected ? 'review' : 'next')
    }
    extras.showModal()
  }
}
function mentionMenu(editor, field, draft, inline) {
  const menu = add(editor, 'div', '', 'mentions')
  function refresh() {
    menu.replaceChildren()
    if (draft.requestId || draft.hasFiles || !/^@[a-z0-9-]*$/i.test(field.value)) return
    const prefix = field.value.slice(1).toLowerCase()
    const choices = inline
      ? roomChoices().filter((c) => c.target && !c.ambiguous)
      : (data.agents ?? []).map((tool) => ({ label: tool, tool }))
    for (const item of choices) {
      if (!item.label.toLowerCase().startsWith(prefix)) continue
      const row = button(
        menu,
        '@' + item.label,
        () => {
          if (inline && !sameTarget(addressed(item.label)?.target, item.target)) return refresh()
          field.value = '@' + item.label + ' '
          field.oninput()
          if (field.isConnected) field.focus()
        },
        'mention',
      )
      brand(row, item.tool)
      if (item.label !== item.tool) add(row, 'small', toolName(item.tool))
    }
  }
  menu.syncAgents = refresh
  refresh()
  return refresh
}
function fileTray(parent, draft, id, changed, chat) {
  const tray = add(parent, 'div', '', 'file-tray')
  function draw() {
    tray.replaceChildren()
    const files = localFiles.get(draft) ?? []
    for (const [index, file] of files.entries()) {
      const chip = add(tray, 'div', '', 'attachment')
      if (/^image\/(png|gif|jpeg|webp)$/.test(file.type)) {
        const img = add(chip, 'img', '')
        img.alt = ''
        const url = URL.createObjectURL(file)
        img.onload = img.onerror = () => URL.revokeObjectURL(url)
        img.src = url
      } else icon(chip, 'file')
      add(chip, 'span', file.name)
      const remove = button(chip, '×', () => {
        if (draft.requestId) return
        files.splice(index, 1)
        update(files)
      })
      remove.setAttribute('aria-label', 'Remove ' + file.name)
      remove.disabled = !!draft.requestId
    }
    if (draft.hasFiles && !files.length) {
      add(
        tray,
        'small',
        draft.requestId
          ? 'Files are no longer here. Check delivery before starting a new draft.'
          : 'Files are no longer on this page. Select them again or remove them.',
      )
      if (!draft.requestId) button(tray, 'Remove files', () => update([]))
    }
  }
  function update(files) {
    localFiles.set(draft, files)
    if (files.length) draft.hasFiles = true
    else delete draft.hasFiles
    if (!chat) fleetInbox.saveDraft(id)
    draw()
    changed()
  }
  draw()
  function pick(photo) {
    const input = add(parent, 'input', '')
    input.hidden = true
    input.type = 'file'
    input.multiple = true
    if (photo) input.accept = chat ? 'image/jpeg,image/png,image/webp,image/gif' : 'image/*'
    const limits = chat?.limits ?? data.uploads
    input.onchange = () => {
      const files = [...(localFiles.get(draft) ?? []), ...input.files]
      input.remove()
      if (draft.requestId || (chat ? !chat.active() : drafts.get(id) !== draft)) return
      if (chat && files.some((file) => !/^image\/(png|gif|jpeg|webp)$/.test(file.type)))
        return notify('Choose a JPEG, PNG, GIF or WebP image.')
      if (files.length > limits.count || files.reduce((sum, f) => sum + f.size, 0) > limits.bytes)
        return notify('Up to ' + limits.count + ' attachments, ' + limits.bytes / 1048576 + ' MiB total.')
      if (files.some((f) => !f.size || f.name.length > 255)) return notify('Choose nonempty files with shorter names.')
      update(files)
      if (!parent.isConnected && activeDraft === draft) {
        hideDock()
        render()
      }
    }
    input.oncancel = () => input.remove()
    input.click()
  }
  return { draw, pick }
}
async function encodeFiles(files) {
  const result = []
  for (const file of files) {
    const data = await new Promise((resolve, reject) => {
      const reader = new FileReader()
      reader.onerror = reader.onabort = reject
      reader.onload = () => resolve(reader.result)
      reader.readAsDataURL(file)
    })
    result.push({ name: file.name, bytes: data.slice(data.indexOf(',') + 1) })
  }
  return result
}

globalThis.fleetTeam = { chatHeader, mentionMenu, addressed, openExtras, fileTray, encodeFiles }
