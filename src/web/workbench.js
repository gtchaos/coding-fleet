function projectCode(root) {
  root.replaceChildren()
  const title = add(root, 'div', '', 'repo-title')
  add(title, 'h1', data.workspace)
  const refresh = button(title, '', () => projectCode(root), 'icon-action')
  refresh.setAttribute('aria-label', 'Refresh')
  icon(refresh, 'refresh')
  const picker = add(root, 'select', '', 'picker')
  picker.setAttribute('aria-label', 'Compare changes')
  if (!data.folder) add(picker, 'option', 'Workspace · uncommitted changes').value = ''
  const reviews = data.snapshot.runs.filter((r) => r.code)
  for (const run of reviews) add(picker, 'option', run.title).value = run.id
  if (picker.children.length === 1) {
    picker.hidden = true
    if (data.folder) add(root, 'strong', picker.children[0].textContent)
  }
  // Returning from GitHub can reload the page on mobile. Keep only the
  // selected Run in this history entry and refresh its review on return.
  if (reviews.some((run) => run.id === history.state?.codeRun)) picker.value = history.state.codeRun
  const repos = add(root, 'select', '', 'picker')
  repos.hidden = true
  repos.setAttribute('aria-label', 'Task repository')
  const panel = add(root, 'div', '', 'repo-panel')
  let seq = 0
  async function load() {
    const runId = picker.value
    const previous = history.state?.codeRun === runId ? history.state.codeMember : undefined
    repos.hidden = true
    history.replaceState({ ...history.state, codeRun: runId, codeMember: previous }, '')
    const pending = ++seq
    panel.replaceChildren()
    add(panel, 'p', 'Reading repository…')
    const summary = { kind: 'summary', runId, head: '', path: '' }
    let state = await request('repository', summary)
    const selection = {}
    if (!panel.isConnected || pending !== seq) return
    if (state.members?.length) {
      repos.replaceChildren()
      for (const name of state.members) add(repos, 'option', name).value = name
      repos.hidden = state.members.length === 1
      repos.value = state.members.includes(previous) ? previous : state.members[0]
      selection.member = repos.value
      history.replaceState({ ...history.state, codeRun: runId, codeMember: repos.value }, '')
      state = await request('repository', { ...summary, ...selection })
    }
    if (!panel.isConnected || pending !== seq) return
    panel.replaceChildren()

    if (!state.head) {
      add(panel, 'p', 'Could not read this checkout. Check the connection and refresh.')
      return
    }
    const { target, pr, head } = state
    const meta = add(panel, 'div', '', 'repo-meta')
    icon(meta, 'branch')
    const branch = state.workspaceBranch ?? state.branch ?? target?.branch
    if (repos.hidden && selection.member) add(meta, 'strong', selection.member)
    if (branch) add(meta, 'span', branch)
    add(meta, 'code', head.slice(0, 8))
    if (state.audit) add(meta, 'span', 'Audit ' + state.audit)
    if (!runId && !state.diff && state.untrackedCount === 0) {
      icon(add(meta, 'span', 'Clean', 'clean'), 'review')
    }
    if (target) {
      add(panel, 'p', target.repo + ' · ' + target.branch + ' → ' + target.base)
      if (pr) {
        globalThis.githubPull(panel, { repo: target.repo, number: pr.number })
        const live = state.review ?? pr
        add(
          panel,
          'p',
          [live.state, live.review, 'CI ' + live.ci, live.head !== head ? 'Outdated' : ''].filter(Boolean).join(' · '),
        )
        if (state.review) {
          const readiness = {
            review: 'Awaiting independent review',
            checks: 'Waiting for successful checks',
            merge: 'Ready for merge',
            repair: 'Changes needed',
            conflict: 'Resolve conflicts',
            unresolved: 'Outstanding feedback',
            blocked: 'Merge blocked',
            changed: 'Review the current PR on GitHub',
          }
          add(panel, 'p', readiness[live.readiness] + ' · ' + live.threads + ' unresolved threads')
        } else add(panel, 'p', 'Saved status. Check GitHub for the current review.')
        if (state.automatic) add(panel, 'p', 'Fleet is managing this PR.')
      }
      if (
        data.allow.includes('publish') &&
        !state.automatic &&
        state.audit === 'pass' &&
        !state.truncated &&
        (!pr || (state.review?.state === 'OPEN' && (state.review.readiness === 'merge' || pr.head !== head)))
      ) {
        const merge = pr?.head === head
        const label = merge ? 'Merge reviewed PR #' + pr.number : 'Authorize publication once'
        const approve = button(panel, label, async () => {
          if (!window.confirm(label + '?\n' + target.repo + ' → ' + target.base + '\n' + head)) return
          approve.disabled = true
          const reply = await request(merge ? 'merge' : 'publish', { target, runId })
          notify(
            reply.status === 'allowed'
              ? 'Publication authorized'
              : reply.status === 'merged'
                ? 'Merge confirmed'
                : 'Not confirmed. Check GitHub and refresh.',
          )
        })
      }
    }
    codeSections(panel, state, runId, selection)
  }
  repos.onchange = () => {
    history.replaceState({ ...history.state, codeRun: picker.value, codeMember: repos.value }, '')
    load()
  }
  picker.onchange = load
  load()
}

