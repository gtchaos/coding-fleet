/** Reserve the assignment before returning a PID. Only the owning child can settle startup. */
import { isDeepStrictEqual } from 'node:util'
import type { Fields, Task, Run } from '../../types.ts'
import { attachFiles, type DraftImage } from '../../store/images.ts'
import { alive } from '../../agents/agents.ts'
import { callHost } from '../jobs/actions.ts'
import { UncertainDelivery } from '../rpc/client.ts'
import { caller } from './caller.ts'
import { need } from '../../governance/git.ts'
import { edit, task, recordLeaderAction } from '../../store/store.ts'
import { actor, failedDispatch, post } from './protocol.ts'
import { authorizeAttempt, available, ready, launch, reserveWorktree } from './workers.ts'

/** Whether a person's message starts this task. Otherwise it waits in the task's inbox. */
export const startsOnMessage = (t: Task) =>
  t.agent.tool !== 'native' && ['claimed', 'pending', 'dispatch_failed'].includes(t.state)

// A queued instruction identifies the exact assignment shown when it was composed.
export type Assignment = Pick<Task, 'id' | 'state' | 'agent'> & {
  attempts: { id: string }[]
  transfer?: Pick<NonNullable<Task['transfer']>, 'from'>
}

export function dispatch(
  dir: string,
  name: string,
  host: { pid: number; id: string; verifyOnly?: boolean; once?: boolean },
  instruction?: { body: string; expected: Assignment; images?: DraftImage[] },
) {
  return edit(dir, (s, _, run) => {
    const { id, pid, once, verifyOnly } = host
    if (caller().role) need(actor(s) === 'leader' && !once && !instruction, 'Only a user can override dispatch')
    available(s)
    const t = ready(s, name)
    need(
      ['pending', 'claimed', 'dispatch_failed'].includes(t.state) && t.agent.tool !== 'native',
      'Dispatch needs a ready external task',
    )
    authorizeAttempt(s, t, { once })
    need(!verifyOnly || t.transfer || t.type === 'verify', 'Verification requires a recorded attempt')
    // Save a manually addressed instruction in the same transaction as startup.
    // Never leave a message for a replacement assignment or a rejected launch.
    if (instruction) {
      const { expected, body } = instruction
      need(
        expected.id === name &&
          expected.state === t.state &&
          isDeepStrictEqual(expected.agent, t.agent) &&
          expected.attempts.at(-1)?.id === t.attempts.at(-1)?.id &&
          expected.transfer?.from === t.transfer?.from,
        'Task assignment changed. Reopen the conversation.',
      )
      attachFiles(dir, post(s, 'user', name, body, undefined, 'message', {}, true), instruction.images)
    }
    // One command starts ready external work. Reserve only after every check above has passed.
    if (t.state === 'pending') reserveWorktree(s, t, run)
    // Git may have completed after the host died. Preserve the new worktree
    // and instruction for explicit recovery instead of losing the checkout.
    if (!alive(pid)) {
      return recordFailure(dir, s, t, id, pid, 'Dispatcher exited during checkout')
    }
    t.dispatch = { id, pid, startedAt: new Date().toISOString() }
    delete t.dispatchError
    t.state = 'dispatching'
    if (caller().role === 'leader') recordLeaderAction(s)
    return { value: { task: name, pid, id } }
  })
}

export async function dispatchedAttempt(dir: string, name: string, a: Fields) {
  try {
    return await launch(dir, name, a, 'dispatch')
  } catch (error) {
    if (!(error instanceof Error) || error instanceof UncertainDelivery) throw error
    const { value } = await callHost({
      method: 'finishWorker',
      dir,
      name,
      pid: process.pid,
      attempt: a.dispatch,
      result: { state: 'dispatch_failed', error: error.message },
    })
    return value as Fields
  }
}

export function failStart(dir: string, name: string, attempt: string, pid: number, reason: string) {
  return edit(dir, (s) => {
    const t = task(s, name)
    // Retry by the original reservation even if a newer attempt is already running.
    const saved = s.mail.find(
      (m) => m.kind === 'dispatch_failed' && m.attempt === attempt && m.from === name && m.dispatchOwner === pid,
    )
    if (saved) return { value: { state: saved.phase, error: saved.body }, wake: s.leader ? dir : undefined }
    need(t.dispatch && t.dispatch.id === attempt && t.dispatch.pid === pid, 'Worker reservation changed')
    return recordFailure(dir, s, t, attempt, pid, reason)
  })
}

function recordFailure(dir: string, s: Run, t: Task, id: string, pid: number, reason: string) {
  const result = failedDispatch(t, reason)
  post(s, t.id, s.leader ? 'leader' : 'user', result.error, id, 'dispatch_failed', {
    dispatchOwner: pid,
    outcome: 'failed',
    phase: t.state,
  })
  return { value: result, wake: s.leader ? dir : undefined }
}
