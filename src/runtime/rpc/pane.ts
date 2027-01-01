import { sessionChannel } from './session.ts'
import { callRuntime } from './client.ts'
import type { PaneCommand, PaneSize, PaneFrame } from '../terminal/native.ts'
import type { PaneTarget } from '../orchestration/panes.ts'

export async function listPanes(root: string, dir: string) {
  const { value } = await callRuntime({ method: 'paneList', root, dir, env: process.env })
  return value as { name: string; id: string }[]
}
export function connectTerminal(
  target: PaneTarget,
  cols: number,
  rows: number,
  closed: (message: string) => void,
  redraw: () => void,
  expected?: string,
) {
  let size: PaneSize = [cols, rows, true]
  let frame: Pick<PaneFrame, 'lines' | 'cols'> | undefined
  let detached = false,
    ready = false
  const queued: string[] = []
  let bytes = 0
  let reason = '@' + target.name + ' · terminal disconnected'
  const stream = sessionChannel({ method: 'paneStream', target, size, expected, env: process.env }, (event) => {
    if (event.closed) reason = event.closed
    else if (!detached) {
      frame = { lines: event.lines, cols: event.cols }
      redraw()
    }
  })
  void stream.admitted.then(() => {
    ready = true
    stream.send(JSON.stringify({ size: [cols, rows, true] }))
    for (const line of queued) stream.send(line)
    queued.length = 0
  })
  void stream.done
    .catch((error) => {
      reason = error.message
    })
    .finally(() => {
      if (!detached) closed(reason)
    })
  function tell(command: PaneCommand) {
    if (detached) return
    const line = JSON.stringify(command)
    if (ready) return stream.send(line)
    bytes += Buffer.byteLength(line)
    if (bytes > 256 * 1024) {
      reason = 'Native terminal input full'
      stream.detach()
      return
    }
    queued.push(line)
  }
  return {
    admitted: stream.admitted.then(() => stream.ready),
    detach() {
      detached = true
      stream.detach()
    },
    input(input: string) {
      tell({ input })
    },
    scroll(scroll: number) {
      tell({ scroll })
      return true
    },
    stop() {
      tell({ stop: true })
    },
    render(width: number, height: number, focused: boolean) {
      if (width !== size[0] || height !== size[1] || focused !== size[2]) {
        size = [width, height, focused]
        tell({ size })
      }
      return frame?.cols === width && frame.lines.length === height ? frame.lines : Array<string>(height).fill('')
    },
  }
}
