import type { Fields } from '../types.ts'
import { need, text } from '../governance/git.ts'
import { prepareFeishu } from '../integrations/feishu.ts'
import { github } from '../integrations/github.ts'
import { read } from '../store/store.ts'
import { actor, askPermission } from './protocol.ts'

// An existing PR needs only a read-only lookup. Never enter the publication or merge flow.
export async function requestPrHelp(dir: string, target: string | undefined, a: Fields) {
  const s = read(dir),
    sender = actor(s)
  need(sender === 'user' || sender === 'leader', 'Only the user or leader can request PR help')
  need(a.notify === 'feishu' && text(a.mention), 'Use --notify=feishu --mention=ALIAS[,ALIAS...]')
  const aliases = a.mention.split(',').map((name) => name.trim())
  need(
    a.mention.length <= 200 &&
      aliases.every(
        (name) => /^[\p{L}\p{M}\p{N}_. -]+$/u.test(name) && !['all', 'none', 'default'].includes(name.toLowerCase()),
      ),
    'Choose named recipients only',
  )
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
  const message = prepareFeishu(aliases.join(','), row.title, row.url, request)
  if (typeof message === 'string') throw Error(message)
  const result = { url: row.url, request }
  if (sender === 'leader') {
    const attempt = s.leader.runs.at(-1).id
    const preview = 'Feishu group · @' + aliases.join(' @') + ' · ' + row.url + ' · ' + message.summary
    const answer = await askPermission(dir, 'leader', attempt, {
      title: preview,
      labels: ['Cancel', 'Send'],
      signal: AbortSignal.timeout(90000),
      key: 'pr-notify:' + number,
    })
    if (answer !== 'Send') return { ...result, feishu: answer === 'Cancel' ? 'cancelled' : 'not confirmed' }
    const current = lookup()
    need(
      ['url', 'title', 'headRefOid', 'baseRefName', 'headRefName', 'isDraft'].every((k) => current[k] === row[k]),
      'PR changed. Notification cancelled.',
    )
    const latest = read(dir)
    need(
      actor(latest) === 'leader' &&
        !latest.leader.userStopped &&
        latest.leader.runs.at(-1).id === attempt &&
        (target || latest.pr?.url === row.url),
      'Request expired. Notification cancelled.',
    )
  }
  return { ...result, feishu: await message.send() }
}
