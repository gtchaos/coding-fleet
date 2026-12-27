import { spawn } from 'node:child_process'
import { stripVTControlCharacters } from 'node:util'
import type { Block } from './chat.ts'
import { prose } from './format.ts'

// Local commands are presentation history only. Never write them to the Run, mailbox or agent logs.
const limit = 32 * 1024
interface Entry {
  after?: string
  at: string
  body: string
  block: Block
}

export class LocalShell {
  readonly history: Entry[] = []
  private sequence = 0
  private anchor?: string
  private cancel?: (force: boolean) => void
  get running() {
    return !!this.cancel
  }
  stop(force = false) {
    this.cancel?.(force)
  }

  run(text: string, cwd: string, redraw: () => void) {
    const command = text.slice(1).trim()
    if (!command) throw Error('Enter a local command, e.g. !ls')
    if (this.running) throw Error('Local command running · Ctrl+C to interrupt')
    const child = spawn(process.env.SHELL || '/bin/sh', ['-c', command], {
      cwd,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const entry: Entry = {
      after: this.anchor,
      at: new Date().toISOString(),
      body: text,
      block: { id: 'shell:' + this.sequence++, head: text, body: '', shell: 'Running' },
    }
    this.history.push(entry)
    if (this.history.length > 100) this.history.shift()
    let output = '',
      truncated = false
    const update = (shell = 'Running', error = false) => {
      const lines = prose(stripVTControlCharacters(output).replaceAll('\r\n', '\n')).trimEnd().split('\n')
      const body =
        (truncated || lines.length > 200 ? '… earlier output truncated\n' : '') + lines.slice(-200).join('\n')
      entry.block = { ...entry.block, body, shell, error }
      redraw()
    }
    let interrupted = false,
      frame: NodeJS.Timeout | undefined,
      escalation: NodeJS.Timeout | undefined
    const signal = (name: NodeJS.Signals) => {
      if (child.pid)
        try {
          process.kill(-child.pid, name)
        } catch {} // Already exited.
    }
    this.cancel = (force) => {
      if (force || interrupted) return signal('SIGKILL')
      interrupted = true
      signal('SIGINT')
      escalation = setTimeout(() => signal('SIGKILL'), 500)
    }
    // Drain both pipes even after truncation. Coalesce bursts into a single terminal frame.
    const append = (chunk: string) => {
      output += chunk
      if (output.length > limit) {
        truncated = true
        output = output.slice(-limit)
      }
      frame ??= setTimeout(() => {
        frame = undefined
        update()
      }, 40)
    }
    child.stdout.setEncoding('utf8').on('data', append)
    child.stderr.setEncoding('utf8').on('data', append)
    child.on('error', (error) => append(error.message))
    child.once('close', (code, signal) => {
      clearTimeout(frame)
      clearTimeout(escalation)
      this.cancel = undefined
      update(interrupted ? 'Interrupted' : signal || 'exit ' + code, interrupted || code !== 0)
    })
  }

  // Anchor each command to the preceding chat block so later replies stay below it.
  merge(blocks: Block[]): Block[] {
    this.anchor = blocks.findLast((b) => !b.late)?.id
    if (!this.history.length) return blocks
    const rows = blocks.filter((b) => b.id !== 'welcome' && b.id !== 'empty')
    let cursor = 0
    for (const e of this.history) {
      const at = e.after ? rows.findIndex((b) => b.id === e.after) + 1 : 0
      cursor = Math.max(cursor, at)
      rows.splice(cursor++, 0, e.block)
    }
    return rows
  }
}
