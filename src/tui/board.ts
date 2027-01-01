import { views } from './runtime.ts'
import {
  getKeybindings,
  HStack,
  getSelectPageIndex,
  ScrollView,
  VStack,
  wrapTextWithAnsi,
  type Input,
  type Component,
} from '@earendil-works/pi-tui'
import type { Fields, Run } from '../types.ts'
import { panel, tint } from './chat.ts'
import { commandHelp } from './commands.ts'
import { teamHelp as teamKeys } from './keyboard.ts'
import { clean, fit, format, prLink, prSummary, roster } from './format.ts'
import { paint, type Role } from './theme.ts'
import { channel, outcome, thread } from './thread.ts'
import { sidebarMin, sideWidth } from './sidebar.ts'
import { usageHistory } from './usage-history.ts'
import { usageView } from './usage.ts'
import { nextLabel } from './words.ts'

export interface View extends Fields {
  tasks: Fields[]
}
interface BoardState {
  dir: string
  data: View
  snapshot: Run
  index: number
  unread: ReadonlyMap<string, string>
  notice: string
  confirm: string
  input?: { field: Input }
  sidebar?: Component
  rows: number
}

function confirmation(action: string, row: Fields) {
  const account = action === 'resume' && row.failure === 'login_required' ? 'Same account? ' : ''
  return account + action + ' ' + row.task + '? y confirm / n cancel'
}

const attention = (row: Fields) => row.attention
const describe = (m: Fields) => m.body + (m.options?.length ? ' [' + m.options.join(' / ') + ']' : '')