function codeSections(panel, state, runId, selection) {
  const changed = !!(state.diff || state.untracked?.length || state.untrackedCount)
  const tabs = add(panel, 'div', '', 'segments')
  const body = add(panel, 'div', '', 'repo-body')
  const pages = new Map()
  const show = (name) => {
    for (const [key, { control }] of pages) control.setAttribute('aria-pressed', String(name === key))
    body.replaceChildren()
    pages.get(name).draw()
  }
  const page = (name, draw) => {
    pages.set(name, { draw, control: button(tabs, name, () => show(name)) })
  }
  const view = add(body, 'div', '')
  page('Files', () => body.replaceChildren(view))
  fileBrowser(view, state, runId, selection)
  if (changed) page('Changes', () => patchList(body, state, runId))
  page('Commits', () => {
    const rows = add(body, 'section', '', 'list')
    for (const line of state.log.trim().split('\n')) {
      const split = line.indexOf(' ')
      const row = add(rows, 'div', '', 'commit-row')
      add(row, 'div', line.slice(split + 1))
      if (split > 0) add(row, 'small', line.slice(0, split))
    }
  })
  show(changed && !state.pr ? 'Changes' : 'Files')
}

function patchList(body, state, runId) {
  const label =
    !runId || (state.pr && state.branch)
      ? 'Uncommitted changes'
      : state.base
        ? 'Changes since ' + state.base.slice(0, 8)
        : 'Changes from base'
  add(body, 'p', label)
  if (state.truncated) add(body, 'p', 'Partial diff. Review the complete change on the host.')
  if (state.untrackedCount) add(body, 'p', state.untrackedCount + ' untracked on host. Only tracked files are shown.')
  if (state.untracked?.length) add(body, 'pre', 'Untracked files\n' + state.untracked.join('\n'), 'source')
  if (!state.diff) return
  const patches = state.diff.split(/(?=^diff --git )/m)
  for (const patch of patches) {
    const block = add(body, 'details', '', 'patch')
    const lines = patch.split('\n')
    const name = lines[0].match(/^diff --git a\/(.+) b\/\1$/)?.[1] ?? lines[0].replace(/^diff --git /, '')
    add(block, 'summary', name)
    function draw() {
      if (!block.open || block.querySelector('pre')) return
      const diff = add(block, 'pre', '', 'source')
      for (const line of lines.slice(1))
        add(diff, 'span', line + '\n', line.startsWith('+') ? 'plus' : line.startsWith('-') ? 'minus' : '')
    }
    block.ontoggle = draw
    block.open = patches.length === 1
    draw()
  }
}

