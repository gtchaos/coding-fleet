function projectCode(root) {
  const picker = add(root, 'select', '', 'picker')
  picker.setAttribute('aria-label', 'Compare changes')
  if (!data.folder) add(picker, 'option', 'Workspace · uncommitted changes').value = ''
  const reviews = data.snapshot.runs.filter((r) => r.code)
  for (const run of reviews) add(picker, 'option', run.title).value = run.id
  if (picker.children.length === 1) {
    picker.hidden = true
    add(root, 'strong', picker.children[0].textContent)
  }
  // Returning from GitHub can reload the page on mobile. Keep only the
  // selected Run in this history entry and refresh its review on return.
  if (reviews.some((run) => run.id === history.state?.codeRun)) picker.value = history.state.codeRun
  const repos = add(root, 'select', '', 'picker')
  repos.hidden = true
  repos.setAttribute('aria-label', 'Task repository')
  const panel = add(root, 'section', '', 'device')
  let seq = 0
  async function load() {
    const runId = picker.value
    const previous = history.state?.codeRun === runId ? history.state.codeMember : undefined
    repos.hidden = true
    history.replaceState({ codeRun: runId }, '')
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
      history.replaceState({ codeRun: runId, codeMember: repos.value }, '')
      state = await request('repository', { ...summary, ...selection })
    }
    if (!panel.isConnected || pending !== seq) return
    panel.replaceChildren()
    button(panel, 'Refresh', load)
    if (!state.head) {
      add(panel, 'p', 'No Git plan available, or repository changed.')
      return
    }
    if (state.branch)
      add(
        panel,
        'p',
        (repos.hidden ? selection.member + ' · ' : '') +
          state.branch +
          (state.pr ? '' : ' · from ' + state.base.slice(0, 8)),
      )
    const { target, pr, head } = state
    add(panel, 'h2', head.slice(0, 12) + (state.audit ? ' · Audit ' + state.audit : ''))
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
    if (!pr || state.diff || state.untracked?.length) {
      const changes = pr && target ? add(panel, 'details', '') : panel
      if (changes === panel) add(panel, 'h2', 'Changes')
      else add(changes, 'summary', state.branch ? 'Uncommitted changes' : 'Local changes')
      const diff = add(changes, 'pre', '', 'source')
      for (const line of (state.diff || 'No changes').split('\n'))
        add(diff, 'span', line + '\n', line.startsWith('+') ? 'plus' : line.startsWith('-') ? 'minus' : '')
      if (state.truncated) add(panel, 'p', 'Partial diff. Review the complete change on the host.')
      if (state.untracked?.length) add(changes, 'pre', 'Untracked files\n' + state.untracked.join('\n'), 'source')
    }
    const commits = add(panel, 'details', '')
    add(commits, 'summary', 'Recent commits')
    add(commits, 'pre', state.log, 'source')
    add(panel, 'h2', 'Files at ' + head.slice(0, 8))
    const filter = add(panel, 'input', '', 'picker')
    filter.type = 'search'
    filter.placeholder = 'Find a tracked file'
    const rows = add(panel, 'div', '', 'file-list')
    const file = add(panel, 'div', '')
    let reading = 0
    function list() {
      const matches = state.files.filter((name) => name.toLowerCase().includes(filter.value.toLowerCase()))
      rows.replaceChildren()
      for (const path of matches.slice(0, 60))
        button(rows, path, async () => {
          const current = ++reading
          const result = await request('repository', { kind: 'file', runId, head, path, ...selection })
          if (current !== reading || pending !== seq || !panel.isConnected) return
          file.replaceChildren()
          add(file, 'h2', path)
          add(file, 'pre', result.body ?? 'Binary, too large or no longer current.', 'source')
          file.scrollIntoView({ block: 'start' })
        })
      add(
        rows,
        'p',
        Math.min(matches.length, 60) +
          ' of ' +
          matches.length +
          ' matches' +
          (state.total > state.files.length ? ' · first 5,000 files' : ''),
      )
    }
    filter.oninput = list
    list()
  }
  repos.onchange = () => {
    history.replaceState({ codeRun: picker.value, codeMember: repos.value }, '')
    load()
  }
  picker.onchange = load
  load()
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
      const row = add(trees, 'p', t.branch + ' · ' + t.head.slice(0, 8))
      if (data.allow.includes('terminal'))
        button(row, 'Shell', () => {
          requestedTree = t.id
          go(4)
        })
    }
    button(trees, 'New worktree', () => {
      const name = window.prompt('New branch under mobile/ · letters, digits, - or _')
      if (name) load(name)
    })
    button(trees, 'Refresh', () => load())
  }
  load()
}
let requestedTree = ''
function terminalView(parent) {
  const tree = requestedTree
  requestedTree = ''
  const info = add(parent, 'p', 'Full host shell · closes after 5 min without a connection.')
  const screen = add(parent, 'pre', '', 'source console')
  const input = add(parent, 'input', '', 'picker')
  input.placeholder = 'Shell input'
  input.autocomplete = 'off'
  input.spellcheck = false
  input.autocapitalize = 'off'
  const controls = add(parent, 'div', '', 'device')
  let id = '',
    seq = 0,
    timer,
    reading = 0,
    sending = false
  async function run(op, text = '') {
    if (!parent.isConnected || document.hidden || sending) return
    const latest = ++reading
    clearTimeout(timer)
    sending = op !== 'read'
    const result = await request('terminal', { op, id, seq, input: text, tree })
    if (latest !== reading || !parent.isConnected) return
    sending = false
    if (!result.lines) {
      id = ''
      input.disabled = true
      controls.replaceChildren()
      if (result.status === 'different') {
        screen.textContent = 'Another shell is open in ' + result.label + '. Reconnect to close it before switching.'
        button(controls, 'Reconnect to existing shell', () => go(4))
        return
      }
      screen.textContent =
        result.status === 'closed' ? 'Shell closed' : 'Check shell status. Input may have been received.'
      button(controls, 'Reconnect', () => run('read'))
      button(controls, tree ? 'Open worktree shell' : 'Open shell', () => {
        if (window.confirm('Start an unrestricted shell as the host user?')) run('open')
      })
      return
    }
    if (!id) {
      controls.replaceChildren()
      for (const [name, key] of [
        ['Enter', '\r'],
        ['Ctrl C', '\x03'],
        ['Tab', '\t'],
        ['↑', '\x1b[A'],
        ['↓', '\x1b[B'],
        ['Esc', '\x1b'],
      ]) {
        button(controls, name, () => send(key))
      }
      button(
        controls,
        'Close shell',
        () => {
          if (window.confirm('End this shell?')) run('close')
        },
        'stop',
      )
    }
    info.textContent = 'Shell started in ' + result.label + ' · closes after 5 min disconnected'
    id = result.id
    seq = result.seq
    input.disabled = false
    screen.textContent = result.lines.join('\n').trimEnd()
    screen.scrollTop = screen.scrollHeight
    timer = setTimeout(() => run('read'), 850)
  }
  function send(key) {
    if (!id || sending) return
    const body = key === '\r' || key === '\t' ? input.value : ''
    if (body) input.value = ''
    run('input', body + key)
  }
  input.onkeydown = (event) => {
    if (event.key === 'Enter' && !event.isComposing) {
      event.preventDefault()
      send('\r')
    }
  }
  run('read')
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

globalThis.fleetWorkbench = { terminalView, projectCode, hostDirectory, previews, agentCard }
