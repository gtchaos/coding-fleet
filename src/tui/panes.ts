import { stdout } from 'node:process'
import { HStack } from '@earendil-works/pi-tui'
import type { Run, Fields } from '../types.ts'
import { nativeSession } from '../agents/agents.ts'
import { shellPane } from './shell-pane.ts'
import { connectTerminal, independentTerminal, listPanes, type TerminalInfo } from '../runtime/rpc/client.ts'
import { panel, type Parts } from './chat.ts'
import { channel } from './thread.ts'
import { paint } from './theme.ts'

interface TerminalTarget {
  label: string
  description: string
  select(action: 'view' | 'stop'): void
}

interface Workspace {
  workspace: Parameters<typeof independentTerminal>[0]
  root: string
  tools: () => string[]
  state: () => { dir: string; snapshot: Run; tasks: Fields[]; index: number; chat: string }
  size: () => [number, number]
  notify: (message: unknown) => void
  refresh: () => void
  redraw: () => void
  blur: () => void
}

/** Pane keys outlive focus. Only standalone CLIs can outlive a switch to another Run. */
export function terminalPanes(ui: Workspace) {
  const terminals = new Map<string, ReturnType<typeof connectTerminal> & { task: string }>()
  // Worker panes use the managed channel key. Independent CLIs are keyed by @tool.
  let native = ''
  let shells: TerminalInfo[] = []
  let shell: ReturnType<typeof shellPane> | undefined
  const pane = () => shell ?? terminals.get(native)
  function blur() {
    shell?.detach()
    shell = undefined
    native = ''
  }
  const standalone = (key: string) => key.startsWith('@') && !key.startsWith('@fork:')
  const localPanes = () => [...terminals.keys()].filter((key) => key.startsWith('@'))
  let availablePanes = new Map<string, string>()
  let discovery = 0
  async function discover() {
    if (process.env.FLEET_ROLE || process.env.FLEET_TURN) return
    const id = ++discovery
    const { dir } = ui.state()
    const [list, inventory] = await Promise.all([
      listPanes(ui.root, dir),
      independentTerminal(ui.workspace, { op: 'list' }),
    ])
    if (id !== discovery || dir !== ui.state().dir) return
    shells = inventory.status === 'list' ? inventory.items : []
    const tools = ui.tools()
    availablePanes = new Map(
      list
        .filter((item) => item.name.startsWith('fork:') || tools.includes(item.name))
        .map((item) => ['@' + item.name, item.id]),
    )
    ui.redraw()
  }
  const workerSession = (row: Fields) => (row.type ? nativeSession(row.tool, row.transport) : undefined)
  const workerTarget = (row: Fields) => ({ cwd: ui.state().dir, name: row.task, attempt: row.attempt })
  function workerPane(row: Fields) {
    if (!row.interactive || !workerSession(row) || !row.attempt) return
    const owner = ui.state().snapshot.tasks.find((t) => t.id === row.task)?.attachment
    if (owner?.kind === 'pane' && owner.attempt === row.attempt) return owner.binding.reservationId
  }
  const localTarget = (name: string) => ({ cwd: name.startsWith('fork:') ? ui.state().dir : ui.root, name })
  function enterTerminal(tool?: string, expected?: string, attempt?: string) {
    const { tasks, index, chat } = ui.state()
    const row = tasks[index],
      key = tool ? '@' + tool : chat
    if (!terminals.has(key)) {
      if (!tool) {
        if (!workerSession(row)) throw Error('Use @tool for a new CLI or /attach for a saved session')
        if (row.interactive && !expected) {
          expected = workerPane(row)
          if (!expected) throw Error('Session already attached in another terminal')
        }
        if (chat !== channel(row) || !row.attempt || (!expected && row.gate) || row.state === 'done')
          throw Error('Select a confirmed, unfinished worker session')
      }
      const closed = (message: string) => {
        terminals.delete(key)
        if (native === key) {
          native = ''
          ui.blur()
        }
        ui.notify(message)
        ui.refresh()
      }
      const [cols, rows] = ui.size()
      const redraw = () => {
        if (native === key) ui.redraw()
      }
      const target = tool ? { ...localTarget(tool), attempt } : workerTarget(row)
      const screen = connectTerminal(target, cols, rows, closed, redraw, expected)
      terminals.set(key, { task: tool ?? row.task, ...screen })
    }
    blur()
    native = key
    ui.refresh()
    return terminals.get(key)!.admitted
  }
  function detachWorkers() {
    discovery++
    availablePanes.clear()
    shells = []
    if (shell) blur()
    for (const [key, screen] of terminals)
      if (!standalone(key)) {
        screen.detach()
        terminals.delete(key)
      }
  }

  function targets(openChat: (index: number) => void) {
    // Bind each choice to the original process. A terminal can exit while the picker is open.
    const targets = [...terminals].map<TerminalTarget>(([key, screen]) => ({
      label: '@' + screen.task,
      description: key.startsWith('@fork:') ? 'Isolated fork' : key.startsWith('@') ? 'Native CLI' : 'Worker terminal',
      select(action) {
        if (terminals.get(key) !== screen) throw Error('Terminal already closed')
        if (action === 'stop') return screen.stop()
        if (!key.startsWith('@')) {
          const next = ui.state().tasks.findIndex((row) => channel(row) === key)
          if (next >= 0) openChat(next)
        }
        native = key
      },
    }))
    for (const row of ui.state().tasks) {
      if (terminals.has(channel(row))) continue
      const address = workerPane(row)
      if (address)
        targets.push({
          label: '@' + row.task,
          description: 'Worker terminal · reconnect',
          select(action) {
            const next = ui.state().tasks.findIndex((t) => channel(t) === channel(row))
            if (next < 0) throw Error('Worker changed. Reopen the conversation.')
            if (action === 'stop') {
              // Close the original terminal without leaving the current conversation.
              const screen = connectTerminal(
                workerTarget(row),
                ...ui.size(),
                (message) => {
                  ui.notify(message)
                  ui.refresh()
                },
                () => {},
                address,
              )
              return screen.stop()
            }
            openChat(next)
            enterTerminal(undefined, address)
          },
        })
    }
    return targets
  }
  function detachedTargets() {
    const targets: TerminalTarget[] = []
    for (const [key, address] of availablePanes) {
      if (terminals.has(key)) continue
      targets.push({
        label: key,
        description: key.startsWith('@fork:') ? 'Isolated fork · reconnect' : 'Native CLI · reconnect',
        select(action) {
          enterTerminal(key.slice(1), address)
          if (action === 'stop') {
            native = ''
            terminals.get(key)?.stop()
          }
        },
      })
    }
    for (const item of shells) {
      const { terminalId, daemonEpoch, pid } = item
      targets.push({
        label: 'Shell ' + pid,
        description: 'Workspace shell · ' + item.state,
        select(action) {
          if (action === 'stop') {
            void independentTerminal(ui.workspace, { op: 'stop', terminalId, daemonEpoch })
              .then((result) => ui.notify('Shell ' + pid + ' · ' + result.status), ui.notify)
              .finally(ui.refresh)
            return
          }
          blur()
          shell = shellPane(ui.workspace, item, ui.redraw, (message) => {
            blur()
            ui.blur()
            ui.notify(message)
            ui.refresh()
          })
          ui.refresh()
        },
      })
    }
    return targets
  }

  function layout(parts: Parts, focused: () => boolean, chord: () => boolean) {
    const terminalPane = panel((width) => {
      const screen = pane()
      if (!screen) return []
      const keys =
        shell || native.startsWith('@')
          ? chord()
            ? 'A agents · F Fleet'
            : '^X F Fleet · ^X A agents'
          : chord()
            ? 'A agents · J chat · F Fleet'
            : '^X F Fleet · ^X A agents · ^X J chat'
      return [
        ...screen.render(width, Math.max(1, stdout.rows - 1), !focused()),
        paint(' ' + keys + (shell ? ' · ' : ' · Interactive @') + screen.task, 'muted'),
      ]
    })
    terminalPane.handleMouse = (event) => {
      if (event.type !== 'wheel' || !event.wheelDelta) return
      pane()?.scroll(event.wheelDelta)
      return { handled: true, render: false }
    }
    return new HStack([
      { component: parts.side, basis: parts.sideWidth, shrink: 0, visible: (v) => v.width >= parts.splitAt },
      { component: terminalPane, basis: 0, grow: 1 },
    ])
  }

  return {
    layout,
    targets,
    detachedTargets,
    detachWorkers,
    detachAll() {
      blur()
      discovery++
      for (const screen of terminals.values()) screen.detach()
      terminals.clear()
    },
    local: localPanes,
    workerAddress: workerPane,
    enter: enterTerminal,
    get active() {
      return shell ? '@shell' : native
    },
    get current() {
      return pane()
    },
    get size() {
      return terminals.size
    },
    has: (key: string) => terminals.has(key),
    blur,
    discover,
    address: (key: string) => availablePanes.get(key),
    standalone: () => localPanes().filter(standalone),
    workers: () => [...terminals].filter(([key]) => !standalone(key)).map(([, screen]) => '@' + screen.task),
    autoOpen(row: Fields) {
      if (terminals.has(channel(row))) return true
      const session = workerSession(row)
      if (!session || !row.attempt) return false
      return (
        row.interactive ||
        (session.autoOpen &&
          row.failure !== 'login_required' &&
          !row.gate &&
          ['passed', 'failed', 'interrupted', 'timed_out', 'no_output'].includes(row.state))
      )
    },
    rows(includeDetached: boolean) {
      const keys = localPanes()
      if (includeDetached) for (const key of availablePanes.keys()) if (!terminals.has(key)) keys.push(key)
      return keys.map((task) => ({
        task,
        tool: task.slice(1),
        model: terminals.has(task) ? 'Native CLI' : 'Reconnect',
        interactive: true,
        state: 'ready',
      }))
    },
  }
}
