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
export function shells(ws: ReturnType<typeof workspace>) {
  const sessions = new Map<
    string,
    { id: string; seq: number; last: number; stop: () => void; screen: ReturnType<typeof terminalScreen> }
  >()
  function stop(device: string) {
    sessions.get(device)?.stop()
    sessions.delete(device)
  }
  return {
    stop,
    close() {
      for (const device of sessions.keys()) stop(device)
    },
    async terminal(device: string, a: Fields, authorized: () => boolean) {
      const { op, id, input, seq, tree } = a
      let session = sessions.get(device)
      if (op === 'open' && !session) {
        const root = tree ? (await trees(ws)).find((row) => row.id === tree)?.root : ws.root
        need(root && workspace(root).home === ws.home && authorized() && !sessions.has(device), 'Workspace changed')
        const child = loadPty().spawn(process.env.SHELL || '/bin/sh', [], {
          cwd: root,
          env: cleanEnv(),
          name: 'xterm-256color',
          cols: 80,
          rows: 26,
        })
        const screen = terminalScreen(child, () => {})
        const token = randomUUID()
        const timer = setInterval(() => {
          const live = sessions.get(device)
          if (live?.id !== token || !authorized() || Date.now() - live.last > 300000) {
            clearInterval(timer)
            if (live?.id === token) stop(device)
          }
        }, 1500)
        child.onExit(() => {
          clearInterval(timer)
          if (sessions.get(device)?.id === token) sessions.delete(device)
        })
        session = {
          screen,
          id: token,
          seq: 0,
          last: Date.now(),
          stop() {
            clearInterval(timer)
            screen.stop()
          },
        }
        sessions.set(device, session)
      }
      if (!session && op === 'read') return { status: 'closed' }
      need(session && (op === 'open' || (op === 'read' && !id) || session.id === id), 'Terminal changed')
      if (op === 'close') {
        stop(device)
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
      return { id: session.id, seq: session.seq, lines }
    },
  }
}