/** The roster keeps selection visible. Pi owns scrolling and reflow inside a detail page. */
export function teamBoard(
  cmd: string,
  state: () => BoardState,
  handleInput: (raw: string) => void,
  loadOutput: (patch: boolean, name: string) => Promise<string>,
  redraw: () => void,
) {
  let folded = false,
    top = 0,
    shown = 1
  let page: Component | undefined, scroll: ScrollView | undefined
  let resume: number | undefined
  const details = new Map<string, ScrollView>()
  const colors: Record<string, Role> = {
    running: 'accent',
    native: 'accent',
    done: 'ok',
    passed: 'ok',
    pass: 'ok',
    failed: 'bad',
    fail: 'bad',
    verification_failed: 'bad',
    interrupted: 'warn',
    stale: 'warn',
    blocked: 'warn',
    input_required: 'warn',
    timed_out: 'warn',
  }
  // Each view's keys. Help shows the view it was opened from first.
  const chatHelp =
    cmd === 'tui'
      ? [
          'Chat',
          'Enter       Send · Shift+Enter or Ctrl+J new line · / commands',
          'Esc         Interrupt the leader · back to the leader from a worker',
          'Ctrl+C      Clear the draft, interrupt, then press again to quit',
          'Ctrl+D      Quit · agents keep working',
          '!command    Run locally · Ctrl+C interrupt · Ctrl+R history',
          'F2          View Needs You or active agents when shown',
          'Ctrl+X A    Focus Command Center · ? actions · → or Esc returns to chat',
          'Ctrl+X W    Switch workspaces with a draft',
          'Ctrl+X J    Worker terminal / chat · Ctrl+X F Fleet',
          '@agent      Open a teammate or installed CLI · add a message to assign work',
          '←           Focus Command Center at an empty prompt',
          'Alt+←/→     Switch agents with an empty prompt',
          'Tab         Queue a message during a turn',
          'Ctrl+R      Search prompt history',
          'Ctrl+T      Transcript · F3 find · F4 activity',
          'PgUp PgDn   Scroll · ↑↓ recall what you sent before',
        ]
      : []
  const teamHelp = ['Team', ...teamKeys(cmd === 'tui')]
  function titleLines(data: View, w: number, rows: number, spacious: boolean) {
    const title = 'CODING FLEET  /  ' + data.run
    const lines = [paint(fit(title + '   ' + nextLabel(data.progress.nextAction), w), 'strong')]
    if (spacious) {
      const pending = data.tasks.filter(attention)
      const tasks = data.tasks.filter((t) => t.type)
      const counts = data.tasks.filter((t) => t.reportedTokens != null)
      const sum = counts.reduce((n, t) => n + t.reportedTokens, 0)
      const tokens = counts.length ? sum.toLocaleString('en-US') + (data.tasks.some((t) => t.partial) ? '+' : '') : '?'
      const stats = [
        ...(pending.length ? ['Needs You ' + pending.length + ' (!)'] : []),
        tasks.filter((t) => t.state === 'done').length + '/' + tasks.length + ' done',
        data.progress.running.length + ' active',
        tokens + ' tokens',
      ]
      while (stats.length > 1 && stats.join('  ·  ').length > w) stats.pop()
      lines.push(fit(stats.join('  ·  '), w))
    }
    if (data.pr && rows >= 9) {
      const label = prSummary(data.pr) + (cmd === 'tui' && !page ? ' · p open · u refresh' : '') + '  ' + data.pr.url
      lines.push(prLink(data.pr, fit(label, w).trimEnd()))
    }
    return lines
  }

  const table: Component = {
    ...panel((width) => {
      const { rows, data, index, snapshot, input, notice, confirm, unread } = state()
      const w = Math.max(1, width - 1),
        row = data.tasks[index]
      const spacious = rows >= 12
      const screen = titleLines(data, w, rows, spacious)
      const rule = () => paint('─'.repeat(w), 'muted')
      const h = Math.max(1, rows - screen.length - (spacious ? 6 : 4))
      const split = spacious && w >= 109
      const tree = data.tasks[0].task === 'leader'
      const prefix = tree ? 6 : 4
      const left = split ? Math.max(47, Math.floor(w * 0.42)) : w
      const list = folded ? { ...data, tasks: data.tasks.slice(0, 1) } : data
      const [, header, ...lines] = roster(list, Math.max(0, left - prefix), (key, cell, t) => {
        const role = key === 'task' && t === row ? 'selected' : key === 'state' ? colors[t.state] : undefined
        const value = cell.trimEnd()
        return role ? paint(value, role) + cell.slice(value.length) : cell
      })
      // Move the window only when the selection leaves it, so one step up does not shift every row.
      shown = h
      top = Math.max(0, Math.min(Math.max(top, index - h + 1), index, list.tasks.length - h))
      const start = top
      if (spacious) screen.push(rule())
      const last = thread(snapshot.mail ?? [], row.task).at(-1)
      const hint = attention(row) || row.error
      const result = outcome(snapshot, row.task, data.head, true)
      const info = row.vendor + '  ' + row.model + ' / ' + row.effort
      const summary = hint || result.join(' · ') || row.note || (last && describe(last)) || row.goal
      const activity = split ? (views.rowDetail(row)?.lines ?? []).slice(row.state === 'running' ? -6 : -3) : []
      const detail = [row.task + ' · ' + row.state, ...(hint ? [hint] : []), ...result, row.goal, ...activity]
      if (row.commit) detail.push('Commit · ' + row.commit)
      const preview = split ? detail.flatMap((line) => wrapTextWithAnsi(clean(line), w - left - 3)) : []
      const side = (i: number) => (split ? paint(' │ ', 'muted') + fit(preview[i] ?? '', w - left - 3) : '')
      screen.push(paint(' '.repeat(prefix) + header, 'strong') + side(0))
      for (let i = 0; i < h; i++) {
        const n = start + i,
          t = list.tasks[n]
        const marker = (t && attention(t) ? '!' : ' ') + (t && unread.has(t.task) ? '•' : ' ')
        const branch = !tree ? '' : folded ? '▸ ' : n === 0 ? '  ' : n === lines.length - 1 ? '└─' : '├─'
        const line = t ? (n === index ? '› ' : '  ') + marker + branch + lines[n] : ' '.repeat(left)
        screen.push(line + side(i + 1))
      }
      if (spacious) screen.push(rule())
      screen.push(
        fit(row.task + '  ·  ' + (split ? row.note || last?.body || row.state : summary), w),
        fit(info + (w >= 72 ? '   Session ' + (row.session ?? '?') : ''), w),
      )
      // Say where the selection is once the roster no longer fits on the screen.
      const place =
        !folded && data.tasks.length > shown && w >= (row.gate ? 90 : 80)
          ? index + 1 + '/' + data.tasks.length + '  '
          : ''
      const keys =
        w < (row.gate ? 60 : 49)
          ? cmd === 'watch'
            ? 'Enter details  ? help  q quit'
            : 'm chat  ? help  q quit'
          : place +
            '↑↓ select  Enter details  ' +
            (cmd === 'watch' ? '' : 'm chat  ') +
            (w >= (row.gate ? 80 : 70) ? 'l log  d diff  ' : '') +
            '? help  q quit'
      while (screen.length < rows - 1) screen.push('')
      screen.length = Math.max(0, rows - 1)
      screen.push(
        input
          ? input.field.render(w)[0]
          : paint(
              fit(
                confirm
                  ? confirmation(confirm, row)
                  : notice || (!page && row.gate && cmd === 'tui' ? 'g decide  ' : '') + keys,
                w,
              ),
              notice || confirm ? 'warn' : 'strong',
            ),
      )
      return screen
    }),
    get capturesViewportInput() {
      return !page
    },
    handleInput,
  }

  let usage: ReturnType<typeof usageHistory> | undefined
  let content: string | ReturnType<typeof usageView> = '',
    patch = false
  let loading = false
  function show(text: typeof content, key?: string, isPatch = false) {
    loading = false
    content = text
    patch = isPatch
    scroll =
      (key && details.get(key)) ||
      new ScrollView(
        panel((width) =>
          (typeof content === 'string' ? content.split('\n').map(clean) : content(width).split('\n'))
            .flatMap((line) => wrapTextWithAnsi(line, width))
            .map((line) => (patch ? tint(line) : line)),
        ),
        { primary: true, scrollbar: 'hidden' },
      )
    if (key) details.set(key, scroll)
    const { sidebar } = state()
    const view = new VStack([
      {
        component: panel((width) => {
          const { data, rows } = state()
          return usage ? [usage.title(width)] : titleLines(data, width, rows, false)
        }),
      },
      { component: scroll, basis: 0, grow: 1 },
      {
        component: panel((width) => {
          const { input, confirm, data, index } = state()
          if (input) return input.field.render(width)
          if (confirm) return [paint(fit(confirmation(confirm, data.tasks[index]), width), 'warn')]
          if (loading) return [paint('Esc back   q quit', 'strong')]
          return [paint(usage?.hint() ?? 'Esc back   ↑↓ scroll   q quit', 'strong')]
        }),
      },
    ])
    page = sidebar
      ? new HStack([
          { component: sidebar, basis: sideWidth, shrink: 0, visible: (v) => v.width >= sidebarMin },
          { component: view, basis: 0, grow: 1 },
        ])
      : view
  }
  return {
    get root() {
      return page ?? table
    },
    get focus() {
      return table
    },
    get reading() {
      return !!page
    },
    get folded() {
      return folded
    },
    expand() {
      folded = false
    },
    toggle() {
      folded = !folded
    },
    reset() {
      folded = false
      top = 0
      details.clear()
      this.close()
    },
    close() {
      const from = resume
      usage = undefined
      resume = page = scroll = undefined
      content = ''
      return from
    },
    navigate(raw: string, key: string) {
      const { index, data } = state()
      if (usage?.handle(key)) {
        scroll?.invalidate()
        scroll?.scrollToStart()
        return index
      }
      const count = folded ? 1 : data.tasks.length
      // Pi handles viewport paging and search on detail pages, selection paging on the roster.
      if (!scroll) {
        const next = getSelectPageIndex(getKeybindings(), raw, index, count, Math.max(1, shown - 1))
        if (next !== undefined) return next
      }
      if (key === 'home' || key === 'end') {
        if (!scroll) return key === 'home' ? 0 : count - 1
        if (key === 'home') scroll.scrollToStart()
        else scroll.scrollToEnd()
        return index
      }
      const up = key === 'up' || key === 'k'
      if (!up && key !== 'down' && key !== 'j') return
      const delta = up ? -1 : 1
      if (!scroll) return Math.max(0, Math.min(count - 1, index + delta))
      scroll.scrollBy(delta)
      return index
    },
    usage(load: Parameters<typeof usageHistory>[0], redraw: () => void) {
      const { data, index } = state()
      const now = Date.now()
      const overview = usageView(
        data.tasks.map((row) => ({
          row,
          ...views.rowDetail(row)?.usage,
          limits: views.rowDetail(row)?.usage.limits ?? [],
        })),
        now,
      )
      usage = usageHistory(load, now, redraw)
      show((width) => usage?.render(width) ?? overview(width))
      resume = index
    },
    commands(index: number) {
      resume = index
      show(['Commands', ...commandHelp(), '', ...chatHelp].join('\n'))
    },
    centerHelp(actions: string[]) {
      show(
        [
          'Command Center',
          '↑↓ preview · Enter open / expand · → or Esc back',
          'Tab / Shift+Tab cycle filters · Ctrl+G group by status / agent',
          'Home / End jump',
          '',
          ...actions,
        ].join('\n'),
      )
    },
    decision(question: string, choices: string[]) {
      show(
        [
          question,
          '',
          ...choices.map((option, i) => i + 1 + ' ' + option),
          '',
          'Type an answer or option number · Esc cancel',
        ].join('\n'),
      )
    },
    help() {
      show([...teamHelp, '', ...chatHelp].join('\n'))
    },
    inbox() {
      const messages = (state().snapshot.mail ?? []).map(
        (m) => m.from + ' → ' + m.to + '  ' + describe(m) + '  [' + m.type + ' · ' + m.status + ']',
      )
      show(messages.reverse().join('\n') || '(no messages)')
    },
    details() {
      const { data, snapshot, index } = state(),
        row = data.tasks[index]
      const key = channel(row) + ':' + (row.task === 'review' ? snapshot.audits.at(-1)?.id : row.attempt)
      show([...outcome(snapshot, row.task, data.head), format(row)].join('\n'), key)
    },
    output(patch: boolean, returnToChat?: number, member?: string) {
      const { data, index } = state()
      show('Loading…', undefined, patch)
      loading = true
      resume = returnToChat
      const pending = page
      void loadOutput(patch, member ?? data.tasks[index].task)
        .then(
          (text) => format(text) || '(empty)',
          (error) => clean(error),
        )
        .then((text) => {
          if (page !== pending) return
          content = text
          loading = false
          scroll?.invalidate()
          redraw()
        })
    },
  }
}
