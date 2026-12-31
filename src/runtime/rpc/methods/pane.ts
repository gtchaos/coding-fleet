import type { Socket } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { need, text } from '../../../governance/git.ts'
import { openPane, reconcilePane } from '../../orchestration/panes.ts'
import { callNative } from '../../terminal/client.ts'
import type { PaneCommand, NativeReply } from '../../terminal/native.ts'
import type { PaneStreamRequest } from '../protocol.ts'

// Keep controller handles inside Runtime. One read or command at a time,
// with a bounded queue even if the child or the viewer stops reading.
export async function servePane(req: PaneStreamRequest, peer: Socket, id: unknown, signal: AbortSignal) {
  const { target, env, size, expected } = req
  need(text(target.cwd) && text(target.name) && (!target.attempt || text(target.attempt)), 'Invalid native target')
  signal.throwIfAborted()
  const owner = await openPane(target, env, size, expected)
  const handle = owner.pane.binding
  const send = (data: object) => {
    if (!peer.writable || signal.aborted) return
    if (peer.writableLength > 512 * 1024) return peer.destroy()
    peer.write(JSON.stringify({ id, ...data }) + '\n')
  }
  async function exited(result: NativeReply) {
    if (result.status !== 'exited') return false
    await reconcilePane(owner, result)
    const exit = result.signal ? ' · signal ' + result.signal : result.exitCode ? ' · exit ' + result.exitCode : ''
    const retained = owner.pane.retained ? ' · worktree ' + owner.pane.retained : ''
    send({ event: { closed: '@' + target.name + ' · native terminal closed' + exit + retained } })
    return true
  }
  const view = await callNative({ ...handle, op: 'attach' })
  if (await exited(view)) return { value: null }
  need(view.status !== 'busy', '@' + target.name + ' is open in another Fleet window')
  need(view.status === 'attached', 'Native terminal unavailable')
  const lease = { ...handle, controllerId: view.controllerId, generation: view.generation }
  const commands: string[] = []
  let queued = 0,
    pending = '',
    sequence = 0,
    revision = view.revision
  function receive(chunk: string) {
    queued += Buffer.byteLength(chunk)
    if (queued > 256 * 1024) return peer.destroy()
    const lines = (pending + chunk).split('\n')
    pending = lines.pop()!
    if (commands.length + lines.length > 2048) return peer.destroy()
    commands.push(...lines)
  }
  try {
    peer.on('data', receive)
    send({ ready: true })
    send({ event: { cols: view.cols, lines: view.lines } })
    while (!signal.aborted) {
      let result: NativeReply
      const line = commands.shift()
      if (line !== undefined) {
        queued -= Buffer.byteLength(line) + 1
        const command: PaneCommand = JSON.parse(line)
        result = await callNative({ ...lease, op: 'command', command, sequence: sequence++ })
        if (result.status === 'accepted' && commands.length) continue
      } else result = await callNative({ ...lease, op: 'read' })
      if (await exited(result)) break
      if (result.status === 'frame' && result.revision !== revision) {
        revision = result.revision
        send({ event: { cols: result.cols, lines: result.lines } })
      }
      if (result.status !== 'accepted') await delay(40, undefined, { signal }).catch(() => {})
    }
  } finally {
    peer.off('data', receive)
    await callNative({ ...lease, op: 'detach' }).catch(() => {})
  }
  return { value: null }
}
