/** Reserve the assignment before returning a PID. Only the owning child can settle startup. */
import { isDeepStrictEqual } from 'node:util'
import type { Fields, Task, Fleet } from '../types.ts'
import { attachImages, type DraftImage } from '../store/images.ts'
import { alive } from '../agents/agents.ts'
import { callHost } from '../runtime/jobs/actions.ts'
import { UncertainDelivery } from '../runtime/rpc/client.ts'
import { caller } from './caller.ts'
import { need } from '../governance/git.ts'
import { runLimit, strikes } from '../store/rules.ts'
import { edit, task } from '../store/store.ts'
import { actor, failedDispatch, post } from './protocol.ts'
import { available, ready, launch, reserveWorktree } from './workers.ts'

/** Whether a person's message starts this task. Otherwise it waits in the task's inbox. */
export const startsOnMessage = (t: Task) =>
  t.agent.tool !== 'native' && ['claimed', 'pending', 'dispatch_failed'].includes(t.state)

export function dispatch(
  dir: string,
  name: string,
  host: { pid: number; id: string; verifyOnly?: boolean; once?: boolean },
  instruction?: { body: string; expected: Task; images?: DraftImage[] },
) {
  return edit(dir, (s) => {
    const { id, pid, once, verifyOnly } = host
    if (caller().role) need(actor(s) === 'leader' && !once && !instruction, 'Only a user can override dispatch')
    available(s)
    const t = ready(s, name)
    need(
      ['pending', 'claimed', 'dispatch_failed'].includes(t.state) && t.agent.tool !== 'native',
      'Dispatch needs a ready external task',
    )
    if (strikes(t) >= runLimit(t)) {
      need(
        once && !caller().role,
        'Task stopped after ' +
          strikes(t) +
          ' failures in a row. A user may authorize fleet dispatch ' +
          name +
          ' --once',
      )
      t.runLimit = strikes(t) + 1
    }
    need(!verifyOnly || t.transfer || t.type === 'verify', 'Verification requires a recorded attempt')
    // Save a manually addressed instruction in the same transaction as startup.
    // Never leave a message for a replacement assignment or a rejected launch.
    if (instruction) {
      const { expected, body } = instruction
      need(
        expected.id === name &&
          expected.state === t.state &&
          isDeepStrictEqual(expected.agent, t.agent) &&
          expected.runs.at(-1)?.id === t.runs.at(-1)?.id &&
          expected.transfer?.from === t.transfer?.from,
        'Task assignment changed. Reopen the conversation.',
      )
      attachImages(dir, post(s, 'user', name, body, undefined, 'message', {}, true), instruction.images)
    }
    // One command starts ready external work. Reserve only after every check above has passed.
    if (t.state === 'pending') reserveWorktree(s, t)
    // Git may have completed after the host died. Preserve the new worktree
    // and instruction for explicit recovery instead of losing the checkout.
    if (!alive(pid)) {
      return recordFailure(dir, s, t, id, 'Dispatcher exited during checkout')
    }
    t.dispatch = { id, pid, startedAt: new Date().toISOString() }
    delete t.dispatchError
    t.state = 'dispatching'
    if (caller().role === 'leader') s.leader.actions = (s.leader.actions ?? 0) + 1
    return { value: { task: name, pid, id } }
  })
}

export async function dispatchedRun(dir: string, name: string, a: Fields) {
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
    // A repeated report, after a reply was lost.
    if (!t.dispatch && s.mail.some((m) => m.kind === 'dispatch_failed' && m.attempt === attempt))
      return { value: { state: t.state, error: t.dispatchError }, wake: s.leader ? dir : undefined }
    need(t.dispatch && t.dispatch.id === attempt && t.dispatch.pid === pid, 'Worker reservation changed')
    return recordFailure(dir, s, t, attempt, reason)
  })
}

function recordFailure(dir: string, s: Fleet, t: Task, id: string, reason: string) {
  const result = failedDispatch(t, reason)
  post(s, t.id, s.leader ? 'leader' : 'user', result.error, id, 'dispatch_failed', {
    outcome: 'failed',
    phase: t.state,
  })
  return { value: result, wake: s.leader ? dir : undefined }
}
