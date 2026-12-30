import { basename } from 'node:path'
import { randomUUID } from 'node:crypto'
import { stripVTControlCharacters } from 'node:util'
import { loadPty } from '../terminal/pty.ts'
import { terminalScreen } from '../terminal/screen.ts'
import { cleanEnv } from '../agents/stream.ts'
import { need } from '../governance/git.ts'
import { workspace } from '../store/workspace.ts'
import { trees } from './projects.ts'
import type { Fields } from '../types.ts'

// A separate, explicitly privileged shell. Never attach to a managed agent.
export function shells(
  ws: ReturnType<typeof workspace>,
  track?: (id: string, open: boolean) => void,
  blocked = () => false,
) {
  let closed = false
  const sessions = new Map<
    string,
    {
      tree: string
      label: string
      id: string
      seq: number
      last: number
      closing: boolean
      stop: () => Promise<void>
      screen: ReturnType<typeof terminalScreen>
    }
  >()
  function stop(device: string) {
    return sessions.get(device)?.stop()
  }
  return {
    stop,
    close() {
      closed = true
      for (const device of sessions.keys()) stop(device)
    },
    async terminal(device: string, a: Fields, authorized: () => boolean) {
      need(!closed && authorized(), 'Terminal unavailable')
      const { op, id, input, seq, tree } = a
      let session = sessions.get(device)
      if (op === 'open' && !session) {
        const target = tree ? (await trees(ws)).find((row) => row.id === tree) : undefined
        const root = tree ? target?.root : ws.root
        need(
          !closed && !blocked() && root && workspace(root).home === ws.home && authorized() && !sessions.has(device),
          'Workspace changed',
        )
        const child = loadPty().spawn(process.env.SHELL || '/bin/sh', [], {
          cwd: root,
          env: cleanEnv(),
          name: 'xterm-256color',
          cols: 80,
          rows: 26,
        })
        const screen = terminalScreen(child, () => {})
        const token = randomUUID()
        track?.(token, true)
        const timer = setInterval(() => {
          const live = sessions.get(device)
          if (live?.id !== token || !authorized() || Date.now() - live.last > 300000) {
            clearInterval(timer)
            if (live?.id === token) stop(device)
          }
        }, 1500)
        const exited = Promise.withResolvers<void>()
        let force: NodeJS.Timeout | undefined
        child.onExit(() => {
          clearTimeout(force)
          exited.resolve()
          track?.(token, false)
          clearInterval(timer)
          if (sessions.get(device)?.id === token) sessions.delete(device)
        })
        session = {
          tree: tree || '',
          label: target ? target.branch + ' · ' + target.name : basename(root),
          screen,
          id: token,
          seq: 0,
          last: Date.now(),
          closing: false,
          stop() {
            if (!this.closing) {
              this.closing = true
              clearInterval(timer)
              screen.stop()
              force = setTimeout(() => child.kill('SIGKILL'), 1500)
            }
            return exited.promise
          },
        }
        sessions.set(device, session)
      }
      if (session && tree && session.tree !== tree) return { status: 'different', label: session.label }
      if (session?.closing) {
        await session.stop()
        return { status: 'closed' }
      }
      if (!session && op === 'read') return { status: 'closed' }
      need(session && (op === 'open' || (op === 'read' && !id) || session.id === id), 'Terminal changed')
      if (op === 'close') {
        await stop(device)
        return { status: 'closed' }
      }
      if (op === 'input') {
        need(
          seq === session.seq && typeof input === 'string' && input.length > 0 && input.length <= 4000,
          'Stale input',
        )
        session.seq++
        session.screen.input(input)
      } else need(op === 'read' || op === 'open', 'Unknown action')
      session.last = Date.now()
      const lines = session.screen.render(80, 26, false).map((line) => stripVTControlCharacters(line).trimEnd())
      return { label: session.label, id: session.id, seq: session.seq, lines }
    },
  }
}
