import { CURSOR_MARKER, parseKey, truncateToWidth } from '@earendil-works/pi-tui'
import headless, { type IBufferCell } from '@xterm/headless'
import type { IPty } from '@lydell/node-pty'

// Only paint xterm's cells. Never copy a child's raw control stream (OSC,
// cursor moves, screen clears, etc.) into the outer Fleet terminal.
function style(cell: IBufferCell) {
  if (cell.isAttributeDefault()) return ''
  const codes: number[] = []
  if (cell.isBold()) codes.push(1)
  if (cell.isDim()) codes.push(2)
  if (cell.isItalic()) codes.push(3)
  if (cell.isUnderline()) codes.push(4)
  if (cell.isInverse()) codes.push(7)
  if (cell.isStrikethrough()) codes.push(9)
  const color = (base: number, n: number, rgb: boolean) => {
    if (rgb) codes.push(base, 2, n >> 16, (n >> 8) & 255, n & 255)
    else codes.push(base, 5, n)
  }
  if (!cell.isFgDefault()) color(38, cell.getFgColor(), cell.isFgRGB())
  if (!cell.isBgDefault()) color(48, cell.getBgColor(), cell.isBgRGB())
  return codes.length ? '\x1b[' + codes.join(';') + 'm' : ''
}

/** One xterm screen per live PTY. Neither focus nor layout changes restart it. */
export function terminalScreen(
  child: IPty,
  redraw: () => void,
  guard?: { failed(): void; canWrite(bytes: number): boolean },
) {
  const term = new headless.Terminal({ allowProposedApi: true, cols: child.cols, rows: child.rows, scrollback: 3000 })
  let closed = false,
    cursor = true
  for (const final of ['h', 'l'])
    term.parser.registerCsiHandler({ prefix: '?', final }, (params) => {
      if (params.includes(25)) cursor = final === 'h'
      return false
    })
  term.onData((reply) => {
    if (closed) return
    try {
      if (guard && !guard.canWrite(Buffer.byteLength(reply))) return guard.failed()
      child.write(reply)
    } catch (error) {
      if (!guard) throw error
      guard.failed()
    }
  })
  child.onData((chunk) => {
    if (closed) return
    try {
      if (guard) {
        child.pause()
        if (Buffer.byteLength(chunk) > 256 * 1024) return guard.failed()
      }
      term.write(chunk, () => {
        if (closed) return
        redraw()
        if (guard)
          try {
            child.resume()
          } catch {
            guard.failed()
          }
      })
    } catch (error) {
      if (!guard) throw error
      guard.failed()
    }
  })
  child.onExit(() => {
    closed = true
    term.dispose()
  })
  function scroll(lines: number) {
    if (closed || term.buffer.active.type !== 'normal' || !term.buffer.active.baseY) return false
    term.scrollLines(lines)
    redraw()
    return true
  }
  return {
    scroll,
    stop() {
      if (!closed) child.kill()
    },
    input(raw: string) {
      if (closed) return
      const key = parseKey(raw),
        buffer = term.buffer.active
      if ((key === 'pageUp' || key === 'pageDown') && scroll((key === 'pageUp' ? -1 : 1) * Math.max(1, term.rows - 1)))
        return
      if (buffer.viewportY !== buffer.baseY) term.scrollToBottom()
      if (raw.startsWith('\x1b[200~') && raw.endsWith('\x1b[201~') && !term.modes.bracketedPasteMode)
        raw = raw.slice(6, -6)
      child.write(raw)
    },
    render(width: number, height: number, focused: boolean) {
      if (closed) return []
      const cols = Math.max(2, width),
        rows = Math.max(1, height)
      if (cols !== term.cols || rows !== term.rows) {
        term.resize(cols, rows)
        child.resize(cols, rows)
      }
      const buffer = term.buffer.active
      const cursorY = cursor && focused ? buffer.baseY + buffer.cursorY - buffer.viewportY : -1
      const cell = buffer.getNullCell()
      return Array.from({ length: rows }, (_, y) => {
        const line = buffer.getLine(buffer.viewportY + y)
        let text = '',
          previous = ''
        for (let x = 0; line && x < cols; x++) {
          if (y === cursorY && x === Math.min(buffer.cursorX, cols - 1)) text += CURSOR_MARKER
          if (!line.getCell(x, cell) || !cell.getWidth()) continue
          const next = style(cell)
          if (next !== previous) text += (previous ? '\x1b[0m' : '') + next
          previous = next
          text += cell.isInvisible() ? ' '.repeat(cell.getWidth()) : cell.getChars() || ' '
        }
        return truncateToWidth(text + (previous ? '\x1b[0m' : ''), width, '')
      })
    },
  }
}