// The browser only navigates paths already listed in this committed tree.
// Searching matches the entire tree, including collapsed directories.
function fileBrowser(view, state, runId, selection) {
  const filter = add(view, 'input', '', 'picker')
  filter.type = 'search'
  filter.placeholder = 'Find a file'
  filter.setAttribute('aria-label', 'Find a file')
  filter.autocapitalize = 'none'
  filter.spellcheck = false
  const rows = add(view, 'section', '', 'list file-list')
  const expanded = new Set()
  const tree = new Map()
  for (const path of state.files) {
    const parts = path.split('/')
    let node = tree
    for (const folder of parts.slice(0, -1)) {
      if (!node.has(folder)) node.set(folder, new Map())
      node = node.get(folder)
    }
    node.set(parts.at(-1), path)
  }
  function file(parent, label, path) {
    const row = button(parent, label, () => previewFile({ kind: 'file', runId, head: state.head, path, ...selection }))
    icon(row, 'file')
  }
  function folder(parent, items) {
    let offset = 0
    const entries = [...items].sort(([, a], [, b]) => Number(b instanceof Map) - Number(a instanceof Map))
    function append() {
      for (const [name, item] of entries.slice(offset, offset + 60)) {
        if (typeof item === 'string') {
          file(parent, name, item)
          continue
        }
        const row = button(parent, name, () => {
          if (expanded.has(item)) expanded.delete(item)
          else expanded.add(item)
          toggle()
        })
        icon(row, 'folder')
        icon(add(row, 'span', '', 'chevron'), 'next')
        const children = add(parent, 'div', '', 'subtree')
        function toggle() {
          children.hidden = !expanded.has(item)
          row.setAttribute('aria-expanded', String(!children.hidden))
          if (!children.hidden && !children.children.length) folder(children, item)
        }
        toggle()
      }
      offset += 60
      if (offset < entries.length) {
        const more = button(parent, 'Show more', () => {
          more.remove()
          append()
        })
      }
    }
    append()
  }
  const browse = add(rows, 'div', '')
  folder(browse, tree)
  const results = add(rows, 'div', '')
  if (state.total > state.files.length)
    add(view, 'p', 'Showing the first ' + state.files.length.toLocaleString() + ' tracked files.')
  filter.oninput = () => {
    const query = filter.value.trim().toLowerCase()
    results.replaceChildren()
    browse.hidden = !!query
    if (!query) return
    const matches = state.files.filter((path) => path.toLowerCase().includes(query))
    if (!matches.length) add(results, 'p', 'No matching files.')
    for (const path of matches.slice(0, 60)) file(results, path, path)
    if (matches.length > 60) add(results, 'p', 'Showing 60 of ' + matches.length + ' matches. Refine your search.')
  }
}

