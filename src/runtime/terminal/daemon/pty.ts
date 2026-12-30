import type { IPty } from '@lydell/node-pty'
import headless from '@xterm/headless'
import { loadPty } from '../../../terminal/pty.ts'
import type { Launch } from '../protocol.ts'
import { need } from '../../../governance/git.ts'
import fs from 'node:fs'

import { directory } from '../directory.ts'
export function launchShell({ cwd, directory: identity, shell, env }: Launch) {
  const pty = loadPty()
  need(
    fs.realpathSync(cwd) === cwd && directory(cwd) === identity && fs.statSync(cwd).isDirectory(),
    'Workspace changed',
  )
  return pty.spawn(shell, [], { cwd, env, name: 'xterm-256color', cols: 80, rows: 26 })
}

// The pinned Unix binding queues writes even if the child stops reading.
// There is no drain event on IPty. Refuse before enqueue on unknown bindings.
export function canWrite(child: IPty, bytes: number) {
  const stream = (child as IPty & { _writeStream?: { _writeQueue?: { buffer: Buffer }[] } })._writeStream
  const queue = stream?._writeQueue
  return (
    Array.isArray(queue) &&
    queue.length < 128 &&
    queue.reduce((total, task) => total + task.buffer.length, bytes) <= 65536
  )
}

// Independent shells only need the latest viewport. Keep no scrollback.
// Pause each source while its chunk is being parsed to bound the xterm queue.
export function viewport(child: IPty, failed: () => void) {
  const term = new headless.Terminal({
    allowProposedApi: true,
    cols: child.cols,
    rows: child.rows,
    scrollback: 0,
    logLevel: 'off',
  })
  let revision = 0,
    closed = false
  const write = (data: string) => {
    if (closed || !canWrite(child, Buffer.byteLength(data))) return false
    child.write(data)
    return true
  }
  term.onData((data) => {
    try {
      if (!write(data)) failed()
    } catch {
      failed()
    }
  })
  child.onExit(() => {
    closed = true
    term.dispose()
  })
  child.onData((data) => {
    if (closed) return
    try {
      child.pause()
      if (Buffer.byteLength(data) > 256 * 1024) return failed()
      term.write(data, () => {
        if (closed) return
        revision++
        try {
          child.resume()
        } catch {
          failed()
        }
      })
    } catch {
      failed()
    }
  })
  return {
    write,
    resize(cols: number, rows: number) {
      need(
        Number.isSafeInteger(cols) && cols >= 2 && cols <= 160 && Number.isSafeInteger(rows) && rows > 0 && rows <= 60,
        'Invalid terminal size',
      )
      child.resize(cols, rows)
      term.resize(cols, rows)
      revision++
    },
    snapshot() {
      const buffer = term.buffer.active
      const cell = buffer.getNullCell()
      const lines = Array.from({ length: term.rows }, (_, y) => {
        const row = buffer.getLine(buffer.viewportY + y)
        let line = ''
        for (let x = 0; row && x < term.cols; x++) {
          if (!row.getCell(x, cell) || !cell.getWidth()) continue
          line += cell.isInvisible() ? ' '.repeat(cell.getWidth()) : cell.getChars().slice(0, 8) || ' '
        }
        return line.trimEnd()
      })
      return { lines, revision }
    },
  }
}
