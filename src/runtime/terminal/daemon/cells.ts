import type { Terminal } from '@xterm/headless'
import { deflateRawSync, inflateRawSync } from 'node:zlib'

type Line = { _data: Uint32Array }

// The pinned xterm 5.5 stores three words per cell. Only park the cell
// arrays of a quiescent screen. Keep the parser, split escape sequences,
// modes, cursor and extended attributes intact. Never replay PTY output.
export function compactCells(term: Terminal) {
  const rows: Line[] = []
  const words = term.cols * 3
  for (const buffer of [term.buffer.normal, term.buffer.alternate]) {
    for (let i = 0; i < buffer.length; i++) {
      const line = (buffer.getLine(i) as { _line?: Line } | undefined)?._line
      if (
        !(line?._data instanceof Uint32Array) ||
        line._data.length !== words ||
        !Object.getOwnPropertyDescriptor(line, '_data')?.writable
      )
        return
      rows.push(line)
    }
  }
  const cells = new Uint32Array(words * rows.length)
  for (const [index, line] of rows.entries()) cells.set(line._data, index * words)
  const packed = deflateRawSync(cells, { level: 1 })
  if (packed.length >= cells.byteLength) return
  // Copy out of zlib's much larger output slab before releasing the rows.
  const bytes = new Uint8Array(packed)
  const empty = new Uint32Array()
  for (const row of rows) row._data = empty
  return {
    saved: cells.byteLength - bytes.length,
    restore() {
      const raw = inflateRawSync(bytes, { maxOutputLength: rows.length * words * 4 })
      const data = new Uint32Array(raw.buffer, raw.byteOffset, words * rows.length)
      for (const [index, line] of rows.entries()) line._data = data.slice(index * words, (index + 1) * words)
    },
  }
}
