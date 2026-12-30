import type { LiveHooks } from '../agents/stream.ts'

/** What a viewer sees of the turn an agent is running now. */
export interface LiveStreamState {
  streaming: boolean
  turnId?: string
  progress?: string
  phase: string
  startedAt: number
  text: string
  tools: string[]
}

export const restingStream = (): LiveStreamState => ({ streaming: false, phase: '', startedAt: 0, text: '', tools: [] })

/** A stream as it crosses a process boundary: its state, with the text whole or as what was added. */
export type StreamUpdate = Omit<LiveStreamState, 'text'> & { text?: string; append?: string }

/** Tell a change at once, or gather the changes of the next moment into one. */
export function coalesced(send: () => void, wait = 30) {
  let timer: NodeJS.Timeout | undefined
  /** Drop what is gathered. Whether it is still worth telling is the caller's to say. */
  function cancel() {
    const waiting = timer !== undefined
    clearTimeout(timer)
    timer = undefined
    return waiting
  }
  function tell(immediate = false) {
    if (immediate) {
      cancel()
      send()
    } else
      timer ??= setTimeout(() => {
        timer = undefined
        send()
      }, wait)
  }
  return Object.assign(tell, {
    cancel,
    /** Tell what is gathered now, if anything is. */
    flush() {
      if (cancel()) send()
    },
  })
}

/** How an agent's events change the stream. `changed` hears whether a viewer should see it at once. */
export function streamHooks(stream: LiveStreamState, changed: (immediate: boolean) => void) {
  return {
    onPhase(phase) {
      if (stream.text) return
      stream.phase = phase
      changed(true)
    },
    onProgress(text) {
      stream.progress = text.slice(0, 512)
      changed(false)
    },
    onDelta(chunk) {
      stream.progress = ''
      stream.phase = 'streaming'
      stream.text += chunk
      changed(false)
    },
    onTool(label) {
      stream.phase = 'running tool'
      stream.tools = [...stream.tools.slice(-5), label]
      changed(true)
    },
  } satisfies LiveHooks
}

/** Updates for one receiver. A long reply crosses as what was added, not again in full on every token. */
export function streamUpdates(stream: LiveStreamState) {
  let sent = ''
  return (): StreamUpdate => {
    const { text, ...state } = stream
    const body = text.startsWith(sent) ? { append: text.slice(sent.length) } : { text }
    sent = text
    return { ...state, ...body }
  }
}

/** The turn is over: its reply is saved, or there is none. Nothing of it is in progress any more. */
export function endTurn(stream: LiveStreamState) {
  delete stream.turnId
  Object.assign(stream, { text: '', tools: [], progress: '' })
}

export function applyUpdate(stream: LiveStreamState, { append, ...state }: StreamUpdate) {
  if (!state.streaming) delete stream.turnId
  Object.assign(stream, state)
  if (append) stream.text += append
}