let fileRequest, syntaxWorker
function stopHighlight() {
  syntaxWorker?.terminate()
  syntaxWorker = undefined
}
function highlight(code, path, text) {
  if (!globalThis.Worker || !text || text.length > 120000) return
  const extension = path.split('/').at(-1).split('.').at(-1).toLowerCase()
  try {
    const worker = new Worker('/syntax.js')
    syntaxWorker = worker
    const finish = () => {
      if (syntaxWorker === worker) stopHighlight()
    }
    const timeout = setTimeout(finish, 8000)
    worker.onerror = finish
    worker.onmessage = ({ data: ranges }) => {
      clearTimeout(timeout)
      if (syntaxWorker !== worker) return
      finish()
      if (!ranges?.length || !code.isConnected) return
      const fragment = document.createDocumentFragment()
      let offset = 0
      for (const [start, end, kind] of ranges) {
        if (start > offset) fragment.append(text.slice(offset, start))
        add(fragment, 'span', text.slice(start, end), 'syntax-' + kind)
        offset = end
      }
      fragment.append(text.slice(offset))
      code.replaceChildren(fragment)
    }
    worker.postMessage({ extension, text })
  } catch {
    stopHighlight()
  }
}
function closePreview() {
  const preview = document.querySelector('#preview')
  if (!preview.open) return false
  fileRequest = undefined
  stopHighlight()
  preview.close()
  preview.replaceChildren()
  return true
}
async function previewFile(input) {
  const preview = document.querySelector('#preview')
  fileRequest = input
  const bar = add(preview, 'div', '', 'file-bar')
  const back = button(bar, '', () => history.back(), 'icon-action')
  icon(back, 'arrow')
  back.setAttribute('aria-label', 'Back to files')
  const title = add(bar, 'div', '')
  add(title, 'strong', input.path).id = 'file-path'
  const info = add(title, 'small', input.head.slice(0, 8))
  const body = add(preview, 'pre', 'Reading file…', 'source')
  history.pushState({ ...history.state, reading: true }, '')
  preview.oncancel = (event) => {
    event.preventDefault()
    history.back()
  }
  preview.showModal()
  const result = await request('repository', input)
  if (fileRequest !== input || !preview.open) return
  if (typeof result.body !== 'string') {
    body.textContent = 'Binary, too large or no longer current. Refresh the repository and try again.'
    return
  }
  const text = result.body.replace(/\r\n?/g, '\n')
  const count = text.split('\n').length - Number(!text || text.endsWith('\n'))
  info.textContent = count.toLocaleString() + (count === 1 ? ' line' : ' lines') + ' · ' + input.head.slice(0, 8)
  body.textContent = ''
  if (!count) {
    body.textContent = 'Empty file'
    return
  }
  const source = add(body, 'span', '', 'source-lines')
  const gutter = add(source, 'span', Array.from({ length: count }, (_, i) => i + 1).join('\n'), 'line-numbers')
  gutter.setAttribute('aria-hidden', 'true')
  const code = add(source, 'code', text)
  highlight(code, input.path, text)
}

