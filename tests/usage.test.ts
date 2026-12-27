import { save as saveRun } from '../src/store/store.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { visibleWidth } from '@earendil-works/pi-tui'
import { repo } from './helpers.ts'
import { workspaceUsage } from '../src/store/usage.ts'
import { usageHistory } from '../src/tui/usage-history.ts'

test('/usage reads saved attempts once per visit and sees changes on reopening', (t) => {
  const { tmp } = repo(t)
  const ws = { root: tmp, home: tmp, repository: false }
  const date = (day: number) => new Date(2026, 2, day, 0, 5).toISOString()
  const agent = { tool: 'codex', model: 'default' }
  const attempt = { agent, actual: 'gpt', startedAt: date(10), tokens: 300 }
  const state = { updated: date(10), tasks: [], audits: [], leader: { agent, runs: [attempt] } }
  function save(name: string, fields: object) {
    const dir = path.join(tmp, name)
    saveRun(dir, { ...state, name, ...fields })
  }
  save('alpha', {
    tasks: [
      {
        id: 'api',
        state: 'pending',
        after: [],
        type: 'implement',
        runs: [
          { id: 'a', ...attempt, startedAt: date(8), tokens: 0 },
          { id: 'b', ...attempt, actual: '\x1b[2Jmalicious', tokens: 100 },
          { id: 'c', ...attempt, evidence: 'mismatch' },
          { id: 'd' },
        ],
      },
    ],
    audits: [{ id: 'review', startedAt: date(9), run: { agent: { tool: 'native' }, tokens: 50 } }],
  })
  save('beta', {
    leader: {
      agent,
      runs: [
        { agent, startedAt: date(3), tokens: 700 },
        { agent, startedAt: date(4), tokens: 60 },
      ],
    },
  })
  save('broken', { audits: null })
  let reads = 0
  const open = () =>
    usageHistory(
      () => {
        reads++
        return workspaceUsage(ws)
      },
      Date.parse(date(10)),
    )
  let page = open()
  function show(key: string, width = 80) {
    page.handle(key)
    const text = page.render(width)!
    assert.doesNotMatch(text, /\x1b\[2J/)
    return stripVTControlCharacters(text)
  }
  assert.equal(page.render(80), undefined)
  assert.equal(reads, 0)
  const stats = show('tab')
  assert.match(stats, /7d · 510 recorded tokens/)
  assert.match(stats, /3 skipped/)
  assert.match(stats, /03-10 · 400 tokens/)
  assert.match(show('left'), /03-09 · 50 tokens/)
  assert.match(show('g'), /~default/)
  assert.match(show('g'), /Review.*50/)
  assert.match(show('g'), /alpha.*450/)
  const narrow = show('r', 32)
  assert.match(narrow, /30d · 1,210 recorded tokens/)
  assert.ok(
    narrow
      .split('\n')
      .filter((l) => l.includes('│'))
      .every((l) => visibleWidth(l) <= 32),
  )
  assert.match(show('3'), /4 active days · 2 Runs/)
  assert.match(show('r'), /03-04 → 2026-03-10/)
  save('gamma', {})
  assert.match(show('2'), /1,210 recorded tokens/)
  assert.equal(reads, 1)
  page = open()
  assert.equal(page.render(80), undefined)
  assert.equal(reads, 1)
  assert.match(show('2'), /810 recorded tokens/)
  assert.equal(reads, 2)
})

test('/usage history failure leaves Overview available', () => {
  const page = usageHistory(() => {
    throw Error('private')
  })
  page.handle('2')
  assert.equal(page.render(60), 'Cannot read workspace history. Reopen /usage to retry.')
  page.handle('shift+tab')
  assert.equal(page.render(60), undefined)
})
