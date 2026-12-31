import { truncateToWidth } from '@earendil-works/pi-tui'
import { setTimeout as delay } from 'node:timers/promises'
import { independentTerminal, type TerminalInfo } from '../runtime/rpc/client.ts'
import { clean } from './format.ts'

// A local view can only attach to the exact shell selected in /ps.
// Serialize input and frames so an uncertain write is never replayed.
export function shellPane(
  ws: Parameters<typeof independentTerminal>[0],
  target: TerminalInfo,
  redraw: () => void,
  closed: (message: unknown) => void,
) {
  const { terminalId, daemonEpoch, pid } = target
  const handle = { terminalId, daemonEpoch }
  let detached = false
  let cols = 80,
    rows = 26
  let lines: string[] = []
  const inputs: string[] = []
  let bytes = 0
  async function follow() {
    const view = await independentTerminal(ws, { op: 'attach', ...handle })
    if (view.status === 'busy') throw Error('Shell in use. Retry in ' + Math.ceil(view.retryMs / 1000) + 's')
    if (view.status !== 'attached') throw Error('Shell unavailable')
    const controller = { ...handle, controllerId: view.controllerId, generation: view.generation }
    let width = 0,
      height = 0,
      revision = -1,
      sequence = view.next
    try {
      while (!detached) {
        if (cols === width && rows === height && inputs.length) {
          const input = inputs.shift()!
          bytes -= Buffer.byteLength(input)
          const result = await independentTerminal(ws, { op: 'input', ...controller, sequence: sequence++, input })
          if (result.status !== 'accepted') throw Error('Shell input ' + result.status)
          continue
        }
        const resize = width !== cols || height !== rows
        width = cols
        height = rows
        const frame = await independentTerminal(
          ws,
          resize ? { op: 'resize', ...controller, cols: width, rows: height } : { op: 'read', ...controller },
        )
        if (frame.status !== 'screen') return
        if (revision !== frame.revision && !detached) {
          revision = frame.revision
          lines = frame.lines.map(clean)
          redraw()
        }
        if (!inputs.length && !detached) await delay(80)
      }
    } finally {
      await independentTerminal(ws, { op: 'detach', ...controller }).catch(() => {})
    }
  }
  void follow().then(
    () => {
      if (!detached) closed('Shell ' + pid + ' closed')
    },
    (error) => {
      if (!detached) closed(error)
    },
  )
  return {
    task: 'Shell ' + pid,
    detach() {
      detached = true
    },
    input(input: string) {
      const size = Buffer.byteLength(input)
      if (size > 4096 || bytes + size > 65536 || inputs.length >= 1024) {
        detached = true
        closed('Shell input limit reached. Reopen with /ps.')
        return
      }
      inputs.push(input)
      bytes += size
    },
    scroll: () => false,
    render(width: number, height: number) {
      cols = Math.max(2, Math.min(160, width))
      rows = Math.max(1, Math.min(60, height))
      return Array.from({ length: height }, (_, i) => truncateToWidth(lines[i] ?? '', width, ''))
    },
  }
}