function hostDirectory(parent) {
  const card = add(parent, 'section', '', 'device')
  add(card, 'strong', location.host)
  const key = 'fleet.hosts'
  let saved = []
  try {
    saved = JSON.parse(localStorage.getItem(key) ?? '[]')
  } catch {}
  const list = add(card, 'div', '', 'directory')
  function paint() {
    list.replaceChildren()
    for (const item of [...(data.projects ?? []), ...saved]) {
      if (item.origin === location.origin || !/^https:\/\//.test(item.origin)) continue
      const row = add(list, 'div', '')
      const link = add(row, 'a', item.name + ' · ' + new URL(item.origin).host)
      link.href = item.origin
      link.rel = 'noreferrer noopener'
      if (saved.includes(item))
        button(row, 'Forget', () => {
          saved = saved.filter((v) => v !== item)
          localStorage.setItem(key, JSON.stringify(saved))
          paint()
        })
    }
  }
  paint()
  button(card, 'Add host', () => {
    const url = window.prompt('Fleet HTTPS address. Pair separately on each host.')
    if (!url) return
    try {
      const target = new URL(url)
      if (
        target.protocol !== 'https:' ||
        target.username ||
        target.password ||
        target.hash ||
        target.search ||
        target.pathname !== '/'
      )
        throw Error()
      const name = window.prompt('Display name', target.hostname)
      if (!name) return
      saved = [...saved.filter((i) => i.origin !== target.origin), { origin: target.origin, name }]
      localStorage.setItem(key, JSON.stringify(saved))
      paint()
    } catch {
      notify('Enter an HTTPS origin without a path or pairing code.')
    }
  })
  if (data.noHead || !data.allow.includes('projects')) return
  const trees = add(parent, 'section', '', 'device')
  async function load(branch = '') {
    trees.replaceChildren()
    add(trees, 'strong', 'Worktrees')
    const result = await request('projects', { branch })
    if (!trees.isConnected) return
    if (result.members) {
      trees.replaceChildren()
      add(trees, 'strong', 'Project repositories')
      add(trees, 'p', result.members.join(' · ') || 'No Git repositories found')
      if (result.members.length && data.allow.includes('create'))
        add(trees, 'p', 'Choose repositories in New chat to create isolated worktrees.')
      return
    }
    if (!result.trees) add(trees, 'p', 'Could not read worktrees. Refresh before retrying.')
    for (const t of result.trees ?? []) {
      add(trees, 'p', t.branch + ' · ' + t.head.slice(0, 8))
    }
    button(trees, 'New worktree', () => {
      const name = window.prompt('New branch under mobile/ · letters, digits, - or _')
      if (name) load(name)
    })
    button(trees, 'Refresh', () => load())
  }
  load()
}
let leaveTerminal
function detachTerminal() {
  leaveTerminal?.()
  leaveTerminal = undefined
}
function terminalView(parent) {
  detachTerminal()
  const device = credential
  const remember = (value) => fleetTarget.remember('shell', value)
  const resource = (url, body) => fleetResource(url, body, undefined, device)
  const info = add(parent, 'p', 'Full OS account access · shells continue until stopped.')
  const list = add(parent, 'div', '', 'device')
  const screen = add(parent, 'pre', '', 'source console')
  const input = add(parent, 'input', '', 'picker')
  input.placeholder = 'Shell input'
  input.autocomplete = 'off'
  input.spellcheck = false
  input.autocapitalize = 'off'
  input.disabled = true
  const controls = add(parent, 'div', '', 'device')
  let generation = 0,
    writer,
    timer,
    next = 0,
    sending = false
  const active = (n) => n === generation && device === credential && parent.isConnected && !document.hidden
  const post = (target, op, body = {}) => {
    const { terminalId, ...lease } = target
    return resource('/terminals/' + terminalId + '/' + op, { ...lease, ...body })
  }
  function release() {
    generation++
    clearTimeout(timer)
    if (writer) void post(writer, 'detach').catch(() => {})
    writer = undefined
    input.disabled = true
    sending = false
    controls.replaceChildren()
  }
  leaveTerminal = release
  async function load(reopen = false) {
    const n = generation
    list.replaceChildren()
    try {
      let target = reopen ? fleetTarget.recall('shell') : null
      if (target?.requestId) {
        const receipt = await resource('/terminals/receipts/' + target.requestId).catch(() => null)
        if (!active(n)) return
        if (receipt?.status === 'ready') {
          target = { terminalId: receipt.terminalId, daemonEpoch: receipt.daemonEpoch }
          remember(target)
        } else {
          info.textContent = 'Creation unconfirmed. Check the list before creating another shell.'
          target = null
        }
      }
      const { items } = await resource('/terminals')
      if (!active(n)) return
      for (const [index, target] of items.entries()) {
        const { terminalId, daemonEpoch } = target
        const handle = { terminalId, daemonEpoch }
        const row = add(list, 'div', '', 'actions')
        button(row, 'Shell ' + (index + 1) + ' · ' + terminalId.slice(0, 6), () => attach(handle))
        const details = add(row, 'details', '')
        add(details, 'summary', 'Identity')
        add(details, 'p', terminalId + ' · epoch ' + daemonEpoch + ' · PID ' + target.pid)
        button(
          row,
          'Stop',
          async () => {
            if (!window.confirm('End only this shell?')) return
            if (writer?.terminalId === terminalId) release()
            const current = generation
            try {
              const result = await post(handle, 'stop')
              if (active(current)) {
                if (fleetTarget.recall('shell')?.terminalId === terminalId) remember()
                info.textContent = 'Shell ' + result.status
                await load()
              }
            } catch {
              if (active(current)) info.textContent = 'Stop unconfirmed. Refresh to check.'
            }
          },
          'stop',
        )
      }
      button(list, 'New Terminal', create, 'primary')
      button(list, 'Refresh', () => load())
      if (target) {
        if (items.some((item) => fleetTerminal.matches(item, target))) await attach(target, true)
        else info.textContent = 'Previous shell unavailable. No replacement started.'
      }
    } catch {
      if (active(n)) {
        info.textContent = 'Shell list unavailable.'
        timer = setTimeout(() => {
          if (active(n)) void load(reopen)
        }, 4000)
      }
    }
  }
  async function create() {
    const n = generation
    list.replaceChildren()
    const requestId = crypto.randomUUID()
    try {
      remember({ requestId })
      const shell = await fleetConnection.confirm(
        () => resource('/terminals', { requestId }),
        () => resource('/terminals/receipts/' + requestId),
      )
      if (!active(n)) return
      if (shell.status !== 'ready') throw Error()
      await attach({ terminalId: shell.terminalId, daemonEpoch: shell.daemonEpoch })
    } catch {
      if (active(n)) info.textContent = 'Creation unconfirmed. Check the list before creating another shell.'
    }
    if (parent.isConnected && !document.hidden) await load()
  }
  function draw(view, first = false) {
    const pinned = first || atBottom(screen)
    const output = view.lines.join('\n').trimEnd()
    if (screen.textContent !== output) screen.textContent = output
    if (pinned) screen.scrollTop = screen.scrollHeight
    next = view.next
  }
  async function attach(handle, reopening = false) {
    if (writer?.terminalId === handle.terminalId) return
    release()
    input.value = ''
    screen.textContent = ''
    const n = generation
    remember(handle)
    try {
      const view = await post(handle, 'attach')
      if (view.status !== 'attached') {
        if (!active(n)) return
        if (reopening && view.status === 'busy')
          timer = setTimeout(() => {
            if (active(n)) void attach(handle)
          }, view.retryMs + 100)
        info.textContent =
          view.status === 'busy'
            ? 'Another view has control. Retry in ' + Math.ceil(view.retryMs / 1000) + ' s.'
            : 'Shell unavailable.'
        return
      }
      const lease = { ...handle, controllerId: view.controllerId, generation: view.generation }
      if (!active(n)) {
        await post(lease, 'detach')
        return
      }
      writer = lease
      input.disabled = false
      const receiptKey = 'input.' + handle.terminalId + '.' + handle.daemonEpoch
      info.textContent = fleetTarget.recall(receiptKey)
        ? 'Delivery unknown. Check the shell before typing again.'
        : 'Shell ' + handle.terminalId.slice(0, 6) + ' · full OS account access'
      draw(view, true)
      for (const [name, key] of [
        ['Enter', '\r'],
        ['Ctrl C', '\x03'],
        ['Tab', '\t'],
        ['↑', '\x1b[A'],
        ['↓', '\x1b[B'],
        ['Esc', '\x1b'],
      ])
        button(controls, name, () => send(key))
      for (const cols of [40, 80]) button(controls, cols + ' cols', () => poll(n, cols))
      button(controls, 'Detach', () => {
        remember()
        release()
        info.textContent = 'Detached · shell still running'
      })
      timer = setTimeout(() => poll(n), 850)
    } catch {
      if (active(n)) {
        info.textContent = 'Attach unavailable. Check the list.'
        if (reopening)
          timer = setTimeout(() => {
            if (active(n)) void load(true)
          }, 4000)
      }
    }
  }
  let reading = 0
  async function poll(n, cols) {
    if (!active(n) || !writer || sending) return
    clearTimeout(timer)
    const current = ++reading
    try {
      const result = cols ? await post(writer, 'resize', { cols, rows: 26 }) : await post(writer, 'read')
      if (!active(n) || current !== reading) return
      if (result.status !== 'screen') throw Error()
      draw(result)
      timer = setTimeout(() => poll(n), 850)
    } catch {
      if (active(n) && current === reading) {
        release()
        info.textContent = 'Detached. Select this shell to reconnect.'
        const owner = generation
        timer = setTimeout(() => {
          if (active(owner)) void load(true)
        }, 1500)
      }
    }
  }
  async function send(key) {
    if (!writer || sending || !active(generation)) return
    const n = generation,
      sequence = next,
      lease = writer
    const text = key === '\r' || key === '\t' ? input.value : ''
    sending = true
    reading++
    clearTimeout(timer)
    let result, following
    try {
      const receiptKey = 'input.' + lease.terminalId + '.' + lease.daemonEpoch
      const pending = crypto.randomUUID()
      fleetTarget.remember(receiptKey, pending)
      result = await fleetConnection.confirm(
        () => post(lease, 'input', { sequence, input: text + key }),
        () => post(lease, 'receipt', { sequence }),
      )
      following = fleetTerminal.next(sequence, result?.status)
      if (following !== undefined && fleetTarget.recall(receiptKey) === pending) fleetTarget.remember(receiptKey)
    } catch {}
    if (!active(n)) return
    sending = false
    if (following !== undefined) next = following
    if (result?.status === 'accepted') {
      if (text && input.value === text) input.value = ''
    } else if (result?.status === 'refused') info.textContent = 'Input refused. Check the draft before retrying.'
    else {
      release()
      info.textContent = 'Delivery unknown. Check the shell before typing again.'
      return
    }
    await poll(n)
  }
  input.onkeydown = (event) => {
    if (event.key === 'Enter' && !event.isComposing) {
      event.preventDefault()
      void send('\r')
    }
  }
  void load(true)
}

function agentCard(parent) {
  const card = add(parent, 'section', '', 'device')
  add(card, 'strong', 'Agents and accounts')
  const load = async () => {
    card.replaceChildren()
    add(card, 'strong', 'Checking native CLIs…')
    const state = await request('agents', {})
    if (!card.isConnected) return
    card.replaceChildren()
    add(card, 'strong', 'Agents and accounts')
    add(card, 'p', state.result || 'Sign in using the CLI on the host. Usage covers all projects over the last year.')
    for (const a of state.agents ?? []) {
      add(card, 'h2', a.tool + ' · ' + (a.version ?? 'Version unknown'))
      add(
        card,
        'p',
        a.vendor +
          ' · ' +
          a.auth +
          ' · ' +
          (a.tokens === undefined ? 'Usage unavailable' : a.tokens.toLocaleString() + ' tokens'),
      )
      if (a.report) {
        add(card, 'small', 'Reported ' + new Date(a.report.time).toLocaleString())
        for (const limit of a.report.limits) {
          const line = add(
            card,
            'p',
            limit.name + ' · ' + (limit.usedPercent === undefined ? 'Unknown' : limit.usedPercent + '% used'),
          )
          if (limit.resetsAt) add(line, 'small', ' · resets ' + new Date(limit.resetsAt).toLocaleString())
        }
      } else add(card, 'small', 'Quota unavailable')
      for (const action of a.actions) {
        const label = (action.action === 'update' ? 'Update ' : 'Switch to ') + action.label
        const control = button(card, label, async () => {
          if (!window.confirm(label + ' for ' + a.tool + ' on this host?')) return
          control.disabled = true
          const result = await request('agentAction', { id: action.id, revision: state.revision })
          if (result.status !== 'requested') notify('Check host activity and refresh before retrying.')
          if (card.isConnected) load()
        })
        control.disabled = state.busy
      }
    }
    if (!state.busy && !state.agents?.length)
      add(card, 'p', state.agents ? 'No agents installed' : 'Status unavailable')
    button(card, 'Refresh', load)
    if (state.busy)
      setTimeout(() => {
        if (card.isConnected) load()
      }, 3500)
  }
  button(card, 'Check accounts and usage', load)
}
function previews(parent) {
  if (!data.previews?.length) return
  const card = add(parent, 'section', '', 'device')
  add(card, 'strong', 'Browser previews')
  const panel = add(card, 'div', '')
  for (const origin of data.previews) {
    button(card, new URL(origin).host, () => {
      panel.replaceChildren()
      const link = add(panel, 'a', 'Open in browser ↗')
      link.href = origin
      link.rel = 'noopener noreferrer'
      link.target = '_blank'
      button(panel, 'Close', () => panel.replaceChildren())
      const frame = add(panel, 'iframe', '')
      frame.title = 'Preview ' + origin
      frame.setAttribute('sandbox', 'allow-scripts allow-forms')
      frame.referrerPolicy = 'no-referrer'
      frame.src = origin
    })
  }
}

globalThis.fleetWorkbench = {
  closePreview,
  detachTerminal,
  terminalView,
  projectCode,
  hostDirectory,
  previews,
  agentCard,
}
