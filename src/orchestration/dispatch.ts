/** Reserve the assignment before returning a PID. Only the owning child can settle startup. */
import { isDeepStrictEqual } from 'node:util'
import type { Fields, Task, Fleet } from '../types.ts'
import { attachImages, type DraftImage } from '../store/images.ts'
import { alive } from '../agents/agents.ts'
import { randomUUID } from 'node:crypto'
import { need } from '../governance/git.ts'
import { runLimit, strikes } from '../store/rules.ts'
import { edit, task } from '../store/store.ts'
import { background } from './leader.ts'
import { failedDispatch, post } from './protocol.ts'
import { available, ready, launch, reserveWorktree } from './workers.ts'

/** Whether a person's message starts this task. Otherwise it waits in the task's inbox. */
export const startsOnMessage = (t: Task) =>
  t.agent.tool !== 'native' && ['claimed', 'pending', 'dispatch_failed'].includes(t.state)

export function dispatch(
  dir: string,
  name: string,
  timeout: number,
  verifyOnly?: boolean,
  once?: boolean,
  instruction?: { body: string; expected: Task; images?: DraftImage[]; hostPid: number; dispatchId: string },
) {
  return edit(dir, (s) => {
    available(s)
    const t = ready(s, name)
    need(
      ['pending', 'claimed', 'dispatch_failed'].includes(t.state) && t.agent.tool !== 'native',
      'Dispatch needs a ready external task',
    )
    if (strikes(t) >= runLimit(t)) {
      need(
        once && !process.env.FLEET_ROLE,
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
        !process.env.FLEET_ROLE &&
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
    const id = instruction?.dispatchId ?? randomUUID()
    // Git may have completed after the host died. Preserve the new worktree
    // and instruction for explicit recovery instead of losing the checkout.
    if (instruction && !alive(instruction.hostPid)) {
      return recordFailure(s, t, id, 'Dispatcher exited during checkout')
    }
    const pid =
      instruction?.hostPid ??
      background(
        dir,
        'dispatch',
        name,
        '--wait',
        '--dispatch',
        id,
        '--timeout',
        String(timeout),
        ...(verifyOnly ? ['--verify-only'] : []),
      )
    need(pid, 'Cannot start dispatcher')
    t.dispatch = { id, pid, startedAt: new Date().toISOString() }
    delete t.dispatchError
    t.state = 'dispatching'
    return { task: name, pid, id }
  })
}

export async function dispatchedRun(dir: string, name: string, a: Fields) {
  try {
    return await launch(dir, name, a, 'dispatch')
  } catch (error) {
    if (!(error instanceof Error)) throw error
    return edit(dir, (s) => {
      const t = task(s, name)
      if (!t.dispatch || t.dispatch.id !== a.dispatch || t.dispatch.pid !== process.pid) throw error
      return recordFailure(s, t, a.dispatch, error.message)
    })
  }
}

function recordFailure(s: Fleet, t: Task, id: string, reason: string) {
  const result = failedDispatch(t, reason)
  post(s, t.id, s.leader ? 'leader' : 'user', result.error, id, 'dispatch_failed', {
    outcome: 'failed',
    phase: t.state,
  })
  return result
}
