function projectCode(root) {
  const picker = add(root, 'select', '', 'picker')
  picker.setAttribute('aria-label', 'Compare changes')
  add(picker, 'option', 'Workspace · uncommitted changes').value = ''
  for (const run of data.snapshot.runs) add(picker, 'option', run.title).value = run.id
  const panel = add(root, 'section', '', 'device')
  let seq = 0
  async function load() {
    const runId = picker.value
    const pending = ++seq
    panel.replaceChildren()
    add(panel, 'p', 'Reading repository…')
    const state = await request('repository', { kind: 'summary', runId, head: '', path: '' })
    if (!panel.isConnected || pending !== seq) return
    panel.replaceChildren()
    button(panel, 'Refresh', load)
    if (!state.head) {
      add(panel, 'p', 'No Git plan available, or repository changed.')
      return
    }
    const { target, pr, head } = state
    add(panel, 'h2', head.slice(0, 12) + (state.audit ? ' · Audit ' + state.audit : ''))
    if (target) {
      add(panel, 'p', target.repo + ' · ' + target.branch + ' → ' + target.base)
      if (pr) {
        const link = add(panel, 'a', 'Review #' + pr.number + ' on GitHub ↗')
        link.href = 'https://github.com/' + target.repo + '/pull/' + pr.number + '/files'
        link.target = '_blank'
        link.rel = 'noopener noreferrer'
        add(panel, 'p', [pr.state, pr.review, pr.ci, pr.head !== head ? 'Outdated' : ''].filter(Boolean).join(' · '))
      }
      if (data.allow.includes('publish') && state.audit === 'pass' && !state.truncated && pr?.state !== 'MERGED') {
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
    add(panel, 'h2', 'Changes')
    const diff = add(panel, 'pre', '', 'source')
    for (const line of (state.diff || 'No changes').split('\n'))
      add(diff, 'span', line + '\n', line.startsWith('+') ? 'plus' : line.startsWith('-') ? 'minus' : '')
    if (state.truncated) add(panel, 'p', 'Partial diff. Review the complete change on the host.')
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
          const result = await request('repository', { kind: 'file', runId, head, path })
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
  picker.onchange = load
  load()
}
