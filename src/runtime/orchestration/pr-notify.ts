import { exited, stopRequested } from '../../agents/agents.ts'
import type { Fields } from '../../types.ts'
import { need, text } from '../../governance/git.ts'
import { beginDelivery, finishDelivery } from '../../store/notifications.ts'
import { prepareGroup, validAlias } from '../../integrations/pr-message.ts'
import { prepareLocalNotice } from './notify.ts'
import { github } from '../../integrations/github.ts'
import { read } from '../../store/store.ts'
import { actor, askPermission } from './protocol.ts'

// An existing PR needs only a read-only lookup. Never enter the publication or merge flow.
export async function requestPrHelp(dir: string, target: string | undefined, a: Fields) {
  const s = read(dir),
    sender = actor(s)
  need(sender === 'user' || sender === 'leader', 'Only the user or leader can request PR help')
  const channel: string = a.channel
  const local = channel === 'desktop' || channel === 'command'
  need(
    local ? a.mention === undefined : text(a.mention),
    local ? 'Local reminders cannot mention a colleague' : 'Use --mention=ALIAS[,ALIAS...]',
  )
  const aliases: string[] = a.mention?.split(',').map((name: string) => name.trim()) ?? []
  need((a.mention?.length ?? 0) <= 200 && aliases.every(validAlias), 'Choose named recipients only')
  const request = a.request ?? 'review'
  need(request === 'review' || request === 'merge', 'Use --request=review or --request=merge')

  const ref = target ?? s.pr?.url
  need(text(ref), 'Specify a PR number or URL. This Run has no linked PR.')
  const client = github(s.root, s.ref ?? '')
  const prefix = 'https://github.com/' + client.repo + '/pull/'
  const id = ref.toLowerCase().startsWith(prefix) ? ref.slice(prefix.length).replace(/\/$/, '') : ref.replace(/^#/, '')
  const number = Number(id)
  need(/^[1-9]\d*$/.test(id) && Number.isSafeInteger(number), 'Expected a PR number or URL in ' + client.repo)
  function lookup() {
    const row = client.lookup(number)
    need(
      row?.number === number &&
        row.url?.toLowerCase() === prefix + number &&
        row.state === 'OPEN' &&
        text(row.title) &&
        text(row.headRefOid),
      'Expected an open PR in ' + client.repo,
    )
    if (!target)
      need(
        s.pr &&
          s.pr.repo === client.repo &&
          s.pr.number === number &&
          s.pr.branch === row.headRefName &&
          s.pr.base === row.baseRefName &&
          s.pr.head === row.headRefOid,
        'Linked PR changed. Refresh fleet pr first.',
      )
    if (request === 'merge') need(row.isDraft === false, 'Cannot request a merge for a draft PR')
    return row
  }
  const row = lookup()
  const title = row.title
    .replaceAll('&', '＆')
    .replaceAll('<', '＜')
    .replaceAll('>', '＞')
    .replaceAll('@', '＠')
    .replace(/[\u202a-\u202e\u2066-\u2069]/g, ' ')
  const summary = (request === 'merge' ? 'Please merge this PR if ready: ' : 'PR review requested: ') + title
  const send = local
    ? prepareLocalNotice(channel, { title: summary, body: row.url }, s)
    : prepareGroup(channel, aliases, summary + '\n' + row.url)
  const result = { url: row.url, request, channel }
  const attempt = sender === 'leader' ? s.leader?.attempts.at(-1)?.id : undefined
  if (sender === 'leader') {
    need(attempt, 'Leader changed')
    const preview = [channel, ...aliases.map((name) => '@' + name), row.url, summary].join(' · ')
    const answer = await askPermission(dir, 'leader', attempt, {
      title: preview,
      labels: ['Cancel', 'Send'],
      signal: AbortSignal.timeout(90000),
      key: 'pr-notify:' + number,
    })
    if (answer !== 'Send') return { ...result, notification: answer === 'Cancel' ? 'cancelled' : 'not confirmed' }
    const current = lookup()
    need(
      ['url', 'title', 'headRefOid', 'baseRefName', 'headRefName', 'isDraft'].every((k) => current[k] === row[k]),
      'PR changed. Notification cancelled.',
    )
  }
  const receipt = beginDelivery(channel, 'PR #' + number + ' ' + request, () => {
    if (sender !== 'leader') return
    const latest = read(dir)
    const active = latest.leader?.attempts.at(-1)
    need(
      actor(latest) === 'leader' &&
        latest.leader &&
        !latest.leader.userStopped &&
        active &&
        active.id === attempt &&
        !stopRequested(active) &&
        !exited(active) &&
        (target || latest.pr?.url === row.url),
      'Request expired. Notification cancelled.',
    )
  })
  const notification = await send()
  finishDelivery(receipt, notification)
  return { ...result, notification }
}
